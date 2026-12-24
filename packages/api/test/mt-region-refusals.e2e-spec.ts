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
import { OrgStore } from '../src/org/org-store';
import { RegionRefusalsRepo } from '../src/org/repos/region-refusals.repo';
import { MtRegionRefusalsModule } from '../src/org/mt-region-refusals/mt-region-refusals.module';
import { MtRegionRefusalsController } from '../src/org/mt-region-refusals/mt-region-refusals.controller';
import type { OrgContext } from '../src/org/org.service';

/**
 * LIVE-F2 read route `GET /api/mt/region-refusals?accountId=` through the real app (plan v7 §5.4, AC3; global §5.5):
 * 401 without a session · 400 for every malformed id and for an unknown one · 403 for an in-org operator (org-admin
 * only, like create) · another org's account id is "no such account" and returns none of that org's marks · the
 * same subscription in two orgs stays independent · the owner sees exactly region + time, never the attempt id ·
 * and the store the route reads is the one the module exports (composition root).
 */
const PW = 'Sup3r-Secret-Pw!';
const USERS = { ada: { username: 'rr-ada', password: PW }, bo: { username: 'rr-bo', password: PW }, cy: { username: 'rr-cy', password: PW } };
const SUB = '11111111-2222-3333-4444-555555555555';
const ACCOUNT = { name: 'azure-1', subscriptionId: SUB, azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' };

describe('LIVE-F2 region refusals — read route security (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile(); // AppModule ONLY (review R3-01)
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const passwordHash = await AuthService.hash(PW);
    for (const u of Object.values(USERS)) await seedUser(app, u.username, passwordHash, 'operator');
  }, 60000);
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
  async function orgWithAccount(who: { username: string; password: string }, name: string) {
    const s = await login(who);
    const orgId = (await s.agent.post('/api/orgs').set('x-csrf-token', s.csrf).send({ name }).expect(201)).body.orgId as string;
    const accountId = (await s.agent.post('/api/mt/accounts').set('x-csrf-token', s.csrf).send(ACCOUNT).expect(201)).body.id as string;
    return { ...s, orgId, accountId, ctx: { orgId, userId: who.username, role: 'org-admin', subtreeIds: [orgId] } as OrgContext };
  }

  /** A "no such account" rejection carries that reason and nothing of the marks (review R4-01). */
  function expectNoSuchAccount(body: unknown, attemptId: string) {
    const text = JSON.stringify(body);
    expect(text).toContain('no such account in this organization');
    expect(text).not.toContain('westeurope');
    expect(text).not.toContain(attemptId);
    expect(body).not.toHaveProperty('refusals');
  }

  // Composition root, through the REAL AppModule only (review R2-02, R3-01): the feature module is registered (select
  // throws otherwise, and every HTTP test below 404s), it declares the store as an export for the create path, and the
  // route's injected store is that module's own instance.
  it('AppModule registers the feature module, the module exports the store, and the route reads that instance', () => {
    const feature = app.select(MtRegionRefusalsModule);
    const moduleStore = feature.get(RegionRefusalsRepo, { strict: true });
    expect(moduleStore).toBeInstanceOf(RegionRefusalsRepo);
    expect(Reflect.getMetadata('exports', MtRegionRefusalsModule)).toContain(RegionRefusalsRepo);
    const routeRepo = (feature.get(MtRegionRefusalsController, { strict: true }) as unknown as { refusals: unknown }).refusals;
    expect(routeRepo).toBe(moduleStore);
  });

  it('no session → 401', async () => {
    await request(server()).get('/api/mt/region-refusals?accountId=acc1').expect(401);
  });

  it('every malformed account id → 400, and an unknown one → 400', async () => {
    if (!mongoOn) return;
    const e = await orgWithAccount(USERS.ada, 'RR Bad');
    for (const q of ['', '?accountId=', '?accountId=a%20b', '?accountId=..%2Fx', `?accountId=${'a'.repeat(65)}`, '?accountId[$ne]=x']) {
      await e.agent.get(`/api/mt/region-refusals${q}`).expect(400);
    }
    await e.agent.get('/api/mt/region-refusals?accountId=nosuchaccount').expect(400);
  });

  it('the owner sees the refused region and its time — never the attempt id; a success clears it', async () => {
    if (!mongoOn) return;
    const e = await orgWithAccount(USERS.ada, 'RR Owner');
    const repo = app.get(RegionRefusalsRepo, { strict: false });
    await repo.record(e.ctx, { subscriptionId: SUB, region: 'westeurope', outcome: 'refused', attemptId: 'att-hidden' });
    const body = (await e.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(200)).body;
    expect(body).toMatchObject({ v: 1, accountId: e.accountId, refusals: [{ region: 'westeurope' }] });
    expect(Date.parse(body.refusals[0].refusedAt)).not.toBeNaN();
    expect(Object.keys(body.refusals[0]).sort()).toEqual(['refusedAt', 'region']);
    expect(JSON.stringify(body)).not.toContain('att-hidden');
    await repo.record(e.ctx, { subscriptionId: SUB, region: 'westeurope', outcome: 'succeeded', attemptId: 'att-2' });
    expect((await e.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(200)).body.refusals).toEqual([]);
  });

  it('cross-org: org F naming org E\'s REAL account id gets "no such account", none of E\'s marks, and E is unchanged', async () => {
    if (!mongoOn) return;
    const e = await orgWithAccount(USERS.ada, 'RR E');
    const f = await orgWithAccount(USERS.bo, 'RR F'); // org F holds the SAME subscription id under its own account
    const repo = app.get(RegionRefusalsRepo, { strict: false });
    await repo.record(e.ctx, { subscriptionId: SUB, region: 'westeurope', outcome: 'refused', attemptId: 'att-e' });
    const before = await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray();
    const rejected = await f.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(400); // E's id is not in F's collection
    expectNoSuchAccount(rejected.body, 'att-e'); // review R4-01: the right reason, and no mark in the error either
    expect((await f.agent.get(`/api/mt/region-refusals?accountId=${f.accountId}`).expect(200)).body.refusals).toEqual([]); // same subscription, independent
    expect(await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray()).toEqual(before);
    expect(await app.get(OrgStore).for(f.orgId).collection('region_refusals').countDocuments({})).toBe(0);
  });

  // Review round 1, R1-02: a repeated id and forged extra parameters are refused, and nothing changes.
  it('a repeated account id, or forged extra parameters beside a valid one → 400, and nothing changes', async () => {
    if (!mongoOn) return;
    const e = await orgWithAccount(USERS.ada, 'RR Extra');
    const repo = app.get(RegionRefusalsRepo, { strict: false });
    await repo.record(e.ctx, { subscriptionId: SUB, region: 'westeurope', outcome: 'refused', attemptId: 'att-x' });
    const before = await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray();
    const id = e.accountId;
    for (const q of [`accountId=${id}&accountId=${id}`, `accountId=${id}&accountId=other`, `accountId=${id}&subscriptionId=${SUB}`,
      `accountId=${id}&region=eastus`, `accountId=${id}&orgId=${e.orgId}`]) {
      await e.agent.get(`/api/mt/region-refusals?${q}`).expect(400);
    }
    expect(await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray()).toEqual(before);
  });

  // Review round 1, R1-01 (plan AC3): access that was valid is gone once the connection, or the membership, is removed.
  it('a removed connection → "no such account"; the marks stay as they were (they belong to the subscription)', async () => {
    if (!mongoOn) return;
    const e = await orgWithAccount(USERS.ada, 'RR Removed');
    const repo = app.get(RegionRefusalsRepo, { strict: false });
    await repo.record(e.ctx, { subscriptionId: SUB, region: 'westeurope', outcome: 'refused', attemptId: 'att-r' });
    await e.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(200);
    const before = await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray();
    await e.agent.delete(`/api/mt/accounts/${e.accountId}`).set('x-csrf-token', e.csrf).expect(204);
    const rejected = await e.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(400);
    expectNoSuchAccount(rejected.body, 'att-r');
    expect(await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray()).toEqual(before);
  });

  it('a removed membership → the former org-admin can no longer read (403), and the marks stay as they were', async () => {
    if (!mongoOn) return;
    const e = await orgWithAccount(USERS.ada, 'RR Member');
    const repo = app.get(RegionRefusalsRepo, { strict: false });
    await repo.record(e.ctx, { subscriptionId: SUB, region: 'westeurope', outcome: 'refused', attemptId: 'att-m' });
    const cyUser = await app.get(UserStore).findByUsername(USERS.cy.username);
    const memberships = app.get(MongoService).registryCollection('memberships');
    await memberships.insertOne({ _id: `m-rr-cy-admin-${e.orgId}`, userId: cyUser!._id, orgId: e.orgId, role: 'org-admin', createdAt: new Date() } as never);
    const c = await login(USERS.cy);
    await c.agent.post('/api/orgs/active').set('x-csrf-token', c.csrf).send({ orgId: e.orgId }).expect(200);
    await c.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(200); // valid access first
    const before = await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray();
    expect((await memberships.deleteOne({ _id: `m-rr-cy-admin-${e.orgId}` } as never)).deletedCount).toBe(1);
    const res = await c.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(403); // the SESSION is still valid
    expect(JSON.stringify(res.body)).toContain('not a member of the active org'); // the membership check, not a lost session
    expect(await app.get(OrgStore).for(e.orgId).collection('region_refusals').find({}).toArray()).toEqual(before);
  });

  it('an in-org OPERATOR → 403 (org-admin only, like create)', async () => {
    if (!mongoOn) return;
    const e = await orgWithAccount(USERS.ada, 'RR Role');
    const cyUser = await app.get(UserStore).findByUsername(USERS.cy.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: `m-rr-cy-${e.orgId}`, userId: cyUser!._id, orgId: e.orgId, role: 'operator', createdAt: new Date() } as never);
    const c = await login(USERS.cy);
    await c.agent.post('/api/orgs/active').set('x-csrf-token', c.csrf).send({ orgId: e.orgId }).expect(200);
    await c.agent.get(`/api/mt/region-refusals?accountId=${e.accountId}`).expect(403);
  });
});
