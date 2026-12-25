import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

// The per-plan SPOT-SERVER cap enforced on the org-scoped create path (Azure provisioning mocked, no live VM).
// Free = 1 server: the 1st create succeeds, the 2nd → 402 PLAN_LIMIT (no Azure call, no extra vms doc).
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'srv-admin', password: PW };
const ACCOUNT = { name: 'azure-1', subscriptionId: '11111111-2222-3333-4444-555555555555', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' };
const srv = (name: string, accountId: string) => ({ name, accountId, region: 'eastus', size: 'Standard_F8s_v2', maxPrice: -1 });

describe('Multi-tenant server create — per-plan server cap (e2e)', () => {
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
    await seedUser(app, ADMIN.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login() {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(ADMIN).expect(200);
    return { agent, csrf: body.csrfToken as string };
  }

  it('Free org: the 1st spot server is created (mocked Azure); the 2nd → 402 PLAN_LIMIT, no extra server', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Server Org' }).expect(201);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;

    // a create for a FOREIGN/nonexistent account is rejected (no cap consumed) — codex blocker
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv('bad', 'not-my-account')).expect(400);

    // 1st server → created (spot-only), provisioned with a real (mock) azure id
    const v1 = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv('box-one', accountId)).expect(201);
    expect(v1.body).toMatchObject({ name: 'box-one', priority: 'spot', powerState: 'starting' });
    expect(v1.body.azureId).not.toMatch(/^pending:/); // confirmed, not left pending

    // the org now has exactly 1 server
    expect((await agent.get('/api/mt/vms').expect(200)).body).toHaveLength(1);

    // 2nd server → 402 PLAN_LIMIT (Free cap is 1), and NO extra vms doc was left behind
    const v2 = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv('box-two', accountId)).expect(402);
    expect(v2.body).toMatchObject({ code: 'PLAN_LIMIT', resource: 'servers', limit: 1, current: 1, upgradeTo: 'standard' });
    expect((await agent.get('/api/mt/vms').expect(200)).body).toHaveLength(1); // still 1 — the reservation rolled back
  });

  // DEV provision-mode DOUBLE-GATE (§5.5): the live gate (IDLEZERO_ALLOW_LIVE_CREATE) is OFF in the test env, so a
  // per-box 'live' request must be REFUSED (400, no VM, no money), while 'mock' still creates. This pins that a
  // UI/client can never force a real spend past the deployment gate.
  it("provisionMode 'live' with the gate OFF → 400, no VM created; 'mock' still creates; config reports gate off", async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Mode Org' }).expect(201);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;

    // the config endpoint reports the gate is off (drives the UI's disabled "live" toggle)
    expect((await agent.get('/api/mt/vms/provision-config').expect(200)).body).toEqual({ liveCreateEnabled: false, spendEnabled: false });

    // 'live' + gate off → 400, and NO vms doc was created (no cap consumed, no money)
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send({ ...srv('live-box', accountId), provisionMode: 'live' }).expect(400);
    expect((await agent.get('/api/mt/vms').expect(200)).body).toHaveLength(0);

    // 'mock' → created (the safe path), even though the same request shape carried the mode
    const v = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send({ ...srv('mock-box', accountId), provisionMode: 'mock' }).expect(201);
    expect(v.body).toMatchObject({ name: 'mock-box', priority: 'spot' });
    expect(v.body.azureId).toMatch(/^\/subscriptions\/mock\//); // the mock provisioner's azure id prefix
  });
});
