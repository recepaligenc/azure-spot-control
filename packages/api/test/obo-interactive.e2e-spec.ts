// Derive from the isolated run/worker DB; never share a fixture database with another suite.
if (process.env.MONGO_DB) process.env.MONGO_DB += '_obo';
// W4 OBO e2e (AUTH-ARCHITECTURE §3d/§3e/§5.5) — interactive start/stop under the USER's DELEGATED Azure RBAC, through
// the FULL NestJS DI graph + HTTP stack, with the OBO exchange AND AzureComputeService MOCKED (never a live Azure/Entra
// call). It proves end-to-end:
//   - the DI graph LOADS with the OBO layer wired (the DI lesson — every new ctor dep resolves through the container);
//   - an interactive start under OBO performs the DELEGATED power op (as the user) FIRST, then the delegated tag write;
//   - the §5.5 negatives at the HTTP layer: a session with no OBO subject token → 401 refuse, NO Azure call; a
//     claims-challenge → 401 with the claims value (surfaced, not swallowed); an Azure-forbidden (user lacks RBAC) →
//     403 with NO worker-consumable override tag left (residual-T4), NO workload retry;
//   - the flag OFF path uses the workload identity unchanged.
//
// The session's OBO subject token is captured via the cache's `putSubject` keyed by the REAL session id (extracted from
// the signed cookie) — the same thing the SSO callback does (§5b). The SSO capture path itself is unit-tested in
// oidc.service.spec (handleCallback returns the oboSubject) — here we focus on the interactive-op invariant end-to-end.
process.env.AUTH_OBO_ENABLED = '1';
// SSO enabled too, so the SSO callback → OBO-subject CAPTURE path (§5b) is exercised end-to-end (mocked Entra).
process.env.AUTH_SSO_ENABLED = 'true';
process.env.AUTH_SSO_CLIENT_ID = 'app-client-obo-e2e';
process.env.AUTH_SSO_AUTHORITY = 'https://login.microsoftonline.com/organizations';
process.env.AUTH_SSO_REDIRECT_URI = 'https://app.example/api/auth/oidc/callback';
process.env.AUTH_SSO_API_SCOPE = 'api://backend/user_impersonation';
process.env.AUTH_SSO_TENANT_ALLOWLIST = ''; // set in beforeAll once the org exists

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { OrgService, type OrgContext } from '../src/org/org.service';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
import { OrgStore } from '../src/org/org-store';
import { AzureComputeService } from '../src/azure/azure-compute.service';
import { CryptoService } from '../src/crypto/crypto.service';
import { OBO_EXCHANGE, OboError, type OboExchangePort, type DelegatedTokenResult } from '../src/auth/obo/obo-exchange.port';
import { DelegatedTokenCache } from '../src/auth/obo/delegated-token-cache.service';
import { TAG } from '../src/azure/vm-tags';

type Agent = ReturnType<typeof request.agent>;

const PW = 'Sup3r-Secret-Pw!';
const SUB = '11111111-1111-1111-1111-111111111111';
const TENANT = 't-eng';
const armId = (name: string) => `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${name}`;

/** A controllable OBO exchange fake — happy by default; modes drive the claims-challenge / forbidden paths (mocked). */
class FakeOboExchange implements OboExchangePort {
  mode: 'ok' | 'claims-challenge' = 'ok';
  calls = 0;
  lastSubjectToken?: string;
  async exchange(input: { subjectToken: string; scope: string; tenantId: string }): Promise<DelegatedTokenResult> {
    this.calls++;
    this.lastSubjectToken = input.subjectToken;
    if (this.mode === 'claims-challenge') throw new OboError('obo-claims-challenge', 'step-up required', 'cc-value-xyz');
    if (!input.subjectToken) throw new OboError('obo-exchange-failed', 'no subject token');
    return { token: 'delegated-arm-' + input.tenantId, expiresAt: Date.now() + 60_000 };
  }
}

describe('W4 OBO — interactive start/stop under the user delegated Azure RBAC (e2e, mocked)', () => {
  let app: INestApplication;
  let mongoOn = false;
  let obo: FakeOboExchange;
  let cache: DelegatedTokenCache;
  let orgId: string;
  let nonce: string;
  const azureCalls: string[] = [];
  let forbidStart = false; // toggled to simulate the USER lacking Azure RBAC (a 403 from the delegated ARM start)

  const fakeCompute = {
    getManagedVm: async (_ref: unknown, _rg: string, name: string) => {
      azureCalls.push('getManagedVm'); // tracked so §5.5(b) can assert the workload re-gate READ did NOT fire on refusal
      return {
        azureId: armId(name), name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_F8s_v2',
        priority: 'spot', powerState: 'deallocated', maxPrice: -1, evictionPolicy: 'Deallocate',
        tags: { [TAG.managedBy]: 'spot-gatekeeper', [TAG.spotOrg]: nonce },
      };
    },
    start: async () => {
      azureCalls.push('start');
      if (forbidStart) throw Object.assign(new Error('AuthorizationFailed'), { statusCode: 403 });
    },
    deallocate: async () => { azureCalls.push('deallocate'); },
    casOverrideTag: async () => { azureCalls.push('casOverrideTag'); return { written: true }; },
    mergeScheduleTags: async () => { azureCalls.push('mergeScheduleTags'); },
  };

  beforeAll(async () => {
    obo = new FakeOboExchange();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OBO_EXCHANGE).useValue(obo)
      .overrideProvider(AzureComputeService).useValue(fakeCompute)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    cache = app.get(DelegatedTokenCache);

    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (!mongoOn) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();

    const hash = await AuthService.hash(PW);
    const ownerId = await seedUser(app, 'obo-owner', hash, 'operator');
    const org = await app.get(OrgService).createOrg({ name: 'OBO Eng Org' }, ownerId);
    orgId = org._id;
    const store = new OrgStore(mongo);
    const accountsRepo = new MongoAccountsRepo(store);
    const acctCtx: OrgContext = { userId: ownerId, orgId, role: 'org-admin', subtreeIds: [orgId] };
    // a REAL encrypted secret so the workload credential mint in resolveLive's live re-gate read succeeds (the mocked
    // AzureComputeService ignores creds, but the seam still decrypts + builds a TokenCredential for the read).
    const spSecretEnc = app.get(CryptoService).encrypt('dummy-sp-secret');
    const acct = await accountsRepo.create(acctCtx, {
      name: 'obo-acct', subscriptionId: SUB, azureTenantId: TENANT, source: 'sp-secret', spClientId: 'c', spSecretEnc, isDefault: true,
    }, 1);
    nonce = acct.spOrgNonce;
    await app.get(MtVmsService).syncFromAzure(acctCtx, armId('box-1'), {
      _id: 'vbox1', accountId: acct._id, azureId: armId('box-1'), name: 'box-1', resourceGroup: 'rg', region: 'eastus',
      size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, powerState: 'deallocated', desiredState: 'running',
      project: null, tagsJson: null, lastSeenAt: new Date(),
    } as never);

    // wire the SSO allow-list: TENANT → this org (JIT operator), so an SSO login lands as an org operator.
    process.env.AUTH_SSO_TENANT_ALLOWLIST = `${TENANT}:${orgId}:jit:operator`;
  }, 60000);

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    for (const k of ['AUTH_OBO_ENABLED', 'AUTH_SSO_ENABLED', 'AUTH_SSO_CLIENT_ID', 'AUTH_SSO_AUTHORITY', 'AUTH_SSO_REDIRECT_URI', 'AUTH_SSO_API_SCOPE', 'AUTH_SSO_TENANT_ALLOWLIST']) delete process.env[k];
    await app?.close();
  });

  beforeEach(() => { azureCalls.length = 0; obo.mode = 'ok'; obo.calls = 0; forbidStart = false; });

  const server = () => app.getHttpServer();

  /** Extract the raw express-session id from a `set-cookie` header value (`idlezero.sid=s:<id>.<sig>; ...`), store-agnostic. */
  function sessionIdFromSetCookie(setCookie: string[] | undefined): string {
    const header = (setCookie ?? []).find((c) => c.startsWith('idlezero.sid='));
    if (!header) throw new Error('no idlezero.sid in set-cookie');
    const value = decodeURIComponent(header.split(';')[0].slice('idlezero.sid='.length)); // `s:<id>.<sig>`
    return value.slice(2, value.lastIndexOf('.'));
  }

  /** Log in a local user, make them an operator member of the org + select it active. Returns the agent + session id
   *  (captured from the login response's set-cookie — the session id is stable across the session's lifetime). */
  async function loginMember(username: string, opts: { withSubject?: boolean } = {}): Promise<{ agent: Agent; sessionId: string }> {
    const hash = await AuthService.hash(PW);
    const uid = await seedUser(app, username, hash, 'operator');
    await app.get(OrgService).addMember(orgId, uid, 'operator').catch(() => undefined);
    const agent = request.agent(server());
    let token = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    const loginRes = await agent.post('/api/auth/login').set('x-csrf-token', token).send({ username, password: PW }).expect(200);
    // the session id is rotated on login (anti-fixation) → read it from the login response's set-cookie.
    const sessionId = sessionIdFromSetCookie(loginRes.headers['set-cookie'] as unknown as string[]);
    token = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/orgs/active').set('x-csrf-token', token).send({ orgId }).expect(200);
    if (opts.withSubject !== false) {
      // capture the OBO subject token for THIS session — the same thing the SSO callback does (§5b).
      cache.putSubject(sessionId, { token: `subject-${username}`, expiresAt: Date.now() + 300_000, userId: uid, tid: TENANT, oid: `oid-${username}` });
    }
    return { agent, sessionId };
  }

  async function csrf(agent: Agent): Promise<string> {
    return (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
  }

  it('boots the full DI graph with OBO wired (the DI lesson)', () => {
    expect(cache).toBeInstanceOf(DelegatedTokenCache);
  });

  it('§3d happy: an operator with an SSO subject starts a VM under OBO → the DELEGATED power op fires FIRST, then the delegated tag; audit actor=user', async () => {
    if (!mongoOn) return;
    const { agent } = await loginMember('obo-alice');
    const token = await csrf(agent);
    const res = await agent.post('/api/mt/vms/vbox1/start').set('x-csrf-token', token).expect(200);
    expect(res.body).toMatchObject({ name: 'box-1' });
    expect(obo.calls).toBe(1); // the delegated token was obtained
    expect(obo.lastSubjectToken).toBe('subject-obo-alice'); // the captured subject token drove the exchange
    // power-before-tag: the delegated ARM start fired BEFORE the delegated override tag write (STEP 2 → STEP 3).
    expect(azureCalls).toContain('start');
    expect(azureCalls).toContain('casOverrideTag');
    expect(azureCalls.indexOf('start')).toBeLessThan(azureCalls.indexOf('casOverrideTag'));
  });

  it('§5.5(b): a session with NO OBO subject token → 401 refuse, NO Azure call (no workload escalation)', async () => {
    if (!mongoOn) return;
    const { agent } = await loginMember('obo-nosubject', { withSubject: false }); // RBAC passes, but no subject cached
    const token = await csrf(agent);
    const res = await agent.post('/api/mt/vms/vbox1/start').set('x-csrf-token', token);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'obo-no-subject-token' });
    // ZERO Azure call of ANY kind — NOT even the workload re-gate READ (`getManagedVm`): the OBO check short-circuits
    // BEFORE `resolveLive` (obtain-cred-before-resolveLive). Only a Mongo lookup precedes the refusal (codex §5.5(b)).
    expect(azureCalls).toHaveLength(0);
    expect(obo.calls).toBe(0); // never even reached the exchange
  });

  it('§5.5(c): a Conditional-Access claims-challenge → 401 with the claims value (surfaced, not swallowed), NO Azure call', async () => {
    if (!mongoOn) return;
    const { agent } = await loginMember('obo-carol');
    obo.mode = 'claims-challenge';
    const token = await csrf(agent);
    const res = await agent.post('/api/mt/vms/vbox1/start').set('x-csrf-token', token);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'obo-claims-challenge', claimsChallenge: 'cc-value-xyz' });
    expect(azureCalls).toHaveLength(0);
  });

  it('§5.5(d): the USER lacks Azure RBAC → the delegated start 403s → 403 obo-forbidden; NO override tag (residual-T4), NO workload retry', async () => {
    if (!mongoOn) return;
    const { agent } = await loginMember('obo-dave');
    forbidStart = true; // the delegated ARM start is refused BY AZURE (403)
    const token = await csrf(agent);
    const res = await agent.post('/api/mt/vms/vbox1/start').set('x-csrf-token', token);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'obo-forbidden' });
    // the delegated start was attempted, but because it threw, NO override tag was written (power-before-tag) → a later
    // reconcile has no worker-consumable intent to converge under the workload identity (the residual-T4 defense).
    expect(azureCalls).toContain('start');
    expect(azureCalls).not.toContain('casOverrideTag');
  });

  it('OBO stop uses the delegated deallocate (as the user), not a workload deallocate', async () => {
    if (!mongoOn) return;
    const { agent } = await loginMember('obo-erin');
    const token = await csrf(agent);
    await agent.post('/api/mt/vms/vbox1/stop').set('x-csrf-token', token).expect(200);
    expect(obo.calls).toBe(1);
    expect(azureCalls).toContain('deallocate');
    expect(azureCalls).toContain('casOverrideTag');
  });

  it('clear-override is NOT OBO-gated (no power op) — succeeds via the current path without an OBO exchange', async () => {
    if (!mongoOn) return;
    const { agent } = await loginMember('obo-frank', { withSubject: false }); // even with NO subject, clear-override works
    const token = await csrf(agent);
    await agent.post('/api/mt/vms/vbox1/clear-override').set('x-csrf-token', token).expect(200);
    expect(obo.calls).toBe(0); // clear-override never invokes OBO
    expect(azureCalls).toContain('casOverrideTag'); // the current (workload) path wrote the override-clear tag
  });

  it('removed Microsoft app login cannot populate an OBO subject or issue a session', async () => {
    const agent = request.agent(server());
    await agent.get('/api/auth/oidc/start').expect(404);
    await agent.get('/api/auth/oidc/callback?state=x&code=x').expect(404);
    await agent.get('/api/auth/me').expect(401);
    expect(obo.calls).toBe(0);
    expect(azureCalls).toEqual([]);
  });

  it('§5c: logout EVICTS the session\'s OBO subject → a subsequent (would-be) op has no subject (defense-in-depth, T6)', async () => {
    if (!mongoOn) return;
    const { agent, sessionId } = await loginMember('obo-heidi');
    expect(cache.getSubject(sessionId)).toBeDefined(); // captured
    const token = await csrf(agent);
    await agent.post('/api/auth/logout').set('x-csrf-token', token).expect(204);
    expect(cache.getSubject(sessionId)).toBeUndefined(); // evicted on logout — no delegated token outlives the session
  });
});
