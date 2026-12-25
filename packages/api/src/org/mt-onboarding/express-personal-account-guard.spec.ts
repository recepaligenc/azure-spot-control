import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  ExpressConnectService, PersonalAccountSignedInError, MockedExpressArmPort,
} from './express-connect.service';
import { MSA_CONSUMERS_TENANT } from './express-signin';
import { TenantResolver } from './tenant-resolver';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

/**
 * THE FAIL-CLOSED GUARD, pinned as an INVARIANT (2026-08-25).
 *
 * When the `allowPersonalAccounts` knob was removed, `/common` became unreachable, which made this guard unreachable
 * too — and an unreachable guard with no test is dead code by this repo's own standard (§6), however well-intentioned.
 * Keeping it was a deliberate choice: whatever authority a future change picks, a consumers-pseudo-directory `tid`
 * must NEVER be built into a consent URL, because Entra refuses it by name (AADSTS9002328) and the customer meets a
 * Microsoft error page carrying our name. So the guard stays and this states the rule it enforces, independent of
 * which authority the sign-in leg happens to use today.
 */
const ctx: OrgContext = { userId: 'u1', orgId: 'o1', role: 'org-admin', subtreeIds: ['o1'] };
const originalEnv = { ...process.env };
function configureExpress() {
  Object.assign(process.env, { EXPRESS_CLIENT_SECRET: 'secret', EXPRESS_CLIENT_ID: '44444444-4444-4444-4444-444444444444',
    EXPRESS_CODE_REDIRECT_URI: 'https://app.example/code', EXPRESS_CONSENT_REDIRECT_URI: 'https://app.example/consent' });
}

const attemptDoc = {
  _id: 'ea1', orgId: 'o1', accountId: 'acc1', state: 'awaiting-admin-consent',
  pendingExchange: 'admin-consent', failureReason: null, handoffId: null, evidence: null,
  consentedTenantId: null, startedAt: new Date(), updatedAt: new Date(),
  signin: { state: 's1', nonce: 'n1', issuedAtMs: Date.now(), consumedAt: null },
  consent: null,
};

function serviceWith() {
  const attempts = {
    get: jest.fn(async () => attemptDoc),
    patchLive: jest.fn(async () => attemptDoc),
    create: jest.fn(),
  };
  const oauthStates = { issue: jest.fn(async () => undefined) };
  const svc = new ExpressConnectService(
    attempts as never, {} as never, {} as never, oauthStates as never, {} as never,
    new TenantResolver(), new MockedExpressArmPort(),
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updatedInstallationGuard(),
  );
  return { svc, attempts, oauthStates };
}

describe('the personal-account guard is an invariant, not a side effect of the current authority', () => {
  it('REFUSES a sign-in whose directory is the shared personal-accounts pseudo-directory', async () => {
    const { svc } = serviceWith();
    await expect(
      svc.signinCallback(ctx, 'ea1', { id_token: 't', state: 's1' }, async () => MSA_CONSUMERS_TENANT),
    ).rejects.toBeInstanceOf(PersonalAccountSignedInError);
  });

  it('refuses it whatever the CASING — a tid is compared as an identifier, not as text', async () => {
    const { svc } = serviceWith();
    await expect(
      svc.signinCallback(ctx, 'ea1', { id_token: 't', state: 's1' }, async () => MSA_CONSUMERS_TENANT.toUpperCase()),
    ).rejects.toBeInstanceOf(PersonalAccountSignedInError);
  });

  it('the refusal happens BEFORE any consent state is minted — nothing is left half-started', async () => {
    const { svc, oauthStates, attempts } = serviceWith();
    await expect(
      svc.signinCallback(ctx, 'ea1', { id_token: 't', state: 's1' }, async () => MSA_CONSUMERS_TENANT),
    ).rejects.toBeInstanceOf(PersonalAccountSignedInError);
    // A consent state issued for a directory that cannot consent is a dangling record and a wasted single-use token.
    expect(oauthStates.issue).not.toHaveBeenCalled();
    expect(attempts.patchLive).not.toHaveBeenCalled();
  });

  it('says something the customer can ACT on, and does not repeat the false reason it used to give', async () => {
    const { svc } = serviceWith();
    const err: unknown = await svc
      .signinCallback(ctx, 'ea1', { id_token: 't', state: 's1' }, async () => MSA_CONSUMERS_TENANT)
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PersonalAccountSignedInError);
    const message = (err as Error).message;
    expect(message).toMatch(/work or school account|Service Principal/i);
    expect(message).not.toMatch(/administers no|can never finish/i);
  });

  it('a REAL directory passes the guard — it refuses one specific value, not personal-looking sign-ins', async () => {
    const { svc } = serviceWith();
    // Fails later for an unrelated, expected reason (this fake has no consent configuration), but NOT on the guard.
    const err: unknown = await svc
      .signinCallback(ctx, 'ea1', { id_token: 't', state: 's1' }, async () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
      .then(() => null, (e: unknown) => e);
    expect(err).not.toBeInstanceOf(PersonalAccountSignedInError);
  });
});

/** Like `serviceWith`, but with a resolver under the test's control and a consent repo that has approved nothing. */
function harnessWith(tenants: TenantResolver) {
  const attempts = {
    // A FRESH attempt: the machine refuses `start` on anything already past it.
    create: jest.fn(async () => ({ ...attemptDoc, state: 'not-started', consent: null })),
    get: jest.fn(async () => ({ ...attemptDoc, state: 'not-started', consent: null })),
    patchLive: jest.fn(async () => attemptDoc),
  };
  const oauthStates = { issue: jest.fn(async () => undefined) };
  const consents = { has: jest.fn(async () => false), record: jest.fn() };
  const svc = new ExpressConnectService(
    attempts as never, {} as never, { findExpressCreateConflict: async () => null } as never, oauthStates as never, consents as never,
    tenants, { grantReadiness: () => 'ready', discover: async () => { throw new Error('unexpected discovery'); },
      grant: async () => { throw new Error('unexpected grant'); } }, undefined, {ready:true,encrypt:(x:string)=>x} as never,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, updatedInstallationGuard(),
  );
  return { svc, attempts, oauthStates, consents };
}

describe('a directory given as a DOMAIN completes — the defect that made the GUID-free path unusable', () => {
  beforeEach(configureExpress);
  afterEach(() => { process.env = { ...originalEnv }; });
  /**
   * REPRODUCED BY A REVIEWER, end to end. `start` accepts a GUID **or a verified domain** — the domain
   * deliberately, because it is the one directory reference a customer can supply without hunting a GUID out of a
   * portal (the owner's standing rule). It stored whatever it was given as `expectedTenantId`; Microsoft always
   * returns the GUID; `verifyConsentCallback` compares literally. So the customer finished the entire approval and
   * was told `tenant-mismatch`. The one input that made this usable without a GUID was the one that could not
   * finish it.
   */
  const GUID = '33333333-3333-3333-3333-333333333333';
  const resolverThatAnswers = () => {
    const r = new TenantResolver();
    jest.spyOn(r, 'toTenantId').mockResolvedValue(GUID);
    return r;
  };

  it('PINS the resolved GUID, not the domain the customer typed', async () => {
    // The consent URL needs the app's own configuration; without it the step refuses before it can pin anything.
    process.env.EXPRESS_APP_CLIENT_ID = '44444444-4444-4444-4444-444444444444';
    Object.assign(process.env,{EXPRESS_CLIENT_SECRET:'secret',EXPRESS_CLIENT_ID:process.env.EXPRESS_APP_CLIENT_ID,EXPRESS_CODE_REDIRECT_URI:'https://app.example/code',EXPRESS_CONSENT_REDIRECT_URI:'https://app.example/consent'});
    const { svc, attempts } = harnessWith(resolverThatAnswers());
    await svc.start(ctx, { pendingAccount: { name: 'n' }, tenantId: 'contoso.onmicrosoft.com' },{kind:'app',userId:'u',session:'s'});
    const patches = (attempts.patchLive.mock.calls as unknown as unknown[][])
      .map((c) => c[3] as { codeRequest?: { expectedTenantId?: string } } | undefined);
    const pinned = patches.find((p) => p?.codeRequest)?.codeRequest?.expectedTenantId;
    // If this is the domain, the callback that follows is refused as a mismatch — which is the whole bug.
    expect(pinned).toBe(GUID);
  });

  it('a directory that CANNOT be resolved is refused up front, never pinned as given', async () => {
    // Pinning a directory we could not confirm turns the tenant check into decoration, and that check is what
    // stops a customer approving us in the wrong directory.
    const r = new TenantResolver();
    jest.spyOn(r, 'toTenantId').mockResolvedValue(null);
    const { svc } = harnessWith(r);
    await expect(svc.start(ctx, { pendingAccount: { name: 'n' }, tenantId: 'nope.example' },{kind:'app',userId:'u',session:'s'}))
      .rejects.toThrow(/could not be resolved/i);
  });
});

describe('initial Express directory entry rejects the consumer pseudo-directory before persisting an attempt', () => {
  beforeEach(configureExpress);
  afterEach(() => { process.env = { ...originalEnv }; });

  it('starts at common with identity-only scopes when no Azure directory is known', async () => {
    const resolver = new TenantResolver();
    const resolve = jest.spyOn(resolver, 'toTenantId');
    const { svc, attempts } = harnessWith(resolver);
    const result = await svc.start(ctx,{pendingAccount:{name:'n'}},{kind:'app',userId:'u',session:'s'});
    const url = new URL(result.authorizationUrl!);
    expect(url.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('scope')).toBe('openid profile');
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(resolve).not.toHaveBeenCalled();
    expect(attempts.patchLive).toHaveBeenCalledWith(ctx,'ea1','not-started',expect.objectContaining({
      codeRequest:expect.objectContaining({purpose:'identity',expectedTenantId:'common'}),
    }),expect.any(Object));
  });

  it.each([MSA_CONSUMERS_TENANT, MSA_CONSUMERS_TENANT.toUpperCase(), 'consumers', 'common', 'organizations', '', ' '])('rejects %j before issuing any OAuth state', async tenantId => {
    const resolver = new TenantResolver();
    const resolve = jest.spyOn(resolver, 'toTenantId');
    const { svc, attempts, oauthStates } = harnessWith(resolver);
    await expect(svc.start(ctx, { pendingAccount: { name: 'n' }, tenantId }, { kind: 'app', userId: 'u', session: 's' }))
      .rejects.toThrow('Azure directory ID or verified domain');
    expect(resolve).not.toHaveBeenCalled();
    expect(attempts.create).not.toHaveBeenCalled();
    expect(oauthStates.issue).not.toHaveBeenCalled();
  });

  it('refuses even a resolver result naming the consumer directory', async () => {
    const resolver = new TenantResolver();
    jest.spyOn(resolver, 'toTenantId').mockResolvedValue(MSA_CONSUMERS_TENANT);
    const { svc, attempts } = harnessWith(resolver);
    await expect(svc.start(ctx, { pendingAccount: { name: 'n' }, tenantId: 'consumer.example' }, { kind: 'app', userId: 'u', session: 's' }))
      .rejects.toThrow('could not be resolved');
    expect(attempts.create).not.toHaveBeenCalled();
  });
});
