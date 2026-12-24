import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { UserStore } from '../src/users/user-store.service';
import { AuthService } from '../src/auth/auth.service';

// ROUTE-LEVEL cross-org IDOR matrix for the multi-tenant accounts API — through the REAL HTTP stack (session +
// guards + live Mongo). Proves org A's session can't see/touch org B's accounts. Needs Mongo + Postgres; skips
// the Mongo-dependent assertions if the store isn't enabled.
const PW = 'Sup3r-Secret-Pw!';
const USERS = { alice: { username: 'mt-alice', password: PW }, bob: { username: 'mt-bob', password: PW }, carol: { username: 'mt-carol', password: PW }, dave: { username: 'mt-dave', password: PW } };

// Each test creates its own throwaway org for isolation; the suite has grown past the default per-user org cap
// (MAX_ORGS_PER_USER=10), so raise it FOR THIS SUITE ONLY — the cap itself is exercised by the org-service tests.
process.env.MAX_ORGS_PER_USER = '50';

describe('Multi-tenant accounts — route-level cross-org IDOR (e2e)', () => {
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
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
    }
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
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }
  const acct = (name: string) => ({ name, subscriptionId: '11111111-2222-3333-4444-555555555555', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek-' + name, secretExpiresAt: '2030-01-01T00:00:00.000Z' }); // far ahead: within MT_SECRET_EXPIRING_SOON_DAYS (30) the health reads 'secret-expiring' (the 2027-01-01 date expired into that window on 2026-12-02)

  it('an authenticated user with NO org is refused at the tenant route (fail closed)', async () => {
    const { agent } = await login(USERS.alice);
    // before creating any org, the tenant route has no active org → 403
    await agent.get('/api/mt/accounts').expect(mongoOn ? 403 : 503);
  });

  it('org A cannot see, fetch, or delete org B\'s account (route-level isolation)', async () => {
    if (!mongoOn) return;
    // Alice creates org A + an account; Bob creates org B
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('alice-box')).expect(201);
    const aAcctId = created.body.id as string;
    expect(JSON.stringify(created.body)).not.toMatch(/sek-|spSecretEnc|spCertEnc/); // no SECRET material returned (clientId is a deliberate non-secret export — prefills the grant command)

    const b = await login(USERS.bob);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org B' }).expect(201);

    // Alice sees her account; Bob sees NONE of Alice's
    const ownRows = (await a.agent.get('/api/mt/accounts').expect(200)).body;
    expect(ownRows.map((x: { name: string }) => x.name)).toEqual(['alice-box']);
    expect(ownRows[0].azureTenantId).toBe(acct('alice-box').azureTenantId);
    expect(JSON.stringify(ownRows)).not.toMatch(/sek-|spSecretEnc|spCertEnc|spOrgNonce/);
    expect((await b.agent.get('/api/mt/accounts').expect(200)).body).toEqual([]);
    // Bob cannot fetch or delete Alice's account by id → 404 (it's in A's physical collection, not B's)
    await b.agent.get(`/api/mt/accounts/${aAcctId}`).expect(404);
    await b.agent.delete(`/api/mt/accounts/${aAcctId}`).set('x-csrf-token', b.csrf).expect(404);
    // Alice's account is untouched
    await a.agent.get(`/api/mt/accounts/${aAcctId}`).expect(200);
  });

  it('two orgs can create an account with the SAME name (per-org collection, no cross-org collision — codex)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A-coll' }).expect(201);
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('same-name')).expect(201);
    const b = await login(USERS.bob);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org B-coll' }).expect(201);
    // the SAME account name in a different org succeeds (the unique-name index is per-org collection)
    await b.agent.post('/api/mt/accounts').set('x-csrf-token', b.csrf).send(acct('same-name')).expect(201);
  });

  it('a name the org already uses → 409 on create AND on rename (API-F-001: never a 500 from the unique index)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A-dup' }).expect(201);
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('dup-name')).expect(201);
    const again = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('dup-name')).expect(409);
    expect(again.body.message).toBe('an account named dup-name already exists');
    const other = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('dup-other')).expect(201);
    const renamed = await a.agent.patch(`/api/mt/accounts/${other.body.id}`).set('x-csrf-token', a.csrf).send({ name: 'dup-name' }).expect(409);
    expect(renamed.body.message).toBe('an account named dup-name already exists');
    const names = (await a.agent.get('/api/mt/accounts').expect(200)).body.map((x: { name: string }) => x.name).sort();
    expect(names).toEqual(['dup-name', 'dup-other']);
  });

  it('authority is MEMBERSHIP-based: a user CANNOT switch into / act on an org they are not a member of (incl. another tree)', async () => {
    if (!mongoOn) return;
    // Alice creates org A (she's its admin); Bob is admin of his own org but NOT a member of A
    const a = await login(USERS.alice);
    const orgA = await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A-auth' }).expect(201);
    const b = await login(USERS.bob);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org B-auth' }).expect(201);
    // Bob tries to switch his active org to Alice's org → 403 (not a member); access is per active membership,
    // NOT inherited across the tree (the mt-accounts API is scoped to the EXACT active org).
    await b.agent.post('/api/orgs/active').set('x-csrf-token', b.csrf).send({ orgId: orgA.body.orgId }).expect(403);
  });

  it('cost-ack (PERMISSIONS-AT-CONNECT §4): 401 unauth · 400 non-unauthorized state (no side effect) · cross-org 404 · CSRF-gated', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.carol);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org ACK' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('ack-box')).expect(201);
    const id = created.body.id as string;
    // unauthenticated mutation → refused FAIL-CLOSED before anything runs (the global CSRF middleware answers
    // first with 403 'invalid csrf token'; the session guard would 401 right behind it) — nothing written.
    await request(server()).post(`/api/mt/accounts/${id}/cost-ack`).expect(403);
    // authenticated but CSRF-token-less mutation → same refusal (cookie-auth state change needs the token)
    await a.agent.post(`/api/mt/accounts/${id}/cost-ack`).expect(403);
    // fresh account has NO unauthorized cost state → 400, and the row stays un-acked (no side effect)
    await a.agent.post(`/api/mt/accounts/${id}/cost-ack`).set('x-csrf-token', a.csrf).expect(400);
    const row = await a.agent.get(`/api/mt/accounts/${id}`).expect(200);
    expect(row.body.costAcknowledgedAt ?? null).toBeNull();
    // cross-org: another user/org cannot ack it → 404, no side effect
    const d = await login(USERS.dave);
    await d.agent.post('/api/orgs').set('x-csrf-token', d.csrf).send({ name: 'Org D' }).expect(201);
    await d.agent.post(`/api/mt/accounts/${id}/cost-ack`).set('x-csrf-token', d.csrf).expect(404);
    // clear on an un-acked row is idempotent-safe (200) and still not cross-org accessible
    await a.agent.delete(`/api/mt/accounts/${id}/cost-ack`).set('x-csrf-token', a.csrf).expect(200);
  });

  it('declared-grant (D5R/D6R): org-admin records/clears; unknown role → 400 no side effect; unauth/CSRF refused; cross-org → 404', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.carol);
    let list = await a.agent.get('/api/mt/accounts').expect(200);
    if (!list.body[0]) {
      // never silently pass on an empty org (codex): create the account this test depends on
      await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('dg-box')).expect(201);
      list = await a.agent.get('/api/mt/accounts').expect(200);
    }
    const id = list.body[0].id as string;
    // set + clear round-trip, surfaced in the SAFE projection
    const set = await a.agent.post(`/api/mt/accounts/${id}/declared-grant/network-contributor`).set('x-csrf-token', a.csrf).expect(200);
    expect(set.body.declaredGrants.networkContributor).toBeTruthy();
    const clr = await a.agent.delete(`/api/mt/accounts/${id}/declared-grant/network-contributor`).set('x-csrf-token', a.csrf).expect(200);
    expect(clr.body.declaredGrants.networkContributor).toBeNull();
    // unknown role key → 400, nothing written
    await a.agent.post(`/api/mt/accounts/${id}/declared-grant/owner`).set('x-csrf-token', a.csrf).expect(400);
    // unauthenticated / CSRF-less mutation → fail-closed refusal
    await request(server()).post(`/api/mt/accounts/${id}/declared-grant/network-contributor`).expect(403);
    // cross-org → 404, no side effect
    const d = await login(USERS.dave);
    await d.agent.post(`/api/mt/accounts/${id}/declared-grant/network-contributor`).set('x-csrf-token', d.csrf).expect(404);
    const still = await a.agent.get(`/api/mt/accounts/${id}`).expect(200);
    expect(still.body.declaredGrants.networkContributor).toBeNull();
  });

  it('capabilities (CAPABILITY-MANAGEMENT §5.5): GET status; admin toggles intent; bad key → 400; unauth/CSRF refused; cross-org → 404', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.carol);
    let list = await a.agent.get('/api/mt/accounts').expect(200);
    if (!list.body[0]) {
      await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('cap-box')).expect(201);
      list = await a.agent.get('/api/mt/accounts').expect(200);
    }
    const id = list.body[0].id as string;
    // GET the unified status list (any org member)
    const status = await a.agent.get(`/api/mt/accounts/${id}/capabilities`).expect(200);
    expect(status.body.find((r: { key: string }) => r.key === 'observe')).toBeTruthy();
    expect(status.body.find((r: { key: string }) => r.key === 'create')).toBeTruthy();
    // unauth / CSRF-less mutation → fail-closed refusal, nothing written
    await request(server()).patch(`/api/mt/accounts/${id}/capabilities/cost-billed`).send({ intent: true }).expect(403);
    await a.agent.patch(`/api/mt/accounts/${id}/capabilities/cost-billed`).send({ intent: true }).expect(403);
    // a non-toggleable / unknown key → 400, no side effect
    await a.agent.patch(`/api/mt/accounts/${id}/capabilities/observe`).set('x-csrf-token', a.csrf).send({ intent: true }).expect(400);
    await a.agent.patch(`/api/mt/accounts/${id}/capabilities/nonsense`).set('x-csrf-token', a.csrf).send({ intent: true }).expect(400);
    // a valid toggle → 200 and reflected in the returned status
    const patched = await a.agent.patch(`/api/mt/accounts/${id}/capabilities/cost-billed`).set('x-csrf-token', a.csrf).send({ intent: false }).expect(200);
    expect(patched.body.find((r: { key: string; intent: boolean }) => r.key === 'cost-billed')!.intent).toBe(false);
    // cross-org: another org cannot GET or PATCH it → 404 (never leaks existence, no side effect)
    const d = await login(USERS.dave);
    await d.agent.post('/api/orgs').set('x-csrf-token', d.csrf).send({ name: 'Org D-cap' }).expect(201);
    await d.agent.get(`/api/mt/accounts/${id}/capabilities`).expect(404);
    await d.agent.patch(`/api/mt/accounts/${id}/capabilities/cost-billed`).set('x-csrf-token', d.csrf).send({ intent: true }).expect(404);
  });

  it('permissions ?accountId joins live evidence; cross-org accountId → 404; bad shape → 400', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.carol);
    const list = await a.agent.get('/api/mt/accounts').expect(200);
    const id = list.body[0]?.id as string | undefined;
    if (!id) return;
    const rows = await a.agent.get(`/api/mt/permissions?accountId=${id}`).expect(200);
    expect(Array.isArray(rows.body)).toBe(true);
    expect(rows.body.every((r: { evidence?: unknown }) => r.evidence != null)).toBe(true);
    const d = await login(USERS.dave);
    await d.agent.get(`/api/mt/permissions?accountId=${id}`).expect(404); // cross-org — never leaks existence
    await a.agent.get('/api/mt/permissions?accountId=').expect(400);
  });

  it('exactly-one-of secret/cert is enforced at the route (400, no account)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A3' }).expect(201);
    const { clientSecret: _omit, ...noSecret } = acct('x');
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(noSecret).expect(400);
  });

  it('a clientSecret with NO expiry (400, service guard) OR an IMPOSSIBLE expiry date (400, DTO strict ISO) is refused — false-healthy guard (§5.1)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Expiry' }).expect(201);
    // secret without an expiry → the service false-healthy guard 400s (a never-warning credential is unstorable)
    const { secretExpiresAt: _drop, ...noExpiry } = acct('e1');
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(noExpiry).expect(400);
    // secret with an impossible calendar date → @IsISO8601({ strict: true }) 400s (bare @IsISO8601 would normalize it)
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send({ ...acct('e2'), secretExpiresAt: '2027-02-31' }).expect(400);
  });

  // ── the Step-5 scope (wizard-v2 Round-3, GATE-B 2026-07-04): stored, projected, validated, resettable ─────────
  it('POST with scopeRg stores + projects it; PATCH scopeRg=null clears back to subscription-wide (role markers reset)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Scope' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf)
      .send({ ...acct('scoped'), scopeRg: 'rg-spot-dev' }).expect(201);
    expect(created.body.scopeRg).toBe('rg-spot-dev');
    expect(created.body.lastRoleOkAt).toBeNull(); // never probed — honest null, not a fabricated green
    const cleared = await a.agent.patch(`/api/mt/accounts/${created.body.id}`).set('x-csrf-token', a.csrf)
      .send({ scopeRg: null }).expect(200);
    expect(cleared.body.scopeRg).toBeNull();
  });

  it('an INVALID scopeRg (path injection / trailing dot) → 400, no account row (§5.1 trust boundary)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org ScopeBad' }).expect(201);
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf)
      .send({ ...acct('bad1'), scopeRg: 'rg/../../inject' }).expect(400);
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf)
      .send({ ...acct('bad2'), scopeRg: 'ends-in-dot.' }).expect(400);
    const rows = await a.agent.get('/api/mt/accounts').expect(200);
    expect(rows.body.map((r: { name: string }) => r.name)).not.toContain('bad1'); // no side effect on a 400 (§5.5)
  });

  // ── the accounts.health surface twin (§2.4) — every listed/fetched account carries a derived `health` ────────
  it('GET /mt/accounts projects a credential `health` surface (unchecked until probed)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Health' }).expect(201);
    await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('health-box')).expect(201);
    const list = (await a.agent.get('/api/mt/accounts').expect(200)).body;
    expect(list[0].health).toMatchObject({ status: 'unchecked' }); // never probed → unchecked (not a fake "ok")
    expect(list[0]).toHaveProperty('lastTokenOkAt', null);
    expect(list[0]).toHaveProperty('lastError', null);
    expect(JSON.stringify(list[0])).not.toMatch(/spSecretEnc|spCertEnc|sek-/); // health surface leaks no credential material
  });

  // ── the recheck mutation twin (§2.4 `POST :id/recheck`) — auth + CSRF + cross-org + role-gate ────────────────
  it('POST /mt/accounts/:id/recheck requires auth (unauthenticated → 401|403)', async () => {
    // no session ⇒ no valid CSRF token either; blocked before the handler (401 auth or 403 CSRF, both no-op)
    await request(server()).post('/api/mt/accounts/anything/recheck').send({}).expect((res) => {
      if (res.status !== 401 && res.status !== 403) throw new Error(`expected 401|403, got ${res.status}`);
    });
  });

  it('POST /mt/accounts/:id/recheck without a CSRF token → 403 (cookie-auth state change)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Rc-csrf' }).expect(201);
    // authenticated session but NO x-csrf-token header → blocked before the handler (CSRF middleware)
    await a.agent.post('/api/mt/accounts/anything/recheck').send({}).expect(403);
  });

  it('recheck a cross-org account id → 404 (never leaks existence, never probes)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Rc-A' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('rc-a')).expect(201);
    const aId = created.body.id as string;
    const b = await login(USERS.bob);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org Rc-B' }).expect(201);
    // Bob (a different org) cannot recheck Alice's account — it isn't in his collection → 404
    await b.agent.post(`/api/mt/accounts/${aId}/recheck`).set('x-csrf-token', b.csrf).expect(404);
  });

  it('recheck by an OPERATOR (same org, wrong role) → 403 (role gate, not cross-org 404)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    const org = await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Rc-role' }).expect(201);
    const orgId = org.body.orgId as string;
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('rc-role')).expect(201);
    const acctId = created.body.id as string;
    // add bob to THIS org as an operator (a member, but NOT an org-admin)
    const bobUser = await app.get(UserStore).findByUsername(USERS.bob.username);
    await app.get(MongoService).registryCollection('memberships').insertOne(
      { _id: `m-bob-${orgId}`, userId: bobUser!._id, orgId, role: 'operator', createdAt: new Date() } as never,
    );
    const b = await login(USERS.bob);
    await b.agent.post('/api/orgs/active').set('x-csrf-token', b.csrf).send({ orgId }).expect(200);
    // valid CSRF + authenticated wrong role → 403 (CSRF passes; the org-admin ROLE gate blocks the recheck mutation)
    await b.agent.post(`/api/mt/accounts/${acctId}/recheck`).set('x-csrf-token', b.csrf).expect(403);
  });

  it('recheck (org-admin) → 200, does a REAL live probe and PERSISTS the honest result (token-error offline)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Rc-happy' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('rc-happy')).expect(201);
    const acctId = created.body.id as string;
    expect(created.body.health.status).toBe('unchecked'); // never probed yet
    // Recheck wires the real AzureSeamFactory and does a LIVE ARM token fetch (legacy parity — a mere credential
    // CONSTRUCTION is not proof of auth). In THIS env there is no `az login` and the SP secret is fake, so the live
    // getToken FAILS → the honest result is `token-error` with a SANITIZED reason (never a fake "ok", never raw SDK
    // text). This proves the probe is a real auth check wired end-to-end + persisted. A genuinely green probe is
    // owner-verify on a real subscription (un-testable here, CLAUDE.md).
    const out = await a.agent.post(`/api/mt/accounts/${acctId}/recheck`).set('x-csrf-token', a.csrf).expect(200);
    expect(out.body.health.status).toBe('token-error');
    expect(out.body.lastError).toBeTruthy();
    expect(JSON.stringify(out.body)).not.toMatch(/spSecretEnc|clientSecret|BEGIN [A-Z]/); // no secret/cert material leaks
    // the persisted transition is visible on the next list read (the DB write happened — not just an in-memory echo)
    const relisted = (await a.agent.get('/api/mt/accounts').expect(200)).body.find((x: { id: string }) => x.id === acctId);
    expect(relisted.health.status).toBe('token-error');
    expect(relisted.lastError).toBeTruthy();
  });

  // ── the in-place edit/rotation twin (PATCH /mt/accounts/:id) — auth + CSRF + role + cross-org + validation ──
  it('PATCH /mt/accounts/:id requires auth (unauthenticated → 401|403, no side effect)', async () => {
    await request(server()).patch('/api/mt/accounts/anything').send({ name: 'x' }).expect((res) => {
      if (res.status !== 401 && res.status !== 403) throw new Error(`expected 401|403, got ${res.status}`);
    });
  });

  it('PATCH without a CSRF token → 403 (cookie-auth state change)', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Up-csrf' }).expect(201);
    await a.agent.patch('/api/mt/accounts/anything').send({ name: 'x' }).expect(403);
  });

  it('PATCH a cross-org account id → 404, and the row is untouched', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Up-A' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('up-a')).expect(201);
    const aId = created.body.id as string;
    const b = await login(USERS.bob);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org Up-B' }).expect(201);
    await b.agent.patch(`/api/mt/accounts/${aId}`).set('x-csrf-token', b.csrf).send({ name: 'hijacked' }).expect(404);
    const after = (await a.agent.get(`/api/mt/accounts/${aId}`).expect(200)).body;
    expect(after.name).toBe('up-a'); // unchanged
  });

  it('PATCH by an OPERATOR (same org, wrong role) → 403 (role gate), no side effect', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    const org = await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Up-role' }).expect(201);
    const orgId = org.body.orgId as string;
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('up-role')).expect(201);
    const acctId = created.body.id as string;
    const bobUser = await app.get(UserStore).findByUsername(USERS.bob.username);
    await app.get(MongoService).registryCollection('memberships').insertOne(
      { _id: `m-bob-up-${orgId}`, userId: bobUser!._id, orgId, role: 'operator', createdAt: new Date() } as never,
    );
    const b = await login(USERS.bob);
    await b.agent.post('/api/orgs/active').set('x-csrf-token', b.csrf).send({ orgId }).expect(200);
    await b.agent.patch(`/api/mt/accounts/${acctId}`).set('x-csrf-token', b.csrf).send({ name: 'nope' }).expect(403);
    expect((await a.agent.get(`/api/mt/accounts/${acctId}`).expect(200)).body.name).toBe('up-role');
  });

  it('PATCH validation: empty body · both credential fields · secret w/o expiry · past expiry → 400, row unchanged', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Up-val' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('up-val')).expect(201);
    const id = created.body.id as string;
    const patch = (body: object) => a.agent.patch(`/api/mt/accounts/${id}`).set('x-csrf-token', a.csrf).send(body);
    await patch({}).expect(400);
    await patch({ clientSecret: 's', clientCertificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----', secretExpiresAt: '2030-01-01' }).expect(400);
    await patch({ clientSecret: 's' }).expect(400); // false-healthy guard: a rotated secret must carry its expiry
    await patch({ clientSecret: 's', secretExpiresAt: '2020-01-01T00:00:00.000Z' }).expect(400); // already dead
    await patch({ subscriptionId: 'not-a-guid' }).expect(400); // DTO grammar
    const after = (await a.agent.get(`/api/mt/accounts/${id}`).expect(200)).body;
    expect(after.name).toBe('up-val'); // no partial write from any failed attempt
  });

  it('PATCH rename → 200 (markers kept); rotation → markers RESET to unchecked and no secret material leaks', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.alice);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org Up-happy' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(acct('up-happy')).expect(201);
    const id = created.body.id as string;
    // seed a probe result so the reset is observable (offline env → token-error, which is fine: it's a real marker)
    await a.agent.post(`/api/mt/accounts/${id}/recheck`).set('x-csrf-token', a.csrf).expect(200);
    // 1) rename only — the probe markers survive
    const renamed = await a.agent.patch(`/api/mt/accounts/${id}`).set('x-csrf-token', a.csrf).send({ name: 'renamed-box' }).expect(200);
    expect(renamed.body.name).toBe('renamed-box');
    expect(renamed.body.health.status).toBe('token-error'); // kept — a rename says nothing about auth
    // 2) rotate the secret — honest reset to unchecked + the new expiry drives health
    const rotated = await a.agent.patch(`/api/mt/accounts/${id}`).set('x-csrf-token', a.csrf)
      .send({ clientSecret: 'sek-rotated', secretExpiresAt: '2030-01-01T00:00:00.000Z' }).expect(200);
    expect(rotated.body.health.status).toBe('unchecked');
    expect(rotated.body.lastError).toBeNull();
    expect(JSON.stringify(rotated.body)).not.toMatch(/sek-rotated|spSecretEnc|spCertEnc/); // no credential material
    // persisted (not an in-memory echo): the next read shows the reset too
    const relisted = (await a.agent.get(`/api/mt/accounts/${id}`).expect(200)).body;
    expect(relisted.health.status).toBe('unchecked');
    expect(relisted.name).toBe('renamed-box');
  });
});
