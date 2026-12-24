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
 * LIVE — the evt-4c prerequisite read, through the PRODUCT'S OWN path (2026-08-25).
 *
 * WHY A SEPARATE LIVE TEST AT ALL. `provider-registration.spec.ts` proves the mapper, `provider-adapter.spec.ts`
 * proves the categorisation against a stubbed fetch, and an adversarial e2e proves the route's authorization. None
 * of them proves the thing that actually breaks: that OUR credential minting, OUR token exchange and OUR request
 * produce a real answer from real Azure. This repo has the scar — `checkAccess` was broken from the day it was
 * written and nothing caught it, because every test either mocked the call or probed Azure by hand.
 *
 * So the account is REGISTERED the way a customer registers one, and the prerequisite is read through the route a
 * customer reads. A synthetic ref could not do this: the ref is deliberately secretless and the only decrypt path
 * is closed over the request's OrgContext, which is what makes cross-org credential confusion unrepresentable.
 *
 * COST: ZERO. A registration and a handful of reads (the file issues several GETs; caching normally collapses
 * them to ONE ARM call, which the first case counts). No VM, disk, public IP or network resource is created, so nothing
 * bills — CLAUDE.md R6 needs no per-run approval for this one. It also WRITES NOTHING to Azure: registering the
 * resource provider would be a write, and the product deliberately does not do it.
 *
 * DEFAULT OFF. Without `E2E_LIVE_AZURE=1` and the credential triple, every case SKIPS with a disclosed reason — a
 * green run that never reached Azure would look like proof while proving nothing.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'live-evt-admin', password: PW };

const LIVE = process.env.E2E_LIVE_AZURE === '1';
const TENANT = process.env.AZ_TEST_TENANT ?? '';
const SUB = process.env.AZ_TEST_SUB ?? '';
const CLIENT_ID = process.env.AZ_TEST_READER_ID ?? '';
const CLIENT_SECRET = process.env.AZ_TEST_READER_SECRET ?? '';
/**
 * The independent oracle, and it is REQUIRED in live mode (review, 2026-08-25).
 *
 * It used to be optional: absent, the cross-check logged a warning and returned, so an explicitly-enabled live run
 * could report every case green while never comparing against anything but itself. In live mode a missing oracle is
 * a misconfiguration, not a reason to pass.
 *
 * It carries PROVENANCE rather than a bare word, because an environment variable has none: the runner writes
 * `<subscriptionId>|<namespace>|<state>|<ISO timestamp>` straight from the Azure CLI, and the fields are checked
 * below. A stale or hand-copied value then fails instead of quietly agreeing.
 */
const ORACLE = process.env.AZ_EXPECTED_STATE ?? '';

const ready = LIVE && TENANT && SUB && CLIENT_ID && CLIENT_SECRET && ORACLE;
const maybe = ready ? describe : describe.skip;

if (!ready) {
  // eslint-disable-next-line no-console
  console.warn(
    'live-eventgrid-prereq: SKIPPED — needs E2E_LIVE_AZURE=1, AZ_TEST_TENANT, AZ_TEST_SUB, AZ_TEST_READER_ID, '
      + 'AZ_TEST_READER_SECRET and AZ_EXPECTED_STATE (sub|namespace|state|timestamp, produced by the runner from the Azure CLI).',
  );
}

maybe('live Azure — the Event Grid prerequisite, read through the product', () => {
  jest.setTimeout(300_000);
  let app: INestApplication;
  let agent: ReturnType<typeof request.agent>;
  let csrf: string;
  let accountId: string;
  let creationBody: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected());

    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
    agent = request.agent(app.getHttpServer());
    csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);

    const org = await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: `live-evt-${Date.now()}` });
    expect([201, 409]).toContain(org.status);

    // The credential enters exactly the way a customer's does. To be exact about what this shows and does not: the
    // test reads the secret from the environment and sends it in the request body, so it is NOT "never handled in
    // the clear" — what is asserted below is narrower and true, that it does not come back out through a read.
    const created = await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send({
      name: 'live-evt-reader',
      subscriptionId: SUB,
      azureTenantId: TENANT,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      // Derived, never hard-coded: a fixed date is a time bomb that starts failing for a reason unrelated to Azure
      // access the moment it passes (review, 2026-08-25).
      secretExpiresAt: new Date(Date.now() + 180 * 24 * 3600_000).toISOString(),
    });
    expect(created.status).toBe(201);
    accountId = created.body.id as string;
    creationBody = JSON.stringify(created.body); // the one response that ever held the secret — checked below
  });

  afterAll(async () => {
    if (app) {
      const mongo = app.get(MongoService);
      if (mongo.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase();
      await app.close();
    }
  });

  it('answers from REAL Azure — and the ARM call is COUNTED, not inferred from the outcome', async () => {
    /**
     * Why the counter (review, 2026-08-25): asserting only that the verdict is not `unknown` proves an OUTCOME, and
     * an accidental stub binding could produce the same outcome. This wraps `fetch` for the duration of the request
     * and asserts that a call to the exact ARM provider URL actually left the process.
     */
    const realFetch = globalThis.fetch;
    const armCalls: string[] = [];
    // `RequestInfo` is not in this project's lib set, so the wrapper is typed structurally instead of reaching for
    // a DOM global that only exists in some configurations.
    globalThis.fetch = ((input: unknown, init?: unknown) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL ? input.href : String((input as { url?: string })?.url ?? '');
      if (url.includes('management.azure.com') && url.includes('/providers/Microsoft.EventGrid')) armCalls.push(url);
      return realFetch(input as never, init as never);
    }) as typeof fetch;

    let res;
    try {
      res = await agent.get(`/api/mt/event-sources/prerequisites/${accountId}`).expect(200);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(armCalls).toHaveLength(1);
    expect(armCalls[0]).toContain(`/subscriptions/${SUB}/providers/Microsoft.EventGrid`);
    const body = res.body as { verdict: string; failure: string | null; reason: string | null; observedAt: string };

    // eslint-disable-next-line no-console
    console.log(`[live] Microsoft.EventGrid verdict=${body.verdict} failure=${body.failure ?? 'none'}`);

    // The load-bearing assertion: `unknown` is what this returns when it CANNOT reach or read Azure, so anything
    // else proves the whole chain — credential mint, token exchange, ARM read, mapping — actually ran.
    expect(body.verdict).not.toBe('unknown');
    expect(['registered', 'not-registered', 'in-progress']).toContain(body.verdict);
    expect(body.failure).toBeNull();
    expect(Date.parse(body.observedAt)).not.toBeNaN();
  });

  it('the verdict matches what the Azure CLI reported, and the oracle must prove WHERE it came from', async () => {
    // Asserting our own output against our own output would prove nothing — and neither does a bare word in an
    // environment variable, which has no provenance. The runner supplies subscription, namespace, state and a
    // timestamp; all four are checked, so a stale or hand-copied oracle fails instead of quietly agreeing.
    const [oSub, oNs, oState, oAt] = ORACLE.split('|').map((x) => x.trim());
    expect(oSub).toBe(SUB);
    expect(oNs).toBe('Microsoft.EventGrid');
    expect(Date.now() - Date.parse(oAt)).toBeLessThan(15 * 60_000); // minutes old, not a value from last week
    const res = await agent.get(`/api/mt/event-sources/prerequisites/${accountId}`).expect(200);
    const map: Record<string, string> = { registered: 'registered', notregistered: 'not-registered', registering: 'in-progress', unregistering: 'in-progress' };
    expect((res.body as { verdict: string }).verdict).toBe(map[oState.toLowerCase()]);
  });

  it('a registered provider asks nothing of the operator; anything else tells them exactly what to do', async () => {
    const body = (await agent.get(`/api/mt/event-sources/prerequisites/${accountId}`).expect(200)).body as
      { verdict: string; action: string | null };
    if (body.verdict === 'registered') expect(body.action).toBeNull();
    else expect(body.action).toEqual(expect.stringMatching(/\S/));
  });

  it('never returns the credential — and the responses are asserted OK, so this cannot pass on a 401', async () => {
    // Review, 2026-08-25: without the status assertions an error body would satisfy "does not contain the secret"
    // trivially. The creation response is included because that is the one response that HELD the secret.
    const prereqRes = await agent.get(`/api/mt/event-sources/prerequisites/${accountId}`).expect(200);
    const accountRes = await agent.get('/api/mt/accounts').expect(200);
    const encodings = [CLIENT_SECRET, encodeURIComponent(CLIENT_SECRET), Buffer.from(CLIENT_SECRET).toString('base64')];
    for (const body of [JSON.stringify(prereqRes.body), JSON.stringify(accountRes.body), creationBody]) {
      for (const form of encodings) expect(body).not.toContain(form);
    }
    // HONEST LIMIT, stated rather than implied: this covers these three response bodies in three encodings. It does
    // NOT cover headers, application logs, or an exception body — a leak there would pass here.
  });

  it('a foreign/unknown account id is refused the same way, with the real one present to compare against', async () => {
    await agent.get('/api/mt/event-sources/prerequisites/acc-not-mine').expect(400);
  });
});
