process.env.COST_SNAPSHOT_DISABLED = '1';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { UserStore } from '../src/users/user-store.service';

// RBAC on mutating routes, post Postgres→Mongo cut-over. The legacy single-tenant /vms + /accounts routes this file
// used were deleted; the org-scoped role model is the twin. RBAC is now an ORG role (org-admin/operator/finops/
// auditor) attached via a membership, re-checked in the OrgRolesGuard on every mutating route (§5.2). This proves
// BOTH directions of the VM-power gate — the exact keep-concern of the legacy test:
//   - a role WITH power (org-admin, operator) PASSES the gate → 404 on an unknown VM id (NOT 403);
//   - a role WITHOUT power (finops, auditor) is 403 (authorization, no side effect).
// The broader wrong-role matrix (money reads, run-command, clone/delete, cross-org 404) lives in mt-routes-adversarial.
const PW = 'Sup3r-Secret-Pw!';
// one owner (creates the org → org-admin) + four members added to that org with distinct org roles
const OWNER = { username: 'rbac-owner', password: PW };
const MEMBERS = { operator: 'rbac-operator', finops: 'rbac-finops', auditor: 'rbac-auditor' } as const;

describe('RBAC on the VM-power gate (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;
  let orgId = '';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY, never silent-skip to a false-green
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
    }
    const passwordHash = await AuthService.hash(PW);
    await seedUser(app, OWNER.username, passwordHash, 'operator'); // platform role is irrelevant here; the ORG role gates
    for (const u of Object.values(MEMBERS)) await seedUser(app, u, passwordHash, 'operator');

    if (mongoOn) {
      // the owner creates the org (becomes its org-admin)
      const o = await login(OWNER);
      orgId = (await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: 'Org RBAC' }).expect(201)).body.orgId as string;
      // add each member to THIS org with its distinct org role (the membership IS the authorization)
      const users = app.get(UserStore);
      const memberships = app.get(MongoService).registryCollection('memberships');
      for (const [role, username] of Object.entries(MEMBERS)) {
        const u = await users.findByUsername(username);
        await memberships.insertOne({ _id: `m-${username}-${orgId}`, userId: u!._id, orgId, role, createdAt: new Date() } as never);
      }
    }
  }, 60000); // cold ts-jest compile of the full app graph can exceed the default 30s hook timeout

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(server());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }
  /** Log in as a member and switch their active org to the shared test org. */
  async function asMember(username: string) {
    const s = await login({ username, password: PW });
    await s.agent.post('/api/orgs/active').set('x-csrf-token', s.csrf).send({ orgId }).expect(200);
    return s;
  }

  // ---- VM power (start/stop): org-admin + operator only ----
  it('auditor cannot start a VM → 403 (no power)', async () => {
    if (!mongoOn) return;
    const s = await asMember(MEMBERS.auditor);
    await s.agent.post('/api/mt/vms/anything/start').set('x-csrf-token', s.csrf).send({}).expect(403);
  });

  it('finops cannot stop a VM → 403 (no power)', async () => {
    if (!mongoOn) return;
    const s = await asMember(MEMBERS.finops);
    await s.agent.post('/api/mt/vms/anything/stop').set('x-csrf-token', s.csrf).send({}).expect(403);
  });

  it('operator PASSES the power gate → 404 on an unknown id (NOT 403)', async () => {
    if (!mongoOn) return;
    const s = await asMember(MEMBERS.operator);
    await s.agent.post('/api/mt/vms/does-not-exist/start').set('x-csrf-token', s.csrf).send({}).expect(404);
  });

  it('org-admin (owner) PASSES the power gate → 404 on an unknown id (NOT 403)', async () => {
    if (!mongoOn) return;
    const o = await login(OWNER); // owner's active org is already the one they created
    await o.agent.post('/api/mt/vms/does-not-exist/start').set('x-csrf-token', o.csrf).send({}).expect(404);
  });

  // ---- Account management (create): org-admin only ----
  it('operator cannot create an account → 403 (admin-only surface)', async () => {
    if (!mongoOn) return;
    const s = await asMember(MEMBERS.operator);
    await s.agent
      .post('/api/mt/accounts')
      .set('x-csrf-token', s.csrf)
      .send({ name: 'x', subscriptionId: '00000000-0000-0000-0000-000000000000', azureTenantId: '00000000-0000-0000-0000-000000000000' })
      .expect(403);
  });

  it('org-admin PASSES the account-create role gate (bad body → 400, not 403)', async () => {
    if (!mongoOn) return;
    const o = await login(OWNER);
    await o.agent
      .post('/api/mt/accounts')
      .set('x-csrf-token', o.csrf)
      .send({ name: '', subscriptionId: 'not-a-guid' })
      .expect(400);
  });
});
