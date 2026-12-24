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

// Route-level security contract for the DESTRUCTIVE box-delete (DELETE /api/mt/vms/:id). The live Azure destroy is
// MOCKED behind performDelete (GATE-D) and the live ownership re-gate needs Azure, so the SUCCESSFUL delete is
// covered by the unit spec (mt-vmops.service.spec.ts). Here we pin the guards a destructive route must never lose:
// unauthenticated → 401, missing CSRF → 403, and a cross-org / nonexistent id → 404 with NO side effect (§5.5).
const PW = 'Sup3r-Secret-Pw!';
const USERS = { carol: { username: 'del-carol', password: PW }, dave: { username: 'del-dave', password: PW }, hana: { username: 'del-hana', password: PW } };
const ACCOUNT = { name: 'azure-1', subscriptionId: '11111111-2222-3333-4444-555555555555', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' };
const srv = (name: string, accountId: string) => ({ name, accountId, region: 'eastus', size: 'Standard_F8s_v2', maxPrice: -1 });
// LIFE-1 W6: the delete body carries only the data-disk choice (none needed for a mock box); the pre-LIFE-1
// `deleteDisks` / `deletePublicIp` fields are refused (forbidNonWhitelisted)
const DEL_BODY = {};

describe('Multi-tenant box delete — route security contract (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY here, never silent-skip to a false-green
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const passwordHash = await AuthService.hash(PW);
    for (const u of Object.values(USERS)) await seedUser(app, u.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }

  it('unauthenticated DELETE /mt/vms/:id (valid CSRF, no session) → 401', async () => {
    if (!mongoOn) return;
    // pass the CSRF gate (anonymous token) so the AUTH guard is what rejects — an unauthenticated destructive call is refused
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.delete('/api/mt/vms/vany').set('x-csrf-token', body.csrfToken as string).send(DEL_BODY).expect(401);
  });

  it('authenticated DELETE without a CSRF token → 403 (mutating route is CSRF-guarded)', async () => {
    if (!mongoOn) return;
    const c = await login(USERS.carol);
    await c.agent.post('/api/orgs').set('x-csrf-token', c.csrf).send({ name: 'Del Org C' }).expect(201);
    await c.agent.delete('/api/mt/vms/vany').send(DEL_BODY).expect(403); // no x-csrf-token header
  });

  it('org D cannot delete org C\'s box (cross-org IDOR) → 404, and C\'s box is untouched (no side effect)', async () => {
    if (!mongoOn) return;
    // Org C creates a box (Azure provisioning mocked → a real mirror row with an id)
    const c = await login(USERS.carol);
    await c.agent.post('/api/orgs').set('x-csrf-token', c.csrf).send({ name: 'Del Org C2' }).expect(201);
    const accountId = (await c.agent.post('/api/mt/accounts').set('x-csrf-token', c.csrf).send(ACCOUNT).expect(201)).body.id as string;
    const boxId = (await c.agent.post('/api/mt/vms').set('x-csrf-token', c.csrf).send(srv('c-box', accountId)).expect(201)).body.id as string;

    // Org D (a DIFFERENT org) tries to delete C's box by id → 404 (it is absent from D's physical collection)
    const d = await login(USERS.dave);
    await d.agent.post('/api/orgs').set('x-csrf-token', d.csrf).send({ name: 'Del Org D' }).expect(201);
    await d.agent.delete(`/api/mt/vms/${boxId}`).set('x-csrf-token', d.csrf).send(DEL_BODY).expect(404);

    // C's box is untouched — the cross-org delete had no side effect
    expect((await c.agent.get('/api/mt/vms').expect(200)).body.map((v: { id: string }) => v.id)).toContain(boxId);
  });

  it('org-admin deleting a NONEXISTENT id in their own org → 404 (nothing to remove)', async () => {
    if (!mongoOn) return;
    const c = await login(USERS.carol);
    await c.agent.post('/api/orgs').set('x-csrf-token', c.csrf).send({ name: 'Del Org C3' }).expect(201);
    await c.agent.delete('/api/mt/vms/vdoes-not-exist').set('x-csrf-token', c.csrf).send(DEL_BODY).expect(404);
  });

  it('wrong-role (§5.5): an OPERATOR member of the org cannot delete a box → 403, and the box is untouched', async () => {
    if (!mongoOn) return;
    // Org C (carol = admin) has a box
    const c = await login(USERS.carol);
    const orgId = (await c.agent.post('/api/orgs').set('x-csrf-token', c.csrf).send({ name: 'Del Org C4' }).expect(201)).body.orgId as string;
    const accountId = (await c.agent.post('/api/mt/accounts').set('x-csrf-token', c.csrf).send(ACCOUNT).expect(201)).body.id as string;
    const boxId = (await c.agent.post('/api/mt/vms').set('x-csrf-token', c.csrf).send(srv('op-box', accountId)).expect(201)).body.id as string;

    // hana is a MEMBER of C's org but only an OPERATOR (not org-admin) — the delete route is @OrgRoles('org-admin')
    const hanaUser = await app.get(UserStore).findByUsername(USERS.hana.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: `m-hana-${orgId}`, userId: hanaUser!._id, orgId, role: 'operator', createdAt: new Date() } as never);
    const h = await login(USERS.hana);
    await h.agent.post('/api/orgs/active').set('x-csrf-token', h.csrf).send({ orgId }).expect(200);

    // an in-org OPERATOR is 403 (the ROLE gate — the member IS in the org, so it's authorization, not a 404 cloak)
    await h.agent.delete(`/api/mt/vms/${boxId}`).set('x-csrf-token', h.csrf).send(DEL_BODY).expect(403);
    // no side effect — the box is still there for the admin
    expect((await c.agent.get('/api/mt/vms').expect(200)).body.map((v: { id: string }) => v.id)).toContain(boxId);
  });

  it('happy path: an org-admin deletes their OWN mock-provisioned box → 204, and it is gone (bug 2026-07-25 regression)', async () => {
    if (!mongoOn) return;
    // create a box (Azure provisioning mocked → azureId /subscriptions/mock/…), then delete it through the REAL
    // resolveLive path. Before the fix this 500'd (AzurePowerError: the mock subscription ≠ the account scope).
    const c = await login(USERS.carol);
    await c.agent.post('/api/orgs').set('x-csrf-token', c.csrf).send({ name: 'Del Org Happy' }).expect(201);
    const accountId = (await c.agent.post('/api/mt/accounts').set('x-csrf-token', c.csrf).send(ACCOUNT).expect(201)).body.id as string;
    const boxId = (await c.agent.post('/api/mt/vms').set('x-csrf-token', c.csrf).send(srv('doomed', accountId)).expect(201)).body.id as string;
    expect((await c.agent.get('/api/mt/vms').expect(200)).body).toHaveLength(1);

    await c.agent.delete(`/api/mt/vms/${boxId}`).set('x-csrf-token', c.csrf).send(DEL_BODY).expect(204); // no 500

    expect((await c.agent.get('/api/mt/vms').expect(200)).body).toHaveLength(0); // the mirror row is gone
    await c.agent.get(`/api/mt/vms/${boxId}`).expect(404);
  });

  it('malicious/invalid payload (§5.5): a bad data-disk choice, or the retired cleanup flags → 400, no side effect', async () => {
    if (!mongoOn) return;
    const c = await login(USERS.carol);
    await c.agent.post('/api/orgs').set('x-csrf-token', c.csrf).send({ name: 'Del Org C5' }).expect(201);
    // valid auth + CSRF + admin role → the ValidationPipe rejects the bad DeleteVmDto BEFORE the service runs
    await c.agent.delete('/api/mt/vms/vany').set('x-csrf-token', c.csrf).send({ dataDisks: 'yes' }).expect(400);
    await c.agent.delete('/api/mt/vms/vany').set('x-csrf-token', c.csrf).send({ deleteDisks: true, deletePublicIp: true }).expect(400); // the retired body
  });
});
