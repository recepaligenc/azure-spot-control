/**
 * X0b U3 — can an ERROR RESPONSE carry another company's identifiers?
 *
 * The owner's rule is "one company must never access any data belonging to another company". A 403/404 that is
 * correct about ACCESS can still leak through its BODY: an error message that echoes the other company's org id,
 * account name or subscription id tells the caller those things exist and what they are called. The existing
 * isolation suites assert the STATUS; nothing asserted the CONTENT.
 *
 * WHAT THIS SUITE IS — and is not (calibrated after codex U3-R1-1). It is a **cross-org response SMOKE TEST**, not
 * proof that the U3 fix works. On the paths it drives, the refusing code never HOLDS the other company's values:
 * account fetch/delete resolve only the caller's physical collection and 404 before loading anything of B's, the
 * org switch checks membership before loading the org, and `x-idlezero-org` is ignored by the api entirely. I tried to
 * mutation-test it by making a refusal echo an org id and the suite did NOT fail — because on these routes there is
 * nothing to echo. That is physical isolation working, and it also means these assertions are largely
 * un-triggerable here. The fix itself is proven by the unit test in `src/secrets/account-secret.store.spec.ts`,
 * which drives the mismatch directly.
 *
 * It still earns its place: it is the only thing asserting the CONTENT of a cross-org refusal, so a future route
 * that DOES hold both companies' data and echoes the wrong one fails here.
 *
 * Scope: the CLIENT RESPONSE. Server-side logs deliberately keep the full detail (diagnosability, §3.7) — they are
 * a shared vendor-visible stream, which is a B3 question about vendor access, not a company-to-company leak. Stated
 * so this file is not read as covering logs.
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

const USERS = {
  alice: { username: 'u3alice', password: 'Password123!aA' },
  bob: { username: 'u3bob', password: 'Password123!bB' },
};

/** Values that belong to org B ONLY. None may appear in any response org A receives. */
const B_SECRETS = {
  accountName: 'bobs-private-box-name',
  subscriptionId: '99999999-8888-7777-6666-555555555555',
  tenantId: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
  clientId: '77777777-6666-5555-4444-333333333333',
  orgName: 'Bob Private Org',
};

describe('U3 — a cross-org refusal must not echo the other company\'s identifiers (e2e)', () => {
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
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
      // hash EACH user's own password — sharing one hash silently 401s the other user (caught on first run)
      for (const u of Object.values(USERS)) {
        await seedUser(app, u.username, await AuthService.hash(u.password), 'operator');
      }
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
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }

  /** Every value that is org B's, in one place — so a new leak surface fails without editing each assertion. */
  function assertNoBLeak(res: request.Response, bId: string, bAcctId: string): void {
    // HEADERS too (codex U3-R1-6): a leak does not have to be in the body.
    const text =
      JSON.stringify(res.body ?? {}) +
      (typeof res.text === 'string' ? res.text : '') +
      JSON.stringify(res.headers ?? {});
    for (const [label, value] of [...Object.entries(B_SECRETS), ['orgId', bId], ['accountId', bAcctId]] as const) {
      expect({ label, leaked: text.includes(value) }).toEqual({ label, leaked: false });
    }
  }

  let bOrgId = '';
  let bAcctId = '';

  it('sets up org B with values that must never reach org A', async () => {
    if (!mongoOn) return;
    const b = await login(USERS.bob);
    const org = await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: B_SECRETS.orgName }).expect(201);
    bOrgId = (org.body as { orgId: string }).orgId; // org.controller.ts:49 returns { orgId, name }
    const created = await b.agent
      .post('/api/mt/accounts')
      .set('x-csrf-token', b.csrf)
      .send({
        name: B_SECRETS.accountName,
        subscriptionId: B_SECRETS.subscriptionId,
        azureTenantId: B_SECRETS.tenantId,
        clientId: B_SECRETS.clientId,
        clientSecret: 'a-secret-value',
        secretExpiresAt: '2030-01-31T00:00:00.000Z',
      })
      .expect(201);
    bAcctId = (created.body as { id: string }).id;
    expect(bOrgId).toBeTruthy();
    expect(bAcctId).toBeTruthy();
  });

  it('fetching org B\'s account BY ID from org A refuses without echoing anything of B\'s', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Alice Org' }).expect(201);

    const res = await a.agent.get(`/api/mt/accounts/${bAcctId}`);
    expect([403, 404]).toContain(res.status); // refused
    assertNoBLeak(res, bOrgId, bAcctId); // ...and silent about B
  });

  it('DELETING org B\'s account from org A refuses without echoing anything of B\'s', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    const res = await a.agent.delete(`/api/mt/accounts/${bAcctId}`).set('x-csrf-token', a.csrf);
    expect([403, 404]).toContain(res.status);
    assertNoBLeak(res, bOrgId, bAcctId);
  });

  it('switching the ACTIVE ORG to B\'s org id refuses without confirming B\'s org exists by name', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    const res = await a.agent.post('/api/orgs/active').set('x-csrf-token', a.csrf).send({ orgId: bOrgId });
    expect(res.status).toBeGreaterThanOrEqual(400); // 400/403/404 all acceptable — WHICH code is not the point here
    expect(res.status).toBeLessThan(500);
    // The org id is the caller's OWN input, so echoing it discloses nothing new — but every other value of B's must
    // stay absent. The earlier version checked only two of them (codex U3-R1-6).
    const text = JSON.stringify(res.body ?? '') + (res.text ?? '') + JSON.stringify(res.headers ?? {});
    for (const [label, value] of Object.entries(B_SECRETS)) {
      expect({ label, leaked: text.includes(value) }).toEqual({ label, leaked: false });
    }
    expect(text).not.toContain(bAcctId);
  });

  it('an X-Idlezero-Org header naming B is IGNORED by the api — the session\'s org decides, and B leaks nothing', async () => {
    if (!mongoOn) return;
    // `x-idlezero-org` is a GATEWAY concern (gateway/src/app.ts:231): the gateway resolves it, re-checks membership and
    // signs a context. The api NEVER reads it — verified by grep, no production reference. So a client talking to
    // the api directly cannot select another org by header: the request resolves under ALICE's session org.
    // The first draft of this test asserted a 4xx and got 200, which is the correct behaviour, not a bug.
    const a = await login(USERS.alice);
    const res = await a.agent.get('/api/mt/vms').set('x-idlezero-org', bOrgId);
    expect(res.status).toBe(200); // answered as Alice's own org
    assertNoBLeak(res, bOrgId, bAcctId); // ...and carries nothing of B's
  });

  it('an unknown account id is a client error with a clean envelope — no B values, no internal detail', async () => {
    if (!mongoOn) return;
    // Renamed (codex U3-R2-1): this route returns <500, so it never exercised the 500 collapse, and the old comment
    // still described OrgIsolationError as naming both org ids — no longer true. The filter's behaviour, including
    // the expose+status combination, is proven in `src/secrets/account-secret.store.spec.ts`.
    const a = await login(USERS.alice);
    const res = await a.agent.get('/api/mt/accounts/not-a-real-id');
    expect(res.status).toBeLessThan(500); // a bad id is a client error, not a crash
    assertNoBLeak(res, bOrgId, bAcctId);
  });

  it('EVERY refusal driven here carries a requestId — diagnosability is not the thing being sacrificed', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    // was asserted on ONE fetch despite the name (codex U3-R1-6) — now on each refusing route
    for (const res of [
      await a.agent.get(`/api/mt/accounts/${bAcctId}`),
      await a.agent.delete(`/api/mt/accounts/${bAcctId}`).set('x-csrf-token', a.csrf),
      await a.agent.post('/api/orgs/active').set('x-csrf-token', a.csrf).send({ orgId: bOrgId }),
    ]) {
      expect(res.body).toHaveProperty('requestId');
    }
    const res = await a.agent.get(`/api/mt/accounts/${bAcctId}`);
    // The operator can correlate to the full server-side detail; the CLIENT just cannot see B's values.
    expect(res.body).toHaveProperty('requestId');
  });
});
