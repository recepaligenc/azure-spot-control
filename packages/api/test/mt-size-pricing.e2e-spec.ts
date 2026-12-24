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
 * M15 size-pricing endpoint (BEYOND-SPOT wave C3) through the REAL HTTP entry. Asserts RBAC + region validation +
 * the response SHAPE (catalog sizes + the compute-only disclosure). Rates may be null when prices.azure.com is
 * unreachable in the test env — that's the honest "— not $0" path; we assert shape, not live numbers.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'sp-admin', password: PW };

describe('M15 size pricing (e2e)', () => {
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
  async function login() {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(ADMIN).expect(200);
    await agent.post('/api/orgs').set('x-csrf-token', body.csrfToken).send({ name: 'SP Org' }).expect(201);
    return agent;
  }

  it('unauthenticated → 401', async () => {
    if (!mongoOn) return;
    await request(server()).get('/api/mt/cost/sizes?region=eastus').expect(401);
  });

  it('a bad region → 400 (whitelist)', async () => {
    if (!mongoOn) return;
    const agent = await login();
    await agent.get('/api/mt/cost/sizes?region=moonbase-1').expect(400);
    await agent.get('/api/mt/cost/sizes').expect(400); // missing
  });

  it('returns the catalog with per-size fields + the compute-only disclosure (rates null-tolerant)', async () => {
    if (!mongoOn) return;
    const agent = await login();
    const res = await agent.get('/api/mt/cost/sizes?region=eastus').expect(200);
    expect(res.body.v).toBe(1);
    expect(res.body.region).toBe('eastus');
    expect(Array.isArray(res.body.sizes)).toBe(true);
    expect(res.body.sizes.length).toBeGreaterThanOrEqual(6);
    expect(res.body.disclosure).toMatch(/compute only/i);
    for (const s of res.body.sizes) {
      expect(typeof s.size).toBe('string');
      expect(s.basis).toBe('payg-list-compute-only');
      // spot/onDemand hourly are number|null; monthly = hourly×730 or null — NEVER undefined
      expect(['number', 'object']).toContain(typeof s.onDemandHourly); // object = null
      if (s.onDemandHourly === null) expect(s.onDemandMonthly247).toBeNull(); // null in → null out (never 0)
    }
    // a non-spot-capable size never reports a spot rate
    const b2s = res.body.sizes.find((s: { size: string }) => s.size === 'Standard_B2s');
    expect(b2s.spotHourly).toBeNull();
  });
});
