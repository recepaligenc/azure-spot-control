import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { MtCostService } from '../src/org/mt-cost/mt-cost.service';
import { UserStore } from '../src/users/user-store.service';
import { OrgStore } from '../src/org/org-store';
import type { CostDoc } from '../src/org/repos/cost.repo';
import type { OrgContext } from '../src/org/org.service';
import { randomBytes } from 'node:crypto';

const PW = 'Sup3r-Secret-Pw!';
const USERS = { eve: { username: 'mtcb-eve', password: PW }, frank: { username: 'mtcb-frank', password: PW } };

describe('Multi-tenant cost+budget — route-level cross-org IDOR + roles (e2e)', () => {
  let app: INestApplication;
  let cost: MtCostService;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    cost = app.get(MtCostService);
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY here, never silent-skip to a false-green
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const passwordHash = await AuthService.hash(PW);
    for (const u of Object.values(USERS)) {
      await seedUser(app, u.username, passwordHash, 'operator');
    }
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
  const ctx = (orgId: string, userId: string): OrgContext => ({ userId, orgId, role: 'org-admin', subtreeIds: [orgId] });

  it('budget set/list + cost list are org-isolated; cross-org sees nothing', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.eve);
    const orgE = (await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org E' }).expect(201)).body.orgId as string;
    const f = await login(USERS.frank);
    await f.agent.post('/api/orgs').set('x-csrf-token', f.csrf).send({ name: 'Org F' }).expect(201);

    // Eve (org-admin of E) sets the global budget (PUT — the reshaped budget API); the cost job records a snapshot for E
    await e.agent.put('/api/mt/budget').set('x-csrf-token', e.csrf).send({ target: 500, thresholdPct: 80 }).expect(200);
    await cost.record(ctx(orgE, USERS.eve.username), { azureId: '/x/vm', scope: 'vm', monthKey: '2026-06', liveEstimate: 42, billedActual: null, currency: 'USD' });

    // Eve sees HER budget + cost snapshot; Frank (org F) sees NEITHER (org-isolated by physical collection)
    expect((await e.agent.get('/api/mt/budget').expect(200)).body).toMatchObject({ target: 500, thresholdPct: 80, currency: 'USD' });
    expect((await e.agent.get('/api/mt/cost/snapshots').expect(200)).body.map((c: { liveEstimate: number }) => c.liveEstimate)).toEqual([42]);
    expect((await f.agent.get('/api/mt/budget').expect(200)).body).toMatchObject({ target: 0 }); // no budget set → default 0
    expect((await f.agent.get('/api/mt/cost/snapshots').expect(200)).body).toEqual([]);
  });

  it('an OPERATOR can neither SET nor READ a budget — budget is MONEY data (admin/finops/auditor only, codex Phase-4)', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.eve);
    const orgId = (await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org E-role' }).expect(201)).body.orgId as string;
    // add Frank to this org as an OPERATOR (directly — simulating an invite); his session userId == his user.id
    const frankUser = await app.get(UserStore).findByUsername(USERS.frank.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: 'm-fr-' + orgId, userId: frankUser!._id, orgId, role: 'operator', createdAt: new Date() } as never);

    const f = await login(USERS.frank);
    await f.agent.post('/api/orgs/active').set('x-csrf-token', f.csrf).send({ orgId }).expect(200); // switch into the org
    await f.agent.put('/api/mt/budget').set('x-csrf-token', f.csrf).send({ target: 9, thresholdPct: 50 }).expect(403); // operator → no write
    await f.agent.get('/api/mt/budget').expect(403); // and no READ either — money data is not for a plain operator (was a leak)
    await f.agent.get('/api/mt/cost').expect(403); // same for cost spend
    // the org-admin owner CAN still read both
    await e.agent.get('/api/mt/budget').expect(200);
    await e.agent.get('/api/mt/cost').expect(200);
  });

  it('GET /api/mt/budget/tags lists every saved tag budget on every key (UI-F-006) · 401 unauthenticated', async () => {
    await request(server()).get('/api/mt/budget/tags').expect(401);
    if (!mongoOn) return;
    const e = await login(USERS.eve);
    await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org E-tags' }).expect(201);
    await e.agent.post('/api/mt/budget/tag').set('x-csrf-token', e.csrf).send({ tagKey: 'team', tagValue: 'platform', target: 300 }).expect(200);
    await e.agent.post('/api/mt/budget/tag').set('x-csrf-token', e.csrf).send({ tagKey: 'project', tagValue: 'alpha', target: 100 }).expect(200);
    const rows = (await e.agent.get('/api/mt/budget/tags').expect(200)).body as Array<{ tagKey: string; label: string; target: number; scope: string }>;
    expect(rows.map((r) => [r.tagKey, r.label, r.target, r.scope])).toEqual([['project', 'alpha', 100, 'tag'], ['team', 'platform', 300, 'tag']]);
  });

  // OPTIONAL Wave-4 e2e — proves the shipped `mt-cost.controller.trend(ctx, 90)` fix honors a 90-day window (not the
  // service default of 14). MtCostService.record() auto-stamps asOf=now (Omit<CostDoc,'asOf'>), so multiple DISTINCT
  // past DAYS cannot be seeded through it. Instead we insert past-dated account-rollup CostDocs DIRECTLY into the org's
  // per-org cost collection (`o_<orgId>_cost`) via the SAME OrgStore choke point the repo uses:
  // `orgStore.for(orgId).collection('cost')` (mirrors MongoCostRepo.coll / MongoVmsRepo). trend() reads
  // listAccountSnapshotsSince(ctx, now-90d) → filters {scope:'account', azureId:null, asOf>=since} → collapses to ONE
  // point/day. Seeding 20 rows across now-1d..now-20d = 20 DISTINCT calendar days: with a 14-day cap only ~14 survive;
  // with the 90-day window all >14 do — so points.length >= 15 (and the earliest > 14 days ago) is the discriminator.
  it('GET /api/mt/cost/trend returns UP TO 90 days — the 90-day window is honored, not capped at the 14-day default', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.eve);
    const orgId = (await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org E-trend' }).expect(201)).body.orgId as string;

    // Seed 20 account-rollup snapshots at now-1d .. now-20d — 20 distinct past calendar days, all inside the 90-day
    // window but BEYOND the 14-day service default. Inserted directly (record() would stamp asOf=now on every row).
    const DAYS = 20;
    // Read the clock ONCE: deriving every asOf from a single instant guarantees 20 DISTINCT UTC calendar days (exactly
    // 24h apart, and UTC has no DST). Calling Date.now() inside the loop could straddle a UTC midnight, collapsing two
    // rows onto one YYYY-MM-DD and flaking the `=== DAYS` count (codex).
    const base = Date.now();
    const rows: CostDoc[] = [];
    for (let d = 1; d <= DAYS; d++) {
      const asOf = new Date(base - d * 86_400_000);
      rows.push({
        _id: 'c' + randomBytes(12).toString('hex'),
        orgId,
        azureId: null, // account/org rollup — the only scope trend() reads
        scope: 'account',
        monthKey: asOf.toISOString().slice(0, 7),
        liveEstimate: 10 + d,
        billedActual: d > 2 ? 5 + d : null, // recent 2 days lag (billed=null) — mirrors the ~2d Cost-Management lag
        currency: 'USD',
        asOf,
      });
    }
    await app.get(OrgStore).for(orgId).collection<CostDoc>('cost').insertMany(rows as never);

    const trend = (await e.agent.get('/api/mt/cost/trend').expect(200)).body as { currency: string; points: Array<{ date: string; estimate: number; billed: number | null }> };

    // 90-day window honored: >14 distinct days returned (the 14-day default would cap at ~14). 20 seeded days → 20 points.
    expect(trend.points.length).toBeGreaterThanOrEqual(15);
    expect(trend.points.length).toBe(DAYS);
    // ...and the earliest point is >14 days old — proof the read is NOT clipped to the 14-day default window.
    const earliest = new Date(trend.points[0].date + 'T00:00:00.000Z').getTime();
    const cutoff14 = Date.now() - 14 * 86_400_000;
    expect(earliest).toBeLessThan(cutoff14);
    // points are day-collapsed and date-ascending (chart contract) — sanity that we read the account-rollup series.
    for (let i = 1; i < trend.points.length; i++) {
      expect(trend.points[i].date > trend.points[i - 1].date).toBe(true);
    }
    expect(trend.currency).toBe('USD');
  });
});
