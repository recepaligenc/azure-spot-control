import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';

const STRONG = 'Sup3r-Secret-Pw!';
const cleanRegUsers = (app: INestApplication) => app.get(MongoService).registryCollection('users').deleteMany({ username: { $regex: '^reg-' } } as never);

describe('Self-serve registration (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    // clean any prior runs
    await cleanRegUsers(app);
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await cleanRegUsers(app);
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function csrfAgent(ip?: string) {
    const agent = request.agent(server());
    let r = agent.get('/api/auth/csrf');
    if (ip) r = r.set('x-forwarded-for', ip);
    const { body } = await r.expect(200);
    return { agent, csrf: body.csrfToken as string };
  }

  it('register → new user + a first Free org → can log in and sees that org', async () => {
    const { agent, csrf } = await csrfAgent();
    await agent.post('/api/auth/register').set('x-csrf-token', csrf).send({ username: 'reg-alice', password: STRONG }).expect(201);
    // does NOT auto-login: /me is still 401 before signing in
    await agent.get('/api/auth/me').expect(401);
    // sign in
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username: 'reg-alice', password: STRONG }).expect(200);
    if (mongoOn) {
      const orgs = (await agent.get('/api/orgs').expect(200)).body;
      expect(orgs).toHaveLength(1);
      expect(orgs[0]).toMatchObject({ name: "reg-alice's workspace", role: 'org-admin' });
    }
  });

  it('a re-register with the SAME credentials RESUMES (idempotent 201); a DIFFERENT password → 409 (codex)', async () => {
    const { agent, csrf } = await csrfAgent();
    await agent.post('/api/auth/register').set('x-csrf-token', csrf).send({ username: 'reg-dup', password: STRONG }).expect(201);
    // same creds → resumable success (recovers a half-completed onboarding), still exactly one org
    await agent.post('/api/auth/register').set('x-csrf-token', csrf).send({ username: 'reg-dup', password: STRONG }).expect(201);
    // a different password → the name is genuinely taken
    await agent.post('/api/auth/register').set('x-csrf-token', csrf).send({ username: 'reg-dup', password: 'Different-Pw-9xy' }).expect(409);
    if (mongoOn) {
      await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username: 'reg-dup', password: STRONG }).expect(200);
      expect((await agent.get('/api/orgs').expect(200)).body).toHaveLength(1); // not duplicated by the resume
    }
  });

  it('rejects a weak password (too short / no digit) → 400, no user', async () => {
    const { agent, csrf } = await csrfAgent();
    await agent.post('/api/auth/register').set('x-csrf-token', csrf).send({ username: 'reg-weak', password: 'short' }).expect(400);
    await agent.post('/api/auth/register').set('x-csrf-token', csrf).send({ username: 'reg-weak', password: 'noDigitsHereXX' }).expect(400);
  });

  it('per-IP rate limit eventually blocks mass sign-ups (429)', async () => {
    const IP = '7.7.7.7';
    const { agent, csrf } = await csrfAgent(IP);
    let saw429 = false;
    for (let i = 0; i < 40 && !saw429; i++) {
      const r = await agent.post('/api/auth/register').set('x-csrf-token', csrf).set('x-forwarded-for', IP).send({ username: `reg-bulk-${i}`, password: STRONG });
      if (r.status === 429) saw429 = true;
    }
    expect(saw429).toBe(true);
  });
});
