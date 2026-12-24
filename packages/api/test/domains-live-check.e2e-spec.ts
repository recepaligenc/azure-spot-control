import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { MtDomainsService } from '../src/org/mt-domains/mt-domains.service';
import { DnsCheckBudget } from '../src/org/mt-domains/dns-check-budget';

/**
 * UI-F-015 — the domain checks in the booted app (real Mongo):
 * - the capability route answers what this installation can do (DOMAINS_LIVE_DNS unset here → false);
 * - composition root: MtDomainsService holds the module's ONE DnsCheckBudget;
 * - the budget (acceptance A5c): a second live check of the same domain inside the interval is a 429 and makes no query;
 *   the per-org hourly bound refuses the next check once reached.
 * No DNS query leaves this suite: the checks passed to the budget are local functions.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'dl-admin', password: PW };

describe('UI-F-015 domain live check (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    delete process.env.DOMAINS_LIVE_DNS;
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

  it('capability: a member reads liveDnsCheck=false while the live resolver is off; no session is refused', async () => {
    if (!mongoOn) return;
    const agent = request.agent(app.getHttpServer());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(ADMIN).expect(200);
    await agent.post('/api/orgs').set('x-csrf-token', body.csrfToken).send({ name: 'DL Org' }).expect(201);
    expect((await agent.get('/api/v1/mt/domains/capabilities').expect(200)).body).toEqual({ liveDnsCheck: false });
    await request(app.getHttpServer()).get('/api/v1/mt/domains/capabilities')
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('no session should be refused, got ' + r.status); });
  });

  it('composition root + budget: the service holds the one budget; a repeat check inside the interval and an over-hour check are 429 with no query', async () => {
    if (!mongoOn) return;
    const budget = app.get(DnsCheckBudget);
    expect((app.get(MtDomainsService) as unknown as { dnsBudget?: unknown }).dnsBudget).toBe(budget);

    const org = `o-dl-${Date.now()}`;
    const check = jest.fn(async () => 'answered');
    expect(await budget.run(org, 'd1', check)).toBe('answered');
    await expect(budget.run(org, 'd1', check)).rejects.toMatchObject({ category: 'check_rate_limited', status: 429 });
    expect(check).toHaveBeenCalledTimes(1);

    const saved = budget.limits;
    budget.limits = { ...saved, perOrgPerHour: 2 };
    try {
      expect(await budget.run(org, 'd2', check)).toBe('answered');
      await expect(budget.run(org, 'd3', check)).rejects.toMatchObject({ category: 'check_rate_limited', status: 429 });
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      budget.limits = saved;
    }
  });
});
