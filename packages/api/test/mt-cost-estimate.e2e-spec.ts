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
import { RetailPricesService, type HourlyRate } from '../src/pricing/retail-prices.service';

const PW = 'Sup3r-Secret-Pw!';
const USERS = { owner: { username: 'mtce-owner', password: PW }, op: { username: 'mtce-op', password: PW } };

/**
 * A DETERMINISTIC Retail-Prices fake (§3.4 — the e2e never hits the live prices.azure.com): spot compute, a monthly
 * OS-disk rate, and an hourly public-IP rate, all in USD. `mode` flips it to the honesty edge cases: compute unknown
 * (→ 'partial', running null but idle shown) and everything unknown (→ 'unknown', both null).
 */
class FakeRates {
  mode: 'ok' | 'no-compute' | 'nothing' = 'ok';
  async getHourlyRate(): Promise<HourlyRate | null> {
    return this.mode === 'ok' ? { rate: 0.04, currency: 'USD' } : null;
  }
  async getDiskMonthly(): Promise<HourlyRate | null> {
    return this.mode === 'nothing' ? null : { rate: 9.6, currency: 'USD' };
  }
  async getPublicIpHourly(): Promise<HourlyRate | null> {
    return this.mode === 'nothing' ? null : { rate: 0.005, currency: 'USD' };
  }
}

describe('Pre-create cost estimate — POST /mt/cost/estimate (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;
  const fake = new FakeRates();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(RetailPricesService)
      .useValue(fake)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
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
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(creds).expect(200);
    return { agent, csrf: body.csrfToken as string };
  }
  const body = { region: 'eastus', size: 'Standard_D2as_v5', osDiskGb: 64, dataDiskGb: 0, publicIp: true };
  // A no-session POST carries no valid CSRF token (session-bound) AND no auth — blocked either way (401 auth | 403 CSRF).
  const reject401or403 = (res: request.Response) => {
    if (res.status !== 401 && res.status !== 403) throw new Error(`expected 401|403, got ${res.status}`);
  };

  it('rejected before the handler without a session (401|403) — no estimate leaks', async () => {
    await request(server()).post('/api/mt/cost/estimate').send(body).expect(reject401or403);
  });

  it('an org-admin gets a whole running + idle monthly estimate (running > idle > 0), never $0/free', async () => {
    if (!mongoOn) return;
    fake.mode = 'ok';
    const o = await login(USERS.owner);
    await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: 'Org CE' }).expect(201);
    const res = await o.agent.post('/api/mt/cost/estimate').set('x-csrf-token', o.csrf).send(body).expect(201);
    expect(res.body.status).toBe('ok');
    expect(res.body.currency).toBe('USD');
    expect(typeof res.body.runningMonthly).toBe('number');
    expect(typeof res.body.idleMonthly).toBe('number');
    expect(res.body.idleMonthly).toBeGreaterThan(0); // asleep is NEVER free — disk + IP bill 24/7
    expect(res.body.runningMonthly).toBeGreaterThan(res.body.idleMonthly); // running adds compute on top of the idle floor
  });

  it("degrades honestly to 'partial' when the compute rate is unknown — idle floor shown, running NULL (not $0)", async () => {
    if (!mongoOn) return;
    fake.mode = 'no-compute';
    const o = await login(USERS.owner);
    await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: 'Org CE2' }).expect(201);
    const res = await o.agent.post('/api/mt/cost/estimate').set('x-csrf-token', o.csrf).send(body).expect(201);
    expect(res.body.status).toBe('partial');
    expect(res.body.runningMonthly).toBeNull();
    expect(res.body.idleMonthly).toBeGreaterThan(0);
  });

  it("nulls both figures but stays 'partial' when NOTHING priced — a pre-create box is KNOWN to bill disk+IP, just unpriced (never 'free'/'unknown')", async () => {
    if (!mongoOn) return;
    fake.mode = 'nothing';
    const o = await login(USERS.owner);
    await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: 'Org CE3' }).expect(201);
    const res = await o.agent.post('/api/mt/cost/estimate').set('x-csrf-token', o.csrf).send(body).expect(201);
    // NOT 'unknown': we know the box HAS a disk + IP that bills 24/7 — we just couldn't price them this pass (honest, not free).
    expect(res.body.status).toBe('partial');
    expect(res.body.runningMonthly).toBeNull();
    expect(res.body.idleMonthly).toBeNull();
  });

  it('400 on a bad body — a MALFORMED size / bad disk is rejected, no pricing attempted', async () => {
    if (!mongoOn) return;
    const o = await login(USERS.owner);
    await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: 'Org CE4' }).expect(201);
    // M16 — the estimate accepts ANY well-formed size (the create route does the authoritative live-catalog check);
    // a MALFORMED size (bad shape / OData-injection) is still 400. A well-formed unknown size just prices to null.
    await o.agent.post('/api/mt/cost/estimate').set('x-csrf-token', o.csrf).send({ ...body, size: "bad size' or 1=1" }).expect(400);
    await o.agent.post('/api/mt/cost/estimate').set('x-csrf-token', o.csrf).send({ ...body, osDiskGb: 5 }).expect(400); // below OS_DISK_GB.min
    // a 1..31-GiB data disk is NOT a creatable managed disk — the estimate must reject it too (codex MAJOR: no
    // quoting a config create would refuse), not silently price it.
    await o.agent.post('/api/mt/cost/estimate').set('x-csrf-token', o.csrf).send({ ...body, dataDiskGb: 16 }).expect(400);
    // a hyphenated constrained-vCPU size (Standard_E4-2s_v3) is WELL-FORMED — the live catalog serves such names,
    // so the estimate must accept it (owner-hit 400, 2026-07-19); an unknown rate prices to null, never rejects.
    await o.agent.post('/api/mt/cost/estimate').set('x-csrf-token', o.csrf).send({ ...body, size: 'Standard_E4-2s_v3' }).expect(201);
  });

  it('a plain OPERATOR is forbidden — cost is money data (admin/finops/auditor only)', async () => {
    if (!mongoOn) return;
    const o = await login(USERS.owner);
    const orgId = (await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: 'Org CE-role' }).expect(201)).body.orgId as string;
    const opUser = await app.get(UserStore).findByUsername(USERS.op.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: 'm-op-' + orgId, userId: opUser!._id, orgId, role: 'operator', createdAt: new Date() } as never);
    const f = await login(USERS.op);
    await f.agent.post('/api/orgs/active').set('x-csrf-token', f.csrf).send({ orgId }).expect(200);
    await f.agent.post('/api/mt/cost/estimate').set('x-csrf-token', f.csrf).send(body).expect(403);
  });

  // the endpoint deliberately grants money-data visibility to finops + auditor (not only org-admin) — prove the ALLOW
  // side of that RBAC, not just the operator deny (codex NIT).
  it.each(['finops', 'auditor'] as const)('a %s can read the estimate (money-data role, not just org-admin)', async (roleName) => {
    if (!mongoOn) return;
    fake.mode = 'ok';
    const o = await login(USERS.owner);
    const orgId = (await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: `Org CE-${roleName}` }).expect(201)).body.orgId as string;
    const opUser = await app.get(UserStore).findByUsername(USERS.op.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: `m-${roleName}-` + orgId, userId: opUser!._id, orgId, role: roleName, createdAt: new Date() } as never);
    const f = await login(USERS.op);
    await f.agent.post('/api/orgs/active').set('x-csrf-token', f.csrf).send({ orgId }).expect(200);
    const res = await f.agent.post('/api/mt/cost/estimate').set('x-csrf-token', f.csrf).send(body).expect(201);
    expect(res.body.status).toBe('ok');
  });
});
