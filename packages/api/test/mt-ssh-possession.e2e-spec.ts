import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { AuthService } from '../src/auth/auth.service';
import { makeEd25519Signer } from './sshsig-helper';
import { CHALLENGES_COLLECTION } from '../src/org/mt-ssh-keys/ssh-possession.service';

/**
 * W2 SSH-key possession verification (design 2026-07-19 rev 6) through the REAL HTTP entry point.
 * Covers: the happy challenge→sign→verify flow, replay (single-use consume), failed-signature-does-
 * NOT-consume, org-key RBAC (org-admin only), cross-tenant + foreign-personal 404 parity, clear,
 * the outstanding-challenge cap, the delete cascade (no challenge survives its key), and the
 * verification-unavailable state for a legacy grammar-only key. Advisory — never a gate.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'pos-admin', password: PW };
const MEMBER = { username: 'pos-member', password: PW };
const FLOOD = { username: 'pos-flood', password: PW }; // fresh token/slot budgets for the flood-guard test

describe('W2 SSH possession verification (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const hash = await AuthService.hash(PW);
    await seedUser(app, ADMIN.username, hash, 'operator');
    await seedUser(app, MEMBER.username, hash, 'operator');
    await seedUser(app, FLOOD.username, hash, 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(creds).expect(200);
    return { agent, csrf: body.csrfToken as string };
  }

  it('unauthenticated challenge/verify/clear → denied (401/403), no side effect', async () => {
    if (!mongoOn) return;
    await request(server()).post('/api/mt/ssh-keys/x/verify-challenge?scope=user')
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('got ' + r.status); });
    await request(server()).post('/api/mt/ssh-keys/x/verify?scope=user').send({ challengeId: 'ch0', signature: 's' })
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('got ' + r.status); });
    await request(server()).delete('/api/mt/ssh-keys/x/verification?scope=user')
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('got ' + r.status); });
  });

  it('challenge → sign → verify: badge stamped, replay refused, failed signature does NOT consume', async () => {
    if (!mongoOn) return;
    const a = await login(ADMIN);
    const orgA = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Pos Org A' }).expect(201)).body.orgId as string;
    await a.agent.post('/api/orgs/members').set('x-csrf-token', a.csrf).send({ username: MEMBER.username, role: 'operator' })
      .expect((r) => { if (![200, 201].includes(r.status)) throw new Error('add member ' + r.status); });

    const mine = makeEd25519Signer('admin@laptop');
    const stranger = makeEd25519Signer('stranger@elsewhere');
    const key = (await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf)
      .send({ scope: 'user', label: 'possess-me', publicKey: mine.publicKeyLine }).expect(201)).body;

    // issue — the copyable command embeds the ONE shell-safe token + the pinned namespace
    const ch = (await a.agent.post(`/api/mt/ssh-keys/${key.id}/verify-challenge?scope=user`)
      .set('x-csrf-token', a.csrf).expect(201)).body;
    expect(ch.payloadToken).toMatch(/^spotctl-possession-v1\.[A-Za-z0-9_-]+$/);
    expect(ch.command).toContain(ch.payloadToken);
    expect(ch.command).toContain('azure-spot-vm/key-possession/v1');

    // a signature by the WRONG key → 400 signature-mismatch, and the challenge is NOT consumed
    await a.agent.post(`/api/mt/ssh-keys/${key.id}/verify?scope=user`).set('x-csrf-token', a.csrf)
      .send({ challengeId: ch.challengeId, signature: stranger.sign(ch.payloadToken) }).expect(400)
      .expect((r) => {
        const body = JSON.stringify(r.body);
        if (!body.includes('signature-mismatch')) throw new Error(body);
        // the DIAGNOSTIC detail reaches the HTTP response: both public-key fingerprints, end to end
        if (!/embeds a different key \(SHA256:[A-Za-z0-9+\/]{43}\)/.test(body)) throw new Error('no embedded fp: ' + body);
        if (!/this saved key is SHA256:[A-Za-z0-9+\/]{43}/.test(body)) throw new Error('no saved fp: ' + body);
      });

    // the RIGHT signature still works afterwards (bad attempt did not consume) → badge stamped
    const verified = (await a.agent.post(`/api/mt/ssh-keys/${key.id}/verify?scope=user`).set('x-csrf-token', a.csrf)
      .send({ challengeId: ch.challengeId, signature: mine.sign(ch.payloadToken) }).expect(201)).body;
    expect(verified.verification).toBeDefined();
    expect(verified.verification.verifiedBy.displayNameSnapshot).toBe(ADMIN.username);
    expect(typeof verified.verification.verifiedBy.userId).toBe('string');

    // the list reflects the stamp
    const list = (await a.agent.get('/api/mt/ssh-keys').expect(200)).body;
    expect(list.personal[0].verification.verifiedAt).toBeDefined();

    // audit row exists (secret-free) in org A's audit collection
    const audit = await app.get(OrgStore).for(orgA).collection('audit')
      .find({ action: 'ssh-key-verify' }).toArray();
    expect(audit).toHaveLength(1);

    // REPLAY the consumed challenge → 400 expired-or-used
    await a.agent.post(`/api/mt/ssh-keys/${key.id}/verify?scope=user`).set('x-csrf-token', a.csrf)
      .send({ challengeId: ch.challengeId, signature: mine.sign(ch.payloadToken) }).expect(400)
      .expect((r) => { if (!JSON.stringify(r.body).includes('expired-or-used')) throw new Error(JSON.stringify(r.body)); });

    // owner CLEARS the verification → badge gone
    const cleared = (await a.agent.delete(`/api/mt/ssh-keys/${key.id}/verification?scope=user`)
      .set('x-csrf-token', a.csrf).expect(200)).body;
    expect(cleared.verification).toBeUndefined();
  });

  it('org keys: issue/verify/clear are org-admin-only; member → 403, no side effect', async () => {
    if (!mongoOn) return;
    const a = await login(ADMIN);
    const orgKeySigner = makeEd25519Signer('team@ci');
    const orgKey = (await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf)
      .send({ scope: 'org', label: 'team-key', publicKey: orgKeySigner.publicKeyLine }).expect(201)).body;

    const m = await login(MEMBER);
    await m.agent.post(`/api/mt/ssh-keys/${orgKey.id}/verify-challenge?scope=org`).set('x-csrf-token', m.csrf).expect(403);
    await m.agent.post(`/api/mt/ssh-keys/${orgKey.id}/verify?scope=org`).set('x-csrf-token', m.csrf)
      .send({ challengeId: 'ch000000000000000000000000', signature: 'x' }).expect(403);
    await m.agent.delete(`/api/mt/ssh-keys/${orgKey.id}/verification?scope=org`).set('x-csrf-token', m.csrf).expect(403);
    // no stamp appeared
    const list = (await m.agent.get('/api/mt/ssh-keys').expect(200)).body;
    expect(list.org[0].verification).toBeUndefined();

    // the ADMIN completes the org-key flow
    const ch = (await a.agent.post(`/api/mt/ssh-keys/${orgKey.id}/verify-challenge?scope=org`)
      .set('x-csrf-token', a.csrf).expect(201)).body;
    const done = (await a.agent.post(`/api/mt/ssh-keys/${orgKey.id}/verify?scope=org`).set('x-csrf-token', a.csrf)
      .send({ challengeId: ch.challengeId, signature: orgKeySigner.sign(ch.payloadToken) }).expect(201)).body;
    expect(done.verification.verifiedBy.displayNameSnapshot).toBe(ADMIN.username);
  });

  it('404 parity: a foreign personal key and a cross-org key id both read as not-found', async () => {
    if (!mongoOn) return;
    const a = await login(ADMIN);
    const adminKeyId = (await a.agent.get('/api/mt/ssh-keys').expect(200)).body.personal[0].id as string;

    // the MEMBER probing the admin's PERSONAL key id → 404 (never 403 — no existence oracle)
    const m = await login(MEMBER);
    await m.agent.post(`/api/mt/ssh-keys/${adminKeyId}/verify-challenge?scope=user`).set('x-csrf-token', m.csrf).expect(404);

    // an org-B admin probing org A's ORG key id under org B → 404
    const orgKeyId = (await a.agent.get('/api/mt/ssh-keys').expect(200)).body.org[0].id as string;
    const b = await login(ADMIN);
    const orgB = (await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Pos Org B' }).expect(201)).body.orgId as string;
    await b.agent.post('/api/orgs/active').set('x-csrf-token', b.csrf).send({ orgId: orgB }).expect(200);
    await b.agent.post(`/api/mt/ssh-keys/${orgKeyId}/verify-challenge?scope=org`).set('x-csrf-token', b.csrf).expect(404);
  });

  it('re-issuing on the SAME key REPLACES the outstanding challenge (no 429 from abandoned flows); the old one dies', async () => {
    if (!mongoOn) return;
    const m = await login(MEMBER);
    const signer = makeEd25519Signer('member@laptop');
    const key = (await m.agent.post('/api/mt/ssh-keys').set('x-csrf-token', m.csrf)
      .send({ scope: 'user', label: 'cap-key', publicKey: signer.publicKeyLine }).expect(201)).body;
    // open→abandon→reopen many times (the owner's real flow) — never a 429, always a fresh challenge
    let first: { challengeId: string; payloadToken: string } | null = null;
    let last: { challengeId: string; payloadToken: string } | null = null;
    for (let i = 0; i < 5; i++) {
      const ch = (await m.agent.post(`/api/mt/ssh-keys/${key.id}/verify-challenge?scope=user`).set('x-csrf-token', m.csrf).expect(201)).body;
      if (i === 0) first = ch;
      last = ch;
    }
    expect(first!.challengeId).not.toBe(last!.challengeId);
    // the REPLACED first challenge is gone — signing it reads expired-or-used, no side effect
    await m.agent.post(`/api/mt/ssh-keys/${key.id}/verify?scope=user`).set('x-csrf-token', m.csrf)
      .send({ challengeId: first!.challengeId, signature: signer.sign(first!.payloadToken) }).expect(400)
      .expect((r) => { if (!JSON.stringify(r.body).includes('expired-or-used')) throw new Error(JSON.stringify(r.body)); });
    // the CURRENT challenge verifies fine
    const done = (await m.agent.post(`/api/mt/ssh-keys/${key.id}/verify?scope=user`).set('x-csrf-token', m.csrf)
      .send({ challengeId: last!.challengeId, signature: signer.sign(last!.payloadToken) }).expect(201)).body;
    expect(done.verification).toBeDefined();
  });

  it('a real challenge FLOOD (many keys, one user) is guarded → 429 (per-user rate/slot budgets; replacement only collapses same-key)', async () => {
    if (!mongoOn) return;
    // fresh user: full rate bucket (10/min) + empty user-slot budget (10) — the flood answer is a 429 from
    // whichever guard trips first; the point is that MANY-KEY issuance cannot run unbounded.
    // The flood user creates their OWN org (org A's plan seat cap would 402 a third member).
    const f = await login(FLOOD);
    await f.agent.post('/api/orgs').set('x-csrf-token', f.csrf).send({ name: 'Flood Org' }).expect(201);
    let got429 = false;
    for (let i = 0; i < 11 && !got429; i++) {
      const s = makeEd25519Signer(`flood${i}@k`);
      const k = (await f.agent.post('/api/mt/ssh-keys').set('x-csrf-token', f.csrf)
        .send({ scope: 'user', label: `flood-${i}`, publicKey: s.publicKeyLine }).expect(201)).body;
      const r = await f.agent.post(`/api/mt/ssh-keys/${k.id}/verify-challenge?scope=user`).set('x-csrf-token', f.csrf);
      if (r.status === 429) got429 = true;
      else if (r.status !== 201) throw new Error(`unexpected ${r.status}`);
    }
    expect(got429).toBe(true); // the 11th (at the latest) must be refused
  });

  it('delete cascade: no challenge survives its key (and verify on the deleted key → 404)', async () => {
    if (!mongoOn) return;
    const a = await login(ADMIN);
    const signer = makeEd25519Signer('cascade@key');
    const key = (await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf)
      .send({ scope: 'user', label: 'doomed', publicKey: signer.publicKeyLine }).expect(201)).body;
    const ch = (await a.agent.post(`/api/mt/ssh-keys/${key.id}/verify-challenge?scope=user`)
      .set('x-csrf-token', a.csrf).expect(201)).body;
    await a.agent.delete(`/api/mt/ssh-keys/${key.id}?scope=user`).set('x-csrf-token', a.csrf).expect(200);

    const orphans = await app.get(MongoService).registryCollection(CHALLENGES_COLLECTION)
      .find({ keyId: key.id }).toArray();
    expect(orphans).toEqual([]); // the transactional cascade removed the outstanding challenge

    await a.agent.post(`/api/mt/ssh-keys/${key.id}/verify?scope=user`).set('x-csrf-token', a.csrf)
      .send({ challengeId: ch.challengeId, signature: signer.sign(ch.payloadToken) }).expect(404);
  });

  it('a legacy grammar-only key (unparseable blob) → precise "verification unavailable" 400', async () => {
    if (!mongoOn) return;
    const a = await login(ADMIN);
    const key = (await a.agent.post('/api/mt/ssh-keys').set('x-csrf-token', a.csrf)
      .send({ scope: 'user', label: 'legacy', publicKey: 'ssh-ed25519 AAAAAAAA legacy@row' }).expect(201)).body;
    await a.agent.post(`/api/mt/ssh-keys/${key.id}/verify-challenge?scope=user`).set('x-csrf-token', a.csrf).expect(400)
      .expect((r) => { if (!JSON.stringify(r.body).includes('verification unavailable')) throw new Error(JSON.stringify(r.body)); });
  });
});
