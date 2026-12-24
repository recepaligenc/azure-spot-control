import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

// Proves the per-package USER limit is enforced at the route: a Free org (cap 2) — the creator is member 1,
// adding member 2 works, adding member 3 → 402 PLAN_LIMIT with an upgrade target. No subscription = Free.
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'cap-admin', password: PW };
const U2 = 'cap-user2';
const U3 = 'cap-user3';

describe('Entitlement — per-plan user cap (e2e)', () => {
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
    for (const u of [ADMIN.username, U2, U3]) {
      await seedUser(app, u, passwordHash, 'operator');
    }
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

  it('Free org (cap 2): creator + 1 added is OK; the 3rd → 402 PLAN_LIMIT with an upgrade target', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Cap Org' }).expect(201);

    // creator is member #1. Add member #2 → ok (now at the cap of 2)
    await agent.post('/api/orgs/members').set('x-csrf-token', csrf).send({ username: U2, role: 'operator' }).expect(201);
    expect((await agent.get('/api/orgs/members').expect(200)).body).toHaveLength(2);

    // member #3 → 402 with the limit + upgrade target
    const res = await agent.post('/api/orgs/members').set('x-csrf-token', csrf).send({ username: U3, role: 'operator' }).expect(402);
    expect(res.body).toMatchObject({ code: 'PLAN_LIMIT', resource: 'users', limit: 2, current: 2, upgradeTo: 'standard' });
    // and no side effect — still 2 members
    expect((await agent.get('/api/orgs/members').expect(200)).body).toHaveLength(2);
  });

  it('a user already seated in the subtree can join a SUB-org even at the cap (distinct-user model — codex)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    const root = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Distinct Root' }).expect(201)).body.orgId as string;
    // fill the Free cap (2): creator (#1) + U2 (#2)
    await agent.post('/api/orgs/members').set('x-csrf-token', csrf).send({ username: U2, role: 'operator' }).expect(201);
    // a sub-org under the root
    const sub = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Distinct Sub', parentId: root }).expect(201)).body.orgId as string;
    // switch into the sub-org and add U2 (already seated in the subtree) → ALLOWED at cap (no new seat)
    await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId: sub }).expect(200);
    await agent.post('/api/orgs/members').set('x-csrf-token', csrf).send({ username: U2, role: 'operator' }).expect(201);
    // but a brand-NEW user into the sub-org → 402 (would be a 3rd distinct seat)
    await agent.post('/api/orgs/members').set('x-csrf-token', csrf).send({ username: U3, role: 'operator' }).expect(402);
  });
});
