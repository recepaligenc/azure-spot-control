import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MongoClient } from 'mongodb';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired, isIsolatedTestMongo } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { AuthService } from '../src/auth/auth.service';

/**
 * M13 saved SSH keys (owner GATE-B 2026-07-10) through the REAL HTTP entry point. Covers: personal + org scope,
 * RBAC (org write org-admin-only), 401/400, dedupe-by-fingerprint, and CROSS-TENANT isolation (org A's shared
 * keys never leak to org B; a member's personal keys are private to them). SSH PUBLIC keys are non-secret.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'sk-admin', password: PW }; // org-admin of org A
const MEMBER = { username: 'sk-member', password: PW }; // non-admin operator, added to org A
const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@laptop';
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH2r1Et7uXj5m0PqRk8yQwErTyUiOpAsDfGhJkLzXcVb b@laptop';

async function resetWorkerDatabase(): Promise<void> {
  const uri = process.env.MONGO_URI;
  if (!uri) return;
  const dbName = process.env.MONGO_DB ?? '';
  // Accept only the selected reserved loopback endpoint and this worker's namespace.
  if (!isIsolatedTestMongo()) {
    throw new Error('SSH key isolation requires a known worker test database on local test Mongo');
  }
  const client = new MongoClient(uri);
  try { await client.connect(); await client.db(dbName).dropDatabase(); }
  finally { await client.close(); }
}

describe('M13 saved SSH keys (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    // Drop BEFORE configureApp starts connect-mongo's asynchronous sessions index build.
    // Dropping after app.init can abort that index and make the first real login fail with 500.
    await resetWorkerDatabase();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    const hash = await AuthService.hash(PW);
    await seedUser(app, ADMIN.username, hash, 'operator');
    await seedUser(app, MEMBER.username, hash, 'operator');
  });
  afterAll(async () => {
    await app?.close();
    if (mongoOn) await resetWorkerDatabase();
  });

  const server = () => app.getHttpServer();
  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(creds).expect(200);
    return { agent, csrf: body.csrfToken as string };
  }

  it('unauthenticated → 401 (no leak)', async () => {
    if (!mongoOn) return;
    await request(server()).get('/api/mt/ssh-keys').expect(401);
    // an unauthenticated POST is denied by CSRF (403) BEFORE auth (401) — both refuse; assert no access, no leak
    await request(server()).post('/api/mt/ssh-keys').send({ scope: 'user', label: 'x', publicKey: KEY_A })
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('unauth POST should be denied, got ' + r.status); });
  });

  it('personal + org scope, RBAC, dedupe, delete, and cross-tenant isolation', async () => {
    if (!mongoOn) return;

    // org-admin A creates org A and adds the member
    const a = await login(ADMIN);
    const orgA = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A' }).expect(201)).body.orgId as string;
    // add the member to the (now active) org A — route is POST /orgs/members { username, role }
    await a.agent.post('/api/orgs/members').set('x-csrf-token', a.csrf).send({ username: MEMBER.username, role: 'operator' })
      .expect((r) => { if (![200, 201].includes(r.status)) throw new Error('add member ' + r.status + ' ' + JSON.stringify(r.body)); });

    // admin canManageOrg=true; empty lists initially
    const empty = await a.agent.get('/api/mt/ssh-keys').expect(200);
    expect(empty.body).toMatchObject({ personal: [], org: [], canManageOrg: true });

    // bad key → 400, nothing saved
    await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf).send({ scope: 'user', label: 'x', publicKey: 'not-a-key' }).expect(400);
    // bad label → 400
    await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf).send({ scope: 'user', label: '', publicKey: KEY_A }).expect(400);

    // admin saves a PERSONAL key + an ORG key
    const p = await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf).send({ scope: 'user', label: 'my-laptop', publicKey: KEY_A }).expect(201);
    expect(p.body).toMatchObject({ scope: 'user', label: 'my-laptop' });
    expect(p.body.fingerprint).toMatch(/^SHA256:/);
    const o = await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf).send({ scope: 'org', label: 'team-key', publicKey: KEY_B }).expect(201);

    // codex: the ORG key doc must be orgId-STAMPED — the tenant integrity job must find NOTHING misplaced
    const orgStore = app.get(OrgStore);
    const misplaced = (await orgStore.checkIntegrity(orgA)).filter((c) => c.collection.includes('ssh_keys') && c.misplaced > 0);
    expect(misplaced).toEqual([]);

    // dedupe: re-saving the SAME key (different label) returns the SAME id, no duplicate
    const dup = await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf).send({ scope: 'user', label: 'again', publicKey: KEY_A }).expect(201);
    expect(dup.body.id).toBe(p.body.id);

    const adminList = await a.agent.get('/api/mt/ssh-keys').expect(200);
    expect(adminList.body.personal).toHaveLength(1);
    expect(adminList.body.org).toHaveLength(1);

    // ── the MEMBER (non-admin) ─────────────────────────────────────────────────────────────────────────────
    const m = await login(MEMBER);
    // switch the member's active org to A
    await m.agent.post('/api/orgs/active').set('x-csrf-token', m.csrf).send({ orgId: orgA }).expect(200);
    const memberList = await m.agent.get('/api/mt/ssh-keys').expect(200);
    expect(memberList.body.canManageOrg).toBe(false);
    expect(memberList.body.org).toHaveLength(1); // sees the ORG key
    expect(memberList.body.personal).toHaveLength(0); // does NOT see the admin's personal key
    // member CANNOT save an org key (403) or delete one
    await m.agent.post('/api/mt/ssh-keys').set('x-csrf-token', m.csrf).send({ scope: 'org', label: 'sneaky', publicKey: KEY_A }).expect(403);
    await m.agent.delete(`/api/mt/ssh-keys/${o.body.id}?scope=org`).set('x-csrf-token', m.csrf).expect(403);
    // member CAN save their OWN personal key
    await m.agent.post('/api/mt/ssh-keys').set('x-csrf-token', m.csrf).send({ scope: 'user', label: 'member-laptop', publicKey: KEY_A }).expect(201);
    const memberList2 = await m.agent.get('/api/mt/ssh-keys').expect(200);
    expect(memberList2.body.personal).toHaveLength(1);

    // ── cross-tenant: org B's admin never sees org A's org keys ──────────────────────────────────────────────
    const b = await login(ADMIN); // same user, NEW org B
    const orgB = (await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org B' }).expect(201)).body.orgId as string;
    await b.agent.post('/api/orgs/active').set('x-csrf-token', b.csrf).send({ orgId: orgB }).expect(200);
    const bList = await b.agent.get('/api/mt/ssh-keys').expect(200);
    expect(bList.body.org).toHaveLength(0); // org A's shared key does NOT leak into org B
    expect(bList.body.personal).toHaveLength(1); // personal keys DO span the user's orgs (by design)

    // delete personal (owner) works
    await a.agent.delete(`/api/mt/ssh-keys/${p.body.id}?scope=user`).set('x-csrf-token', a.csrf).expect(200);
    // deleting a non-existent id → 404
    await a.agent.delete(`/api/mt/ssh-keys/nope?scope=user`).set('x-csrf-token', a.csrf).expect(404);
  });
});
