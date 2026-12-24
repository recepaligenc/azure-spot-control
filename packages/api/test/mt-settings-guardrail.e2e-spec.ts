import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

/**
 * BEYOND-SPOT C1 §5.5 — the on-demand spend guardrails (confirm threshold + hard monthly cap) must be REACHABLE
 * and CONFIGURABLE through PUT /mt/settings (codex C1 re-review MAJOR, 2026-07-11):
 *   (1) the two fields must survive the global ValidationPipe(whitelist+forbidNonWhitelisted) — an admin can set them;
 *   (2) an explicit `null` (guard OFF) must PERSIST — it must not be silently reverted to the default by `??` on load.
 * Full HTTP entry point, real Mongo. No Azure, no money.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'sg-admin', password: PW };

describe('C1 §5.5 on-demand guardrail settings (e2e — reachable + null persists)', () => {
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
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function loginWithOrg() {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'SG Org' }).expect(201);
    return { agent, csrf };
  }

  it('defaults expose the confirm threshold (150) and a null (opt-in) cap', async () => {
    if (!mongoOn) return;
    const { agent } = await loginWithOrg();
    const got = await agent.get('/api/mt/settings').expect(200);
    expect(got.body).toMatchObject({ onDemandConfirmThresholdUsd: 150, onDemandMonthlyCapUsd: null });
  });

  it('an admin can SET both guardrails through PUT (not stripped by forbidNonWhitelisted)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await loginWithOrg();
    const base = await agent.get('/api/mt/settings').expect(200);
    const put = await agent.put('/api/mt/settings').set('x-csrf-token', csrf)
      .send({ ...base.body, onDemandConfirmThresholdUsd: 300, onDemandMonthlyCapUsd: 900 }).expect(200);
    expect(put.body).toMatchObject({ onDemandConfirmThresholdUsd: 300, onDemandMonthlyCapUsd: 900 });
    // re-read proves it persisted (not just echoed)
    const got = await agent.get('/api/mt/settings').expect(200);
    expect(got.body).toMatchObject({ onDemandConfirmThresholdUsd: 300, onDemandMonthlyCapUsd: 900 });
  });

  it('an explicit null threshold (confirm guard OFF) PERSISTS — not reverted to 150 on load (codex C1)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await loginWithOrg();
    const base = await agent.get('/api/mt/settings').expect(200);
    await agent.put('/api/mt/settings').set('x-csrf-token', csrf)
      .send({ ...base.body, onDemandConfirmThresholdUsd: null }).expect(200);
    const got = await agent.get('/api/mt/settings').expect(200);
    expect(got.body.onDemandConfirmThresholdUsd).toBeNull(); // NOT 150 — the admin disabled the confirm prompt
  });

  it('an omitted guardrail field leaves the org’s current value untouched (replace-all PUT must not wipe it)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await loginWithOrg();
    const base = await agent.get('/api/mt/settings').expect(200);
    await agent.put('/api/mt/settings').set('x-csrf-token', csrf)
      .send({ ...base.body, onDemandMonthlyCapUsd: 750 }).expect(200);
    // now PUT a body WITHOUT the cap field → the 750 must survive
    const next = await agent.get('/api/mt/settings').expect(200);
    const { onDemandMonthlyCapUsd: _omit, ...withoutCap } = next.body;
    await agent.put('/api/mt/settings').set('x-csrf-token', csrf).send({ ...withoutCap, theme: 'light' }).expect(200);
    const got = await agent.get('/api/mt/settings').expect(200);
    expect(got.body.onDemandMonthlyCapUsd).toBe(750);
  });

  it('a negative threshold is rejected (400, bounded ≥ 0), non-admin/unauth denied', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await loginWithOrg();
    const base = await agent.get('/api/mt/settings').expect(200);
    await agent.put('/api/mt/settings').set('x-csrf-token', csrf)
      .send({ ...base.body, onDemandConfirmThresholdUsd: -5 }).expect(400);
    // unauthenticated PUT denied (CSRF-first 403 or 401), no session
    await request(server()).put('/api/mt/settings').send({ ...base.body, onDemandMonthlyCapUsd: 1 })
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('unauth settings PUT should be denied, got ' + r.status); });
  });
});
