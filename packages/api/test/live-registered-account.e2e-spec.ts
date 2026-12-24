/**
 * LIVE — the WHOLE chain, through the product's own HTTP routes: register a real account, then let the product
 * verify it against real Azure and derive its capabilities.
 *
 * WHY THIS IS THE TEST THAT MATTERED. Two earlier live suites proved the ARM endpoint behaves as expected by
 * calling it directly. That is a different claim from "our code calls it correctly", and the gap between those two
 * is exactly where the original defect lived undetected: `checkAccess` had been broken since it was written
 * (missing `Subject` → 400 on every call → silently read as `inconclusive`), and nothing caught it because every
 * test either mocked the call or probed Azure by hand.
 *
 * A synthetic `AccountRefV1` cannot close that gap — the ref is deliberately SECRETLESS and the only decrypt path
 * is a resolver closed over the request's `OrgContext` (`providers/account-ref.ts`), which is what makes cross-org
 * credential confusion unrepresentable. So the account must be REGISTERED the way a customer registers one, and
 * the verification must be driven through the routes a customer drives.
 *
 * COST: ZERO. Registration, a sign-in probe and an authorization read — no VM, disk, public IP or network resource
 * is created, so nothing bills (CLAUDE.md R6 needs no per-run approval here). The tests that DO cost money are not
 * in this file.
 *
 * DEFAULT OFF: without `E2E_LIVE_AZURE=1` plus the credential triple, every case SKIPS with a disclosed reason —
 * a green run that never reached Azure would look like proof while proving nothing.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'live-az-admin', password: PW };

const LIVE = process.env.E2E_LIVE_AZURE === '1';
const TENANT = process.env.AZ_TEST_TENANT ?? '';
const SUB = process.env.AZ_TEST_SUB ?? '';
const RG = process.env.AZ_TEST_RG ?? 'spotctl-test-rg';
const FULL_ID = process.env.AZ_TEST_FULL_ID ?? '';
const FULL_SECRET = process.env.AZ_TEST_FULL_SECRET ?? '';
const PARTIAL_ID = process.env.AZ_TEST_PARTIAL_ID ?? '';
const PARTIAL_SECRET = process.env.AZ_TEST_PARTIAL_SECRET ?? '';

const ready = LIVE && TENANT && SUB && FULL_ID && FULL_SECRET && PARTIAL_ID && PARTIAL_SECRET;
const maybe = ready ? describe : describe.skip;

if (!ready) {
  // eslint-disable-next-line no-console
  console.warn('live-registered-account: SKIPPED — needs E2E_LIVE_AZURE=1, AZ_TEST_{TENANT,SUB,RG} and the full+partial id/secret pairs.');
}

maybe('live Azure — a REGISTERED account, verified through the product', () => {
  jest.setTimeout(300_000);
  let app: INestApplication;
  let agent: ReturnType<typeof request.agent>;
  let csrf: string;
  let mongoOn = false;
  let orgReady = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    mongoOn = app.get(MongoService).isConnected();
    assertMongoIfRequired(mongoOn);
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');

    agent = request.agent(app.getHttpServer());
    csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** Register one of the real service principals through the SAME route a customer uses. */
  const connect = async (name: string, clientId: string, clientSecret: string): Promise<string> => {
    /**
     * ONE org for the whole suite, created once. An earlier version created a new org per account and never
     * switched the active one, so every account landed in the FIRST org anyway — the extra orgs were noise that
     * accumulated toward the membership cap on each run while changing nothing. Creating one and staying in it is
     * both honest about what is being tested and repeatable.
     */
    if (!orgReady) {
      const created = await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: `live-${Date.now()}` });
      expect([201, 409]).toContain(created.status); // 409 = already a member from a previous run, which is fine
      orgReady = true;
    }
    const res = await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send({
      name,
      subscriptionId: SUB,
      azureTenantId: TENANT,
      clientId,
      clientSecret,
      secretExpiresAt: '2030-01-01T00:00:00.000Z',
      scopeRg: RG,
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  it('a real SP registers and its sign-in probe SUCCEEDS against Azure', async () => {
    // The credential goes in through the normal path and is encrypted AT REST. To be exact about what this test
    // does and does not show: the test itself reads the secret from the environment and sends it in the request
    // body, so "nothing handles it in the clear" — an earlier wording here — was false. What is asserted below is
    // narrower and true: it must not come BACK out through a read.
    const id = await connect('full', FULL_ID, FULL_SECRET);
    const res = await agent.post(`/api/mt/accounts/${id}/recheck`).set('x-csrf-token', csrf);
    expect(res.status).toBe(200);
    /**
     * The route returns the SafeMtAccount projection, NOT `{ok}` — an earlier version of this assertion invented a
     * shape the product never had, so it could only ever fail. The real evidence of a successful probe is a
     * populated `lastTokenOkAt` with no `lastError`: a live ARM token acquisition actually happened.
     */
    expect(res.body.lastTokenOkAt).toBeTruthy();
    expect(res.body.lastError ?? null).toBeNull();
  });

  it('the product DERIVES capabilities for that account from live evidence', async () => {
    const id = await connect('full2', FULL_ID, FULL_SECRET);
    await agent.post(`/api/mt/accounts/${id}/recheck`).set('x-csrf-token', csrf);
    const res = await agent.get(`/api/mt/accounts/${id}/capabilities`);
    expect(res.status).toBe(200);
    const rows = res.body as Array<{ key: string; grantState: string; effective: boolean }>;
    // `observe` is the floor: this identity really can list VMs in that RG, so it must not read as missing.
    const observe = rows.find((r) => r.key === 'observe');
    expect(observe).toBeDefined();
    expect(['granted', 'declared']).toContain(observe?.grantState);
  });

  it('a PARTIALLY-granted account is refused the networking half — proven by CONTRAST, not by a default', async () => {
    /**
     * WHY THE OBVIOUS ASSERTION IS WORTHLESS HERE (codex). Registering with `scopeRg` already derives
     * `create: partial` on its own, and a recheck that failed completely would leave it there too — so
     * `expect(create).not.toBe('granted')` passes whether or not the live probe ran, ever. It proves the default,
     * not the permission.
     *
     * So this asserts a CONTRAST that only a working probe can produce: the recheck must SUCCEED (proving Azure was
     * actually reached), and the FULL account must reach a usable state for the same capability while the PARTIAL
     * one does not. If the probe silently stopped working, both would sit at the registration default and the
     * contrast would vanish.
     */
    const partialId = await connect('partial', PARTIAL_ID, PARTIAL_SECRET);
    const partialRecheck = await agent.post(`/api/mt/accounts/${partialId}/recheck`).set('x-csrf-token', csrf);
    expect(partialRecheck.status).toBe(200);
    expect(partialRecheck.body.lastTokenOkAt).toBeTruthy(); // Azure WAS reached — not a silent no-op

    const fullId = await connect('fullcontrast', FULL_ID, FULL_SECRET);
    await agent.post(`/api/mt/accounts/${fullId}/recheck`).set('x-csrf-token', csrf);

    const stateOf = async (id: string, key: string) => {
      const rows = (await agent.get(`/api/mt/accounts/${id}/capabilities`)).body as Array<{ key: string; grantState: string; effective: boolean }>;
      return rows.find((r) => r.key === key);
    };
    const partialCreate = await stateOf(partialId, 'create');
    const fullCreate = await stateOf(fullId, 'create');
    expect(partialCreate).toBeDefined();
    expect(fullCreate).toBeDefined();
    // The load-bearing claim: the two identities differ ONLY in Network Contributor, so their `create` states must differ.
    expect(partialCreate?.grantState).not.toBe(fullCreate?.grantState);
  });

  it('the capability rows NEVER carry the secret — a registered credential must not leak through a read', async () => {
    // §5.3: the response is a projection, so a regression that widened it would surface here rather than in prod.
    const id = await connect('leakcheck', FULL_ID, FULL_SECRET);
    const body = JSON.stringify((await agent.get(`/api/mt/accounts/${id}/capabilities`)).body);
    expect(body).not.toContain(FULL_SECRET);
    expect(body).not.toContain('clientSecret');
  });
});
