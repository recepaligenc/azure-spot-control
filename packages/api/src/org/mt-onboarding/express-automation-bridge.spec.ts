import { HttpException } from '@nestjs/common';
import { AzureInteractiveConnectService } from './azure-interactive-connect.service';
import { EntraOidcProvider } from '../../auth/oidc/entra-oidc.provider';
import { FakeEntra } from '../../auth/oidc/test-entra';
import { ExpressConnectService, expressPreviewV3, type ExpressActor } from './express-connect.service';
import { retainedBeyondCurrent } from './express-role-definition';
import type { ExpressAttemptDoc } from './express-attempt.repo';
import { ExpressTokenReader } from './express-token-reader';
import { ExpressGrantGatedError } from './express-grant-gate';
import { bindExpressAccount, type ExpressAccountBinding } from './express-account-binding';
import type { OrgContext } from '../org.service';
import type { AccountDoc, MongoAccountsRepo } from '../repos/accounts.repo';
import { updatedInstallationGuard } from '../new-names/test-fakes';

const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SUB = '11111111-2222-3333-4444-555555555555';
const CLIENT = '99999999-8888-7777-6666-555555555555';
const OID = '22222222-3333-4444-5555-666666666666';
const SCOPE = `/subscriptions/${SUB}/resourceGroups/dev`;
const ctx = { orgId: 'workspace', userId: 'user' } as OrgContext;
const actor: ExpressActor = { userId: 'user', session: 'api:browser', kind: 'app' };
const interactiveActor = { userId: actor.userId, session: actor.session, orgId: ctx.orgId };
const originalEnv = { ...process.env }, originalFetch = global.fetch;
let interactive: AzureInteractiveConnectService, entra: FakeEntra;
let sequence = 0;

beforeEach(() => {
  Object.assign(process.env, {
    EXPRESS_CLIENT_ID: CLIENT, EXPRESS_CLIENT_SECRET: 'fixture-express-secret',
    EXPRESS_CODE_REDIRECT_URI: 'https://app.test/api/mt/express/oauth/code-callback',
    EXPRESS_CONSENT_REDIRECT_URI: 'https://app.test/api/mt/express/oauth/consent-callback',
    EXPRESS_HANDOFF_CODE_REDIRECT_URI: 'https://app.test/api/mt/express/handoff/code-callback',
    AZURE_INTERACTIVE_ENABLED: 'true', AUTH_SSO_CLIENT_ID: CLIENT, AUTH_SSO_CLIENT_SECRET: 'fixture-interactive-secret',
    AZURE_INTERACTIVE_REDIRECT_URI: 'https://app.test/api/mt/azure-interactive/callback',
  });
  delete process.env.EXPRESS_APP_CLIENT_ID;
  delete process.env.AZURE_INTERACTIVE_DISCOVERY_TENANT_ID;
  entra = new FakeEntra({ clientId: CLIENT });
  interactive = new AzureInteractiveConnectService(entra as unknown as EntraOidcProvider, undefined,
    { startInteractive: jest.fn(), recordInteractiveInventory: jest.fn() } as never);
  global.fetch = jest.fn(async input => new Response(JSON.stringify({ value: String(input).includes('/subscriptions?')
    ? [{ subscriptionId: SUB }] : String(input).includes('/resourcegroups?') ? [{ name: 'dev' }] : [{ tenantId: TENANT }] })));
});
afterEach(() => {
  interactive.onModuleDestroy(); global.fetch = originalFetch; process.env = { ...originalEnv }; jest.restoreAllMocks();
});

async function connect(configured = true) {
  const url = new URL((await interactive.start(interactiveActor, undefined, TENANT)).authorizeUrl), code = `interactive-${++sequence}`;
  entra.primeCode(code, { idToken: entra.mintIdToken({ tid: TENANT, oid: OID, nonce: url.searchParams.get('nonce')! }),
    accessToken: 'interactive-access-token', expiresIn: 3600 });
  await interactive.callback(url.searchParams.get('state')!, code, interactiveActor);
  const id = interactive.list(interactiveActor)[0].id;
  if (configured) await interactive.configure(interactiveActor, { connection: id, name: 'My development', subscriptionId: SUB, resourceGroup: 'dev' });
  return { id, url };
}

/**
 * A deployment whose Microsoft-connection application differs from the Express application cannot hand access
 * over (a refresh token is bound to its client), so the setup signs in as before. Changed AFTER `connect()` so the
 * connection itself was made with a matching application.
 */
const separateApplications = () => { process.env.AUTH_SSO_CLIENT_ID = '00000000-1111-2222-3333-444444444444'; };

function harness() {
  const docs = new Map<string, ExpressAttemptDoc>();
  const attempts = {
    create: jest.fn(async (context: OrgContext, target: { pendingAccount?: { name: string }; accountId?: string; accountBinding?: ExpressAccountBinding }) => {
      const doc = { _id: `attempt-${++sequence}`, orgId: context.orgId, schemaVersion: 2, generation: 1,
        expiresAt: new Date(Date.now() + 3600_000), state: 'not-started', pendingAccount: target.pendingAccount,
        accountId: target.accountId ?? null, consentedTenantId: null, consent: null, signin: null, operation: null,
        ...(target.accountBinding ? { accountBinding: target.accountBinding } : {}),
        pendingExchange: null, failureReason: null, handoffId: null, evidence: null, scope: null,
        codeRequest: null, azureToken: null, discovery: null, startedAt: new Date(), updatedAt: new Date(),
      } as ExpressAttemptDoc;
      docs.set(doc._id, doc); return { ...doc };
    }),
    get: jest.fn(async (context: OrgContext, id: string) => {
      const doc = docs.get(id); return doc?.orgId === context.orgId ? { ...doc } : null;
    }),
    patchLive: jest.fn(async (context: OrgContext, id: string, state: string, patch: Partial<ExpressAttemptDoc>) => {
      const doc = docs.get(id);
      if (!doc || doc.orgId !== context.orgId || doc.state !== state) return null;
      Object.assign(doc, patch); return { ...doc };
    }),
    consumeCodeRequest: jest.fn(async (context: OrgContext, id: string, state: string) => {
      const doc = docs.get(id);
      if (!doc || doc.orgId !== context.orgId || doc.codeRequest?.state !== state || doc.codeRequest.consumedAt) return null;
      doc.codeRequest.consumedAt = new Date(); return { ...doc };
    }),
    storeAzureToken: jest.fn(async (context: OrgContext, id: string, token: ExpressAttemptDoc['azureToken']) => {
      const doc = docs.get(id);
      if (!doc || doc.orgId !== context.orgId) return false;
      doc.azureToken = token; return true;
    }),
  };
  const arm = { grantReadiness: jest.fn<'ready' | 'permission-grants-disabled' | 'configuration-required', []>(() => 'ready'),
    discover: jest.fn(), grant: jest.fn() };
  const tokens = { redeem: jest.fn(), redeemIdentity: jest.fn(), refresh: jest.fn() };
  const crypto = { ready: true, encrypt: jest.fn((value: string) => Buffer.from(value).toString('base64')),
    decrypt: jest.fn((value: string) => Buffer.from(value, 'base64').toString()) };
  const operations = { claim: jest.fn(), releaseUnstarted: jest.fn(), checkpoint: jest.fn(), providerCheckpoint: jest.fn(), complete: jest.fn(), fail: jest.fn() };
  const leases = { claim: jest.fn(async (_c: unknown, key: string, _a: string, owner: string) => ({ key, owner, epoch: 1 })),
    assertHeld: jest.fn(async () => undefined), releaseQuietly: jest.fn(async () => undefined) };
  const broker = { principalIdFor: jest.fn(async () => OID) };
  const audit = { append: jest.fn(async () => ({})) };
  const tenants = { toTenantId: jest.fn(async (tenant: string) => tenant) };
  const oauth = { issue: jest.fn() };
  const reader = new ExpressTokenReader({ get: async () => entra.jwks } as never);
  const accounts = { findExpressCreateConflict: jest.fn<ReturnType<MongoAccountsRepo['findExpressCreateConflict']>, Parameters<MongoAccountsRepo['findExpressCreateConflict']>>(async () => null),
    get: jest.fn(async () => ({ _id: 'existing', spOrgNonce: 'naaaaaaaaaaaaaaaaaaaaaaaa', orgId: ctx.orgId, source: 'express-app', connectRoute: 'express',
      azureTenantId: TENANT, subscriptionId: SUB, scopeRg: 'dev', credentialGeneration: 1,
      expressCredential: { v: 1, clientId: CLIENT, principalId: OID, credentialRef: 'vault:fixture' } } as AccountDoc)),
    expressProviderReadiness: jest.fn(async () => ({})) };
  const service = new ExpressConnectService(attempts as never, {} as never, accounts as never, oauth as never, {} as never,
    tenants as never, arm, tokens as never, crypto as never, operations as never, reader, broker as never,
    audit as never, undefined, interactive, leases as never, updatedInstallationGuard());
  return { service, attempts, docs, arm, tokens, crypto, operations, broker, tenants, oauth, accounts, leases, audit };
}

describe('owned interactive connection starts a separate durable authorization', () => {
  it.each(['name', 'scope'] as const)('refuses an existing %s before creating a bridged attempt or OAuth request', async kind => {
    const source = await connect(), h = harness();
    h.accounts.findExpressCreateConflict.mockResolvedValue({ kind, accountId: 'existing' });
    const error = await h.service.start(ctx, { interactiveConnection: source.id }, actor).catch((e: HttpException) => e);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'express-account-conflict', reason: kind, accountId: 'existing' });
    expect(h.accounts.findExpressCreateConflict).toHaveBeenCalledWith(ctx, { name: 'My development',
      scope: { clientId: CLIENT, tenantId: TENANT, subscriptionId: SUB, resourceGroup: 'dev' } });
    expect(h.attempts.create).not.toHaveBeenCalled(); expect(h.oauth.issue).not.toHaveBeenCalled();
  });
  it('checks a named new account before its directory is known, but allows explicit existing-account reconnect', async () => {
    const h = harness(); h.accounts.findExpressCreateConflict.mockResolvedValue({ kind: 'name', accountId: 'existing' });
    await expect(h.service.start(ctx, { pendingAccount: { name: 'Taken' } }, actor)).rejects.toThrow('name already exists');
    expect(h.accounts.findExpressCreateConflict).toHaveBeenCalledWith(ctx, { name: 'Taken' });
    h.accounts.findExpressCreateConflict.mockClear();
    expect(await h.service.start(ctx, { accountId: 'existing' }, actor)).toMatchObject({ accountId: 'existing' });
    expect(h.accounts.findExpressCreateConflict).not.toHaveBeenCalled();
  });
  it('TOKEN=REUSE: hands the connection\'s Azure access to the setup — no second Microsoft sign-in (owner, 2026-10-04)', async () => {
    const source = await connect(), h = harness();
    const result = await h.service.start(ctx, { interactiveConnection: source.id }, actor) as { consentUrl?: string; authorizationUrl?: string; attemptId: string };
    const doc = h.docs.get(result.attemptId)!;
    expect(result.authorizationUrl).toBeUndefined();
    expect(new URL(result.consentUrl!).pathname).toBe(`/${TENANT}/v2.0/adminconsent`);
    expect(doc).toMatchObject({ state: 'awaiting-admin-consent', pendingExchange: 'admin-consent', consentedTenantId: TENANT, codeRequest: null,
      suggestedScope: SCOPE, pendingAccount: { name: 'My development' } });
    // Custody is the setup's ordinary custody: encrypted at rest, never in the response.
    expect(h.crypto.decrypt(doc.azureToken!.accessEnc)).toBe('interactive-access-token');
    expect(doc.azureToken!.refreshEnc).toBeNull(); // this fake Microsoft issues no refresh token; none is invented
    expect(h.tokens.redeem).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/interactive-access-token|interactive-refresh-token|verifier/);
    expect(h.oauth.issue).toHaveBeenCalledWith(expect.objectContaining({ kind: 'consent', attemptId: result.attemptId }));
    expect(interactive.list(interactiveActor)[0]).toMatchObject({ id: source.id, name: 'My development' });
  });

  it('falls back to a fresh sign-in for the same setup when it cannot take custody of the access', async () => {
    const source = await connect(), h = harness();
    h.attempts.storeAzureToken.mockResolvedValueOnce(false);
    const result = await h.service.start(ctx, { interactiveConnection: source.id }, actor);
    expect(new URL(result.authorizationUrl!).pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(h.docs.get(result.attemptId)!.codeRequest).toMatchObject({ expectedTenantId: TENANT, expectedOid: OID, purpose: 'arm' });
    expect(h.attempts.create).toHaveBeenCalledTimes(1);
  });

  it('refuses the hand-over for another application, directory or person', async () => {
    const source = await connect();
    const expected = { clientId: CLIENT, tenantId: TENANT, oid: OID };
    for (const wrong of [{ clientId: '00000000-1111-2222-3333-444444444444' }, { tenantId: SUB }, { oid: 'another-account' }]) {
      await expect(interactive.handOverAzureAccess(interactiveActor, source.id, { ...expected, ...wrong })).resolves.toBeNull();
    }
    await expect(interactive.handOverAzureAccess({ ...interactiveActor, session: 'api:other' }, source.id, expected)).rejects.toThrow('Reconnect');
    await expect(interactive.handOverAzureAccess(interactiveActor, source.id, expected)).resolves.toMatchObject({ accessToken: 'interactive-access-token' });
  });

  it('uses trusted name, tenant and suggested scope with new OAuth state/nonce/PKCE when access cannot be handed over', async () => {
    const source = await connect(), h = harness(); separateApplications();
    const result = await h.service.start(ctx, { interactiveConnection: source.id }, actor);
    const url = new URL(result.authorizationUrl!), doc = h.docs.get(result.attemptId)!;
    expect(h.attempts.create).toHaveBeenCalledWith(ctx, { nameGeneration: expect.objectContaining({ generation: 2 }), pendingAccount: { name: 'My development' } });
    expect(result).toMatchObject({ suggestedScope: SCOPE, pendingAccount: { name: 'My development' }, scope: null, preview: null });
    expect(doc.codeRequest).toMatchObject({ expectedTenantId: TENANT, expectedOid: OID, purpose: 'arm' });
    expect(url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(url.searchParams.has('prompt')).toBe(false);
    for (const field of ['state', 'nonce', 'code_challenge']) expect(url.searchParams.get(field)).not.toBe(source.url.searchParams.get(field));
    expect(doc.azureToken).toBeNull(); expect(h.tokens.redeem).not.toHaveBeenCalled();
    expect(h.attempts.storeAzureToken).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/interactive-access-token|expectedOid|22222222-3333-4444-5555-666666666666|verifier/);
    expect(interactive.list(interactiveActor)[0]).toMatchObject({ id: source.id, name: 'My development' });
  });

  it.each(['user', 'session', 'organization'] as const)('refuses a source owned by a different %s before creating an attempt', async mismatch => {
    const source = await connect(), h = harness();
    const otherActor = { ...actor, ...(mismatch === 'user' ? { userId: 'other' } : mismatch === 'session' ? { session: 'api:other' } : {}) };
    const otherCtx = mismatch === 'organization' ? { ...ctx, orgId: 'other' } : ctx;
    await expect(h.service.start(otherCtx, { interactiveConnection: source.id }, otherActor)).rejects.toThrow('Reconnect');
    expect(h.attempts.create).not.toHaveBeenCalled(); expect(h.oauth.issue).not.toHaveBeenCalled();
  });

  it.each(['unconfigured', 'expired', 'disconnected', 'disabled'] as const)('refuses an %s source without publishing an Express attempt', async condition => {
    const source = await connect(condition !== 'unconfigured'), h = harness();
    if (condition === 'expired') jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600_001);
    if (condition === 'disconnected') interactive.disconnect(interactiveActor, source.id);
    if (condition === 'disabled') process.env.AZURE_INTERACTIVE_ENABLED = 'false';
    await expect(h.service.start(ctx, { interactiveConnection: source.id }, actor)).rejects.toThrow();
    expect(h.attempts.create).not.toHaveBeenCalled(); expect(h.oauth.issue).not.toHaveBeenCalled();
  });

  it('returns detached routing context; changing the copy cannot widen the saved scope', async () => {
    const source = await connect(), proof = await interactive.automationContext(interactiveActor, source.id);
    expect(proof).toEqual({ tenantId: TENANT, oid: OID, name: 'My development', scope: { subscriptionId: SUB, resourceGroup: 'dev' } });
    proof.scope.resourceGroup = 'different';
    expect((await interactive.automationContext(interactiveActor, source.id)).scope.resourceGroup).toBe('dev');
    expect(JSON.stringify(proof)).not.toMatch(/interactive-access-token|interactive-refresh-token|refreshToken|accessToken/);
  });

  it('rejects caller overrides mixed with a trusted source instead of starting a different target', async () => {
    const source = await connect(), h = harness();
    for (const override of [{ tenantId: TENANT }, { accountId: 'other' }, { pendingAccount: { name: 'other' } }]) {
      await expect(h.service.start(ctx, { interactiveConnection: source.id, ...override }, actor)).rejects.toThrow('Select one');
    }
    expect(h.attempts.create).not.toHaveBeenCalled();
  });

  it.each(['correct', 'wrong-account', 'wrong-tenant', 'wrong-nonce'] as const)('checks signed %s identity before token custody', async scenario => {
    const source = await connect(), h = harness(); separateApplications();
    const started = await h.service.start(ctx, { interactiveConnection: source.id }, actor);
    const url = new URL(started.authorizationUrl!);
    h.tokens.redeem.mockResolvedValue({ idToken: entra.mintIdToken({
      tid: scenario === 'wrong-tenant' ? SUB : TENANT, oid: scenario === 'wrong-account' ? 'another-account' : OID,
      nonce: scenario === 'wrong-nonce' ? 'another-request' : url.searchParams.get('nonce')!,
    }), accessToken: 'new-express-access', refreshToken: 'new-express-refresh', expiresAt: new Date(Date.now() + 3600_000), scope: 'arm' });
    const params = { code: 'fresh-express-code', state: url.searchParams.get('state')! };
    if (scenario === 'correct') {
      await expect(h.service.redeemAuthorizationCode(ctx, started.attemptId, params, actor)).resolves.toHaveProperty('consentUrl');
      expect(h.attempts.storeAzureToken).toHaveBeenCalledTimes(1);
    } else {
      await expect(h.service.redeemAuthorizationCode(ctx, started.attemptId, params, actor)).rejects.toThrow();
      expect(h.attempts.storeAzureToken).not.toHaveBeenCalled(); expect(h.docs.get(started.attemptId)!.azureToken).toBeNull();
    }
    await expect(h.service.redeemAuthorizationCode(ctx, started.attemptId, params, actor)).rejects.toThrow(/state-mismatch|state-consumed/);
    expect(h.tokens.redeem).toHaveBeenCalledTimes(1);
  });

  it('issues a fresh administrator request without inheriting the originating user identity pin', async () => {
    const source = await connect(), h = harness(); separateApplications();
    const started = await h.service.start(ctx, { interactiveConnection: source.id }, actor);
    const old = h.docs.get(started.attemptId)!.codeRequest!;
    const guest = { kind: 'guest' as const, userId: 'express-guest', session: 'other-browser' };
    await h.service.issueCode(ctx, h.docs.get(started.attemptId)!, guest, TENANT, 'arm', { expectedOid: OID });
    const next = h.docs.get(started.attemptId)!.codeRequest!;
    expect(next.expectedOid).toBeUndefined(); expect(next.expectedTenantId).toBe(TENANT);
    expect(next.nonce).not.toBe(old.nonce); expect(next.state).not.toBe(old.state); expect(next.verifier).not.toBe(old.verifier);
  });
});

describe('Express readiness refuses before changing durable or Azure state', () => {
  it.each(['configuration-required', 'credential-storage-unavailable', 'permission-grants-disabled'] as const)('reports %s without creating an attempt or code request', async reason => {
    const h = harness();
    if (reason === 'configuration-required') delete process.env.EXPRESS_CLIENT_SECRET;
    else if (reason === 'credential-storage-unavailable') h.crypto.ready = false;
    else h.arm.grantReadiness.mockReturnValue('permission-grants-disabled');
    expect(h.service.availability()).toEqual({ ready: false, reason });
    const error = await h.service.start(ctx, { pendingAccount: { name: 'new' } }, actor).catch((e: HttpException) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getResponse()).toMatchObject({ code: `express-${reason}` });
    expect(h.attempts.create).not.toHaveBeenCalled(); expect(h.crypto.encrypt).not.toHaveBeenCalled();
    expect(h.oauth.issue).not.toHaveBeenCalled(); expect(h.arm.grant).not.toHaveBeenCalled();
  });

  async function readyGrant() {
    const h = harness(), doc = await h.attempts.create(ctx, { pendingAccount: { name: 'grant' } });
    const preview = expressPreviewV3({ tenantId: TENANT, clientId: CLIENT, subscriptionId: SUB, scope: SCOPE });
    Object.assign(h.docs.get(doc._id)!, { state: 'granting', scope: SCOPE, consentedTenantId: TENANT,
      selectedSubscriptionId: SUB, preview });
    h.operations.claim.mockImplementation(async () => ({ ...h.docs.get(doc._id),
      operation: { owner: 'claim-owner', status: 'running', journal: [], leaseUntil: new Date(Date.now() + 120_000) } }));
    return { ...h, id: doc._id, digest: preview.digest };
  }

  it.each(['name', 'scope'] as const)('refuses a newly completed conflicting %s before claim, credentials or Azure writes', async kind => {
    const h = await readyGrant(); h.accounts.findExpressCreateConflict.mockResolvedValue({ kind, accountId: 'completed-rival' });
    const error = await h.service.grant(ctx, h.id, h.digest).catch((e: HttpException) => e);
    expect((error as HttpException).getStatus()).toBe(409);
    expect(h.accounts.findExpressCreateConflict).toHaveBeenCalledWith(ctx, { name: 'grant',
      scope: { clientId: CLIENT, tenantId: TENANT, subscriptionId: SUB, resourceGroup: 'dev' } });
    expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.broker.principalIdFor).not.toHaveBeenCalled();
    expect(h.arm.grant).not.toHaveBeenCalled(); expect(h.operations.fail).not.toHaveBeenCalled();
    expect(h.docs.get(h.id)).toMatchObject({ state: 'granting', operation: null, preview: { digest: h.digest } });
  });

  describe('build review R20A-B1 — a checkpoint whose fence resolves after its budget starts no write', () => {
    it('the fence stalls past the budget: the step stops waiting, and when the fence finally resolves no journal write begins', async () => {
      const { ProviderStepDeadline } = await import('./express-provider-registration');
      const h = await readyGrant();
      let releaseFence!: () => void;
      const stalled = new Promise<undefined>((r) => { releaseFence = () => r(undefined); });
      let checkpointOutcome: unknown = null;
      h.arm.grant.mockImplementation(async (_o: string, _a: string, _s: string, _p: unknown, step: { checkpoint: (e: unknown, b: boolean, ms?: number) => Promise<void> }) => {
        h.leases.assertHeld.mockImplementationOnce(() => stalled); // the fenced read hangs
        checkpointOutcome = await step.checkpoint({ kind: 'provider-registration', namespace: 'Microsoft.Compute', subscriptionId: SUB,
          observedState: 'NotRegistered', observedAt: '', observedBy: 'administrator', dispatch: 'none', outcome: 'not-registered', at: '' }, true, 20)
          .then(() => 'written', (e: unknown) => e);
        return { v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() };
      });
      await h.service.grant(ctx, h.id, h.digest);
      expect(checkpointOutcome).toBeInstanceOf(ProviderStepDeadline);
      releaseFence(); // the fence resolves only now, long after the 20 ms budget
      await new Promise((r) => setTimeout(r, 30));
      expect(h.operations.providerCheckpoint).not.toHaveBeenCalled();
    });
  });

  describe('build review R21A-D2 — a journal write that was sent and failed is "may have landed", a refusal is not', () => {
    const entry = { kind: 'provider-registration', namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'NotRegistered',
      observedAt: '', observedBy: 'administrator', dispatch: 'none', outcome: 'not-registered', at: '' };
    const run = async (failure: Error) => {
      const h = await readyGrant();
      h.operations.providerCheckpoint.mockRejectedValue(failure);
      let outcome: unknown = null;
      h.arm.grant.mockImplementation(async (_o: string, _a: string, _s: string, _p: unknown, step: { checkpoint: (e: unknown, b: boolean, ms?: number) => Promise<void> }) => {
        outcome = await step.checkpoint(entry, true, 5_000).then(() => 'written', (e: unknown) => e);
        return { v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() };
      });
      await h.service.grant(ctx, h.id, h.digest);
      return outcome;
    };
    it('a network failure after the write was sent becomes ProviderCheckpointUncertain', async () => {
      const { ProviderCheckpointUncertain } = await import('./express-provider-registration');
      expect(await run(Object.assign(new Error('socket closed'), { name: 'MongoNetworkError' }))).toBeInstanceOf(ProviderCheckpointUncertain);
    });
    it('the write\'s own refusal (nothing landed) stays a refusal', async () => {
      const { ProviderCheckpointRefused } = await import('./express-provider-registration');
      expect(await run(new ProviderCheckpointRefused())).toBeInstanceOf(ProviderCheckpointRefused);
    });
  });

  describe('build review R6A1-B1 — a grant consults every recorded provider deadline, not only the account\'s', () => {
    it('the step\'s prior folds the account readings, the carried readings and this attempt\'s own earlier journal', async () => {
      const h = await readyGrant();
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const journalEntry = { kind: 'provider-registration' as const, namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered' as const,
        observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator' as const, dispatch: 'sent' as const, outcome: 'throttled' as const,
        at: '2026-10-08T10:00:00Z', retryNotBefore: later };
      const carried = [{ namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'NotRegistered' as const,
        outcome: 'throttled' as const, dispatch: 'sent' as const, observedAt: '', observedBy: 'administrator' as const, retryNotBefore: later }];
      h.operations.claim.mockImplementation(async () => ({ ...h.docs.get(h.id), priorProviders: carried,
        operation: { owner: 'claim-owner', status: 'running', journal: [], providerJournal: [journalEntry], leaseUntil: new Date(Date.now() + 120_000) } }));
      h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() });
      await h.service.grant(ctx, h.id, h.digest);
      const stepArg = h.arm.grant.mock.calls[0][4] as { prior: Record<string, { retryNotBefore?: string }> };
      expect(stepArg.prior['Microsoft.Compute']?.retryNotBefore).toBe(later);
      expect(stepArg.prior['Microsoft.Network']?.retryNotBefore).toBe(later);
    });
  });

  describe('GRANT-1 — manifest v2 at grant time', () => {
    it('a pre-GRANT-1 (v2) preview cannot be granted: the digest is recomputed from the CURRENT manifest (AC8)', async () => {
      const h = await readyGrant();
      const old = { v: 2 as const, tenantId: TENANT, clientId: CLIENT, scope: SCOPE, machineActions: [], costActions: [], costScope: `/subscriptions/${SUB}` };
      const oldDigest = 'e'.repeat(64);
      Object.assign(h.docs.get(h.id)!, { preview: { ...old, digest: oldDigest } });
      await expect(h.service.grant(ctx, h.id, oldDigest)).rejects.toThrow(/permission manifest changed/);
      expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.arm.grant).not.toHaveBeenCalled();
    });

    it('SCOPE=RG: a whole-subscription scope is refused at grant time before any claim', async () => {
      const h = await readyGrant();
      Object.assign(h.docs.get(h.id)!, { scope: `/subscriptions/${SUB}` });
      await expect(h.service.grant(ctx, h.id, h.digest)).rejects.toThrow(/inside one resource group only/);
      expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.arm.grant).not.toHaveBeenCalled();
    });

    it('a target lease held by another setup releases the claim and writes nothing (409)', async () => {
      const h = await readyGrant(); h.leases.claim.mockResolvedValueOnce(null as never);
      const error = await h.service.grant(ctx, h.id, h.digest).catch((e: HttpException) => e);
      expect((error as HttpException).getStatus()).toBe(409);
      expect(h.operations.releaseUnstarted).toHaveBeenCalled(); expect(h.arm.grant).not.toHaveBeenCalled();
      expect(h.broker.principalIdFor).not.toHaveBeenCalled();
    });

    it('passes the provider step, fences every checkpoint with the target lease, and records the manifest digest', async () => {
      const h = await readyGrant();
      h.arm.grant.mockImplementation(async (_o: string, _a: string, _s: string, progress: (e: unknown, b: boolean) => Promise<void>, step: { namespaces: string[]; checkpoint: (e: unknown, b: boolean) => Promise<void> }) => {
        await progress({ principalId: OID }, true);
        expect(step.namespaces).toEqual(['Microsoft.Compute', 'Microsoft.Network']);
        await step.checkpoint({ namespace: 'Microsoft.Compute' }, true);
        return { v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() };
      });
      h.operations.complete.mockImplementation(async () => ({ ...h.docs.get(h.id), state: 'granted' }));
      await h.service.grant(ctx, h.id, h.digest);
      expect(h.leases.assertHeld).toHaveBeenCalledTimes(2);
      expect(h.operations.providerCheckpoint).toHaveBeenCalledTimes(1);
      const [, , , evidence, , lease] = h.operations.complete.mock.calls[0];
      expect(evidence).toMatchObject({ manifest: { version: 2, digest: h.digest } });
      expect(lease).toMatchObject({ epoch: 1 });
    });

    it('a target lease that ran out before a write is recorded as "timed-out", not as Azure being unavailable', async () => {
      const { ExpressTargetLeaseExpired } = await import('./express-target-lease.repo');
      const h = await readyGrant();
      h.leases.assertHeld.mockRejectedValueOnce(new ExpressTargetLeaseExpired());
      h.arm.grant.mockImplementation(async (_o: string, _a: string, _s: string, progress: (e: unknown, b: boolean) => Promise<void>) => {
        await progress({ principalId: OID }, true); return { v: 1 };
      });
      await h.service.grant(ctx, h.id, h.digest);
      expect(h.operations.fail).toHaveBeenCalledWith(ctx, h.id, 'claim-owner', true, 'timed-out');
    });

    it('AC7b: provider steps are served in their OWN array; operation.journal never carries one (rollback safety)', async () => {
      const h = await readyGrant();
      const role = { key: 'k', scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', principalId: OID, stage: 'verified', ownership: 'created', at: new Date().toISOString() };
      const provider = { kind: 'provider-registration', subscriptionId: SUB, namespace: 'Microsoft.Compute', observedState: 'NotRegistered',
        observedAt: new Date().toISOString(), observedBy: 'administrator', dispatch: 'sent', outcome: 'registering', at: new Date().toISOString() };
      Object.assign(h.docs.get(h.id)!, { operation: { owner: 'o', status: 'partial', leaseUntil: new Date(), cancellationRequested: false,
        journal: [role], providerJournal: [provider] } });
      const view = await h.service.get(ctx, h.id);
      expect(view.operation!.journal).toEqual([role]);
      expect(view.operation!.journal.every((e: { at?: unknown; stage?: unknown }) => typeof e.at === 'string' && typeof e.stage === 'string')).toBe(true);
      expect(view.operation!.providerJournal).toEqual([provider]);
    });

    it('a completed grant leaves an audit row: roles, scopes, manifest, provider outcomes and the actor — no secret', async () => {
      const h = await readyGrant();
      h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'role-v2', assignmentId: 'asg-v2', verifiedAt: new Date().toISOString(),
        cost: { roleDefinitionId: 'role-v3', assignmentId: 'asg-v3', scope: `/subscriptions/${SUB}` },
        providers: [{ namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'Registering', outcome: 'registering', dispatch: 'sent', observedAt: '', observedBy: 'administrator' }] });
      h.operations.complete.mockImplementation(async () => ({ ...h.docs.get(h.id), state: 'granted', accountId: 'acct-1' }));
      h.audit.append.mockClear();
      await h.service.grant(ctx, h.id, h.digest);
      const row = h.audit.append.mock.calls.map((c: unknown[]) => c[1] as { action: string; detail: string }).find((r) => r.action === 'cloud.connection.permissions-granted')!;
      expect(JSON.parse(row.detail)).toMatchObject({ manifestVersion: 2, previewDigest: h.digest, machineScope: SCOPE, machineRole: 'role-v2',
        subscriptionRole: 'role-v3', providers: [{ namespace: 'Microsoft.Compute', outcome: 'registering', dispatch: 'sent' }] });
      expect(row.detail).not.toMatch(/token|secret|Bearer/i);
    });

    it('an audit write failing AFTER completion never reports the grant as incomplete', async () => {
      const h = await readyGrant();
      h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() });
      h.operations.complete.mockImplementation(async () => ({ ...h.docs.get(h.id), state: 'granted' }));
      h.audit.append.mockImplementation(async () => { throw new Error('audit store down'); });
      expect((await h.service.grant(ctx, h.id, h.digest)).state).toBe('granted');
      expect(h.operations.fail).not.toHaveBeenCalled();
    });

    it('an incomplete grant is audited with its reason', async () => {
      const { ExpressTargetSuperseded } = await import('./express-target-lease.repo');
      const h = await readyGrant();
      h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() });
      h.operations.complete.mockRejectedValue(new ExpressTargetSuperseded());
      h.audit.append.mockClear();
      await h.service.grant(ctx, h.id, h.digest);
      const row = h.audit.append.mock.calls.map((c: unknown[]) => c[1] as { action: string; detail: string }).find((r) => r.action === 'cloud.connection.permissions-incomplete')!;
      expect(JSON.parse(row.detail)).toMatchObject({ reason: 'superseded', machineScope: SCOPE });
    });

    it('a superseded completion is recorded as "superseded" and the lease is released quietly', async () => {
      const { ExpressTargetSuperseded } = await import('./express-target-lease.repo');
      const h = await readyGrant();
      h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() });
      h.operations.complete.mockRejectedValue(new ExpressTargetSuperseded());
      await h.service.grant(ctx, h.id, h.digest);
      expect(h.operations.fail).toHaveBeenCalledWith(ctx, h.id, 'claim-owner', true, 'superseded');
      expect(h.leases.releaseQuietly).toHaveBeenCalled();
    });

    it('a name taken by another account before the completion insert is recorded as "name-taken" (API-F-002)', async () => {
      const { ExpressAccountNameTaken } = await import('./express-grant-operation.repo');
      const h = await readyGrant();
      h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() });
      h.operations.complete.mockRejectedValue(new ExpressAccountNameTaken());
      await h.service.grant(ctx, h.id, h.digest);
      expect(h.operations.fail).toHaveBeenCalledWith(ctx, h.id, 'claim-owner', true, 'name-taken');
      expect(h.leases.releaseQuietly).toHaveBeenCalled();
    });

    it('a TAKEOVER (no saved connection) is recorded as "taken-over", never as "superseded"', async () => {
      const { ExpressTargetTakenOver } = await import('./express-target-lease.repo');
      const h = await readyGrant();
      h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() });
      h.operations.complete.mockRejectedValue(new ExpressTargetTakenOver());
      await h.service.grant(ctx, h.id, h.digest);
      expect(h.operations.fail).toHaveBeenCalledWith(ctx, h.id, 'claim-owner', true, 'taken-over');
      expect(h.leases.releaseQuietly).toHaveBeenCalled();
    });
  });

  it('an existing-account grant bypasses new-account conflict checks', async () => {
    const h = await readyGrant();
    // the bound account is express v1, so its preview discloses what the older roles still grant (GRANT-1)
    const preview = expressPreviewV3({ tenantId: TENANT, clientId: CLIENT, subscriptionId: SUB, scope: SCOPE, retained: retainedBeyondCurrent() });
    Object.assign(h.docs.get(h.id)!, { accountId: 'existing', pendingAccount: null, preview,
      accountBinding: bindExpressAccount(await h.accounts.get()) });
    h.digest = preview.digest;
    h.arm.grant.mockResolvedValue({ v: 1, scope: SCOPE, roleDefinitionId: 'r', assignmentId: 'a', verifiedAt: new Date().toISOString() });
    h.operations.complete.mockResolvedValue({ ...h.docs.get(h.id), state: 'granted' });
    expect((await h.service.grant(ctx, h.id, h.digest)).state).toBe('granted');
    expect(h.accounts.findExpressCreateConflict).not.toHaveBeenCalled(); expect(h.operations.claim).toHaveBeenCalledTimes(1);
  });

  it('a disabled gate refuses before claiming an operation or touching credentials', async () => {
    const h = await readyGrant(); h.arm.grantReadiness.mockReturnValue('permission-grants-disabled');
    await expect(h.service.grant(ctx, h.id, h.digest)).rejects.toThrow('disabled');
    expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.broker.principalIdFor).not.toHaveBeenCalled();
    expect(h.arm.grant).not.toHaveBeenCalled(); expect(h.operations.fail).not.toHaveBeenCalled();
    expect(h.docs.get(h.id)!.operation).toBeNull();
  });

  it('a gate closing after claim releases an unwritten attempt and returns actionable configuration refusal', async () => {
    const h = await readyGrant(); h.arm.grant.mockRejectedValue(new ExpressGrantGatedError('fixture gate race'));
    h.operations.releaseUnstarted.mockResolvedValue(true);
    const error = await h.service.grant(ctx, h.id, h.digest).catch((e: HttpException) => e);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'express-permission-grants-disabled' });
    expect(h.operations.releaseUnstarted).toHaveBeenCalledWith(ctx, h.id, 'claim-owner');
    expect(h.operations.fail).not.toHaveBeenCalled(); expect(h.operations.complete).not.toHaveBeenCalled();
  });

  it('preserves recovery when the durable store refuses to release an operation', async () => {
    const h = await readyGrant(); h.arm.grant.mockRejectedValue(new ExpressGrantGatedError('fixture gate race'));
    h.operations.releaseUnstarted.mockResolvedValue(false);
    await h.service.grant(ctx, h.id, h.digest);
    expect(h.operations.fail).toHaveBeenCalledWith(ctx, h.id, 'claim-owner', true, 'provider-unavailable');
    expect(h.operations.complete).not.toHaveBeenCalled();
  });
});
