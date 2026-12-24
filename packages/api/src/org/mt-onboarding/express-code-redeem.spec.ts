import { stateDigest } from './express-oauth-state.repo';
import { BadRequestException } from '@nestjs/common';
import { ExpressConnectService, expressActorBinding } from './express-connect.service';
import type { OrgContext } from '../org.service';
import { ExpressTokenReader } from './express-token-reader';
import { FakeEntra } from '../../auth/oidc/test-entra';
import { MSA_CONSUMERS_TENANT } from './express-signin';

/**
 * The redemption leg's ADVERSARIAL set (§5.5 / §2 core 1). Every test here is a way somebody who is not the
 * customer tries to make the platform take a token, or a way a token could escape once taken.
 *
 * These are unit tests against the service because the decisions live there: the port is a seam, and what matters
 * is the ORDER — judge the callback, then redeem, then store — and that nothing leaks on any of the failing paths.
 */
const ctx = { orgId: 'oeng', userId:'user1' } as OrgContext;
const actor = {userId:'user1',session:'session1',kind:'app' as const};
const ATTEMPT = 'att-1';
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NOW = Date.now();

const REAL_ACCESS = 'PLAINTEXT-ACCESS-TOKEN-VALUE';
const REAL_REFRESH = 'PLAINTEXT-REFRESH-TOKEN-VALUE';

function harness(over: { codeRequest?: unknown; redeem?: jest.Mock } = {}) {
  const stored: Record<string, unknown> = {
    actor:{...actor,session:expressActorBinding(ctx,actor)},schemaVersion:2,generation:1,expiresAt:new Date(NOW+3600000),
    _id: ATTEMPT, orgId: 'oeng', state: 'awaiting-admin-consent',
    codeRequest: over.codeRequest !== undefined ? over.codeRequest : {
      state: 'ours', verifier: 'v-1', expectedTenantId: TENANT, issuedAtMs: NOW, consumedAt: null,
    },
    azureToken: null, accountId: null, pendingAccount: { name: 'acme' }, consent: null, signin: null,
    handoffId: null, scope: null, consentedTenantId: null, attempts: 0,
    // The view renders these, so the double carries them — a fake thinner than the document under test would fail
    // for a reason that has nothing to do with what is being asserted.
    startedAt: new Date(NOW), updatedAt: new Date(NOW), evidence: null, failureReason: null, pendingExchange: null,
  };
  const request = stored.codeRequest as Record<string,unknown>|null;
  if(request){request.state=stateDigest(String(request.state));request.nonce='nonce';request.redirectUri='https://app.example/code';request.generation=1;}
  const patched: Array<Record<string, unknown>> = [];
  /**
   * The repository double models the ATOMIC claim, because that is the thing under test. A double that just set
   * `consumedAt` would let two concurrent callbacks both succeed and the concurrency test would pass against an
   * implementation that has the race — the fake has to be at least as strict as Mongo's filter.
   */
  const attempts = {
    get: jest.fn(async () => ({ ...stored })),
    patchLive: jest.fn(async (_c: unknown, _id: string, expectedState: string, patch: Record<string, unknown>, fence?: {generation?:number;codeState?:string}) => {
      if (stored.state !== expectedState || ['granted', 'failed', 'abandoned', 'cancellation-requested'].includes(expectedState) ||
          (fence?.generation !== undefined && fence.generation !== stored.generation) ||
          (fence?.codeState && fence.codeState !== (stored.codeRequest as {state?:string}|null)?.state)) return null;
      patched.push(patch);
      Object.assign(stored, patch);
      return { ...stored };
    }),
    consumeCodeRequest: jest.fn(async (_c: unknown, _id: string, state: string) => {
      const req = stored.codeRequest as { state: string; consumedAt: Date | null } | null;
      const terminal = ['granted', 'failed', 'abandoned'].includes(stored.state as string);
      if (!req || req.state !== state || req.consumedAt || terminal) return null;
      req.consumedAt = new Date();
      patched.push({ codeRequest: { ...req } });
      return { ...stored };
    }),
    storeAzureToken: jest.fn(async (_c: unknown, _id: string, token: unknown) => {
      if (['granted', 'failed', 'abandoned'].includes(stored.state as string)) return false;
      stored.azureToken = token;
      patched.push({ azureToken: token });
      return true;
    }),
  };
  // Records how many writes had happened WHEN the exchange was called, which is what lets the ordering test tell
  // "claimed before exchanging" from "claimed after exchanging but before storing".
  const seen = { patchesBeforeRedeem: -1 };
  const redeem = over.redeem ?? jest.fn(async () => {
    seen.patchesBeforeRedeem = patched.length;
    return {
      accessToken: REAL_ACCESS, refreshToken: REAL_REFRESH,
      expiresAt: new Date(NOW + 3_600_000), scope: 'https://management.azure.com/user_impersonation', idToken:'signed-id',
    };
  });
  const tokens = { redeem, redeemIdentity: jest.fn(async () => ({idToken:'identity-routing-proof'})), refresh: jest.fn() };
  /**
   * A crypto double whose output does NOT contain its input — which the first version's `enc(${p})` did, making
   * "the plaintext is not a substring" fail for a reason that had nothing to do with the code. Base64 keeps the
   * test able to say WHICH value was encrypted while letting that assertion mean what it claims.
   */
  const crypto = {
    // `ready` is part of the contract now: constructing the service proves nothing, since its key may be absent
    // and `encrypt` only says so when called — by which point a code has been spent. A double without it would
    // make every test here fail at the preflight instead of testing what it claims to.
    ready: true,
    encrypt: jest.fn((p: string) => `enc:${Buffer.from(p).toString('base64')}`),
    decrypt: jest.fn((v:string)=>v),
  };
  // routingFrom delegates to tenantFrom so each test keeps steering the directory through one mock.
  const identity: { tenantFrom: jest.Mock; routingFrom: jest.Mock } = {tenantFrom:jest.fn(async()=>TENANT),
    routingFrom:jest.fn(async (token: string, nonce: string) => ({ tid: await identity.tenantFrom(token, nonce) }))};
  const oauthStates = {issue:jest.fn(async()=>undefined)};
  const svc = new ExpressConnectService(
    attempts as never, {} as never, {} as never, oauthStates as never, {} as never, {} as never,
    undefined as never, tokens as never, crypto as never, undefined, identity as never,
  );
  return { svc, attempts, tokens, crypto, patched, stored, seen, identity, oauthStates };
}

beforeAll(() => {Object.assign(process.env,{EXPRESS_CLIENT_ID:'11111111-2222-3333-4444-555555555555',EXPRESS_APP_CLIENT_ID:'11111111-2222-3333-4444-555555555555',EXPRESS_CLIENT_SECRET:'secret',EXPRESS_CODE_REDIRECT_URI:'https://app.example/code',EXPRESS_CONSENT_REDIRECT_URI:'https://app.example/consent'});});

describe('automatic account routing keeps identity proof separate from ARM authorization', () => {
  const identityHarness = () => harness({codeRequest:{state:'ours',verifier:'identity-verifier',
    expectedTenantId:'common',purpose:'identity',issuedAtMs:NOW,consumedAt:null}});

  it('carries the account Microsoft verified into the next leg as a login hint (W5c)', async () => {
    const h = identityHarness();
    h.identity.routingFrom.mockResolvedValueOnce({ tid: TENANT, loginHint: 'owner@contoso.example' });
    const result = await h.svc.redeemAuthorizationCode(ctx, ATTEMPT, {code:'identity-code',state:'ours'},actor);
    expect(new URL(result.authorizationUrl!).searchParams.get('login_hint')).toBe('owner@contoso.example');
  });

  it('continues a verified organization with fresh state, nonce and PKCE on the same attempt', async () => {
    const h = identityHarness();
    const first = structuredClone(h.stored.codeRequest) as {state:string;nonce:string;verifier:string};
    const result = await h.svc.redeemAuthorizationCode(ctx, ATTEMPT, {code:'identity-code',state:'ours'},actor);
    const url = new URL(result.authorizationUrl!);
    expect(result.attemptId).toBe(ATTEMPT);
    expect(result.pendingAccount).toEqual({name:'acme'});
    expect(url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('scope')).toBe('openid profile https://management.azure.com/user_impersonation offline_access');
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(stateDigest(url.searchParams.get('state')!)).not.toBe(first.state);
    expect(url.searchParams.get('nonce')).not.toBe(first.nonce);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(h.stored.codeRequest).toMatchObject({purpose:'arm',expectedTenantId:TENANT,consumedAt:null,generation:1});
    expect((h.stored.codeRequest as {verifier:string}).verifier).not.toBe(first.verifier);
    expect(h.tokens.redeemIdentity).toHaveBeenCalledWith(expect.objectContaining({tenantId:'common',code:'identity-code'}));
    expect(h.tokens.redeem).not.toHaveBeenCalled();
    expect(h.attempts.storeAzureToken).not.toHaveBeenCalled();
    expect(h.stored.azureToken).toBeNull();
    expect(h.stored.consent).toBeNull();
    expect(JSON.stringify(result)).not.toContain('identity-routing-proof');
    await expect(h.svc.redeemAuthorizationCode(ctx,ATTEMPT,{code:'identity-code',state:'ours'},actor)).rejects.toThrow(/state-mismatch/);
    const authorized = await h.svc.redeemAuthorizationCode(ctx,ATTEMPT,{code:'arm-code',state:url.searchParams.get('state')!},actor);
    expect(h.tokens.redeem).toHaveBeenCalledTimes(1);
    expect(authorized.consentUrl).toContain(`/${TENANT}/`);
    expect(h.attempts.storeAzureToken).toHaveBeenCalledTimes(1);
  });

  it('returns directory recovery for a verified personal identity without ARM tokens or consent', async () => {
    const h = identityHarness(); h.identity.tenantFrom.mockResolvedValue(MSA_CONSUMERS_TENANT);
    const result = await h.svc.redeemAuthorizationCode(ctx,ATTEMPT,{code:'personal-code',state:'ours'},actor);
    expect(result).toMatchObject({state:'failed',failureReason:'azure-directory-required',pendingExchange:null,pendingAccount:{name:'acme'}});
    expect(result.authorizationUrl).toBeUndefined(); expect(result.consentUrl).toBeUndefined();
    expect(h.stored).toMatchObject({azureToken:null,consent:null,codeRequest:null,generation:2});
    expect(h.attempts.storeAzureToken).not.toHaveBeenCalled();
    expect(h.tokens.redeem).not.toHaveBeenCalled();
    expect(h.oauthStates.issue).not.toHaveBeenCalled();
  });

  it.each(['abandoned','cancellation-requested','generation','expired-session','replaced-code'])('refuses continuation after %s during verification', async change => {
    const h = identityHarness();
    h.identity.tenantFrom.mockImplementation(async () => {
      if (change === 'generation') h.stored.generation = 2;
      else if (change === 'expired-session') h.stored.expiresAt = new Date(0);
      else if (change === 'replaced-code') h.stored.codeRequest = {...h.stored.codeRequest as object,state:'changed'};
      else h.stored.state = change;
      return TENANT;
    });
    await expect(h.svc.redeemAuthorizationCode(ctx,ATTEMPT,{code:'identity-code',state:'ours'},actor)).rejects.toThrow();
    expect(h.oauthStates.issue).not.toHaveBeenCalled();
    expect(h.attempts.storeAzureToken).not.toHaveBeenCalled();
  });

  it('does not return an authorization URL when cancelled while the continuation state is persisted', async () => {
    const h = identityHarness();
    h.oauthStates.issue.mockImplementation(async () => {h.stored.state='abandoned';h.stored.generation=2;});
    await expect(h.svc.redeemAuthorizationCode(ctx,ATTEMPT,{code:'identity-code',state:'ours'},actor)).rejects.toThrow(/changed before continuation/);
    expect(h.attempts.storeAzureToken).not.toHaveBeenCalled();
  });

  it('fences a generation change between the final identity read and the continuation write', async () => {
    const h = identityHarness();
    const patch = h.attempts.patchLive.getMockImplementation()!;
    h.attempts.patchLive.mockImplementationOnce(async (...args) => {
      h.stored.generation = 2;
      return patch(...args);
    });
    await expect(h.svc.redeemAuthorizationCode(ctx,ATTEMPT,{code:'identity-code',state:'ours'},actor)).rejects.toThrow(/changed before authorization started/);
    expect(h.oauthStates.issue).not.toHaveBeenCalled();
    expect(h.attempts.storeAzureToken).not.toHaveBeenCalled();
  });

  it('rejects a signed but malformed directory before building an authority URL', async () => {
    const h=identityHarness();h.identity.tenantFrom.mockResolvedValue('not-a-directory');
    await expect(h.svc.redeemAuthorizationCode(ctx,ATTEMPT,{code:'identity-code',state:'ours'},actor)).rejects.toThrow(/invalid directory/);
    expect(h.oauthStates.issue).not.toHaveBeenCalled();
  });
});

it('verifies a signed Express ID token and refuses nonce or audience substitution',async()=>{
  const entra=new FakeEntra({clientId:process.env.EXPRESS_CLIENT_ID!});
  const reader=new ExpressTokenReader({get:async()=>entra.jwks} as never);
  const token=entra.mintIdToken({tid:TENANT,oid:'administrator',nonce:'issued-nonce'});
  await expect(reader.tenantFrom(token,'issued-nonce')).resolves.toBe(TENANT);
  await expect(reader.tenantFrom(token,'different-nonce')).rejects.toThrow();
  await expect(reader.tenantFrom(entra.mintIdToken({tid:TENANT,oid:'administrator',nonce:'issued-nonce',clientIdOverride:'other-app'}),'issued-nonce')).rejects.toThrow();
});

describe('the redemption refuses every callback it has no reason to trust', () => {
  it('refuses a callback with no state, and redeems NOTHING', async () => {
    const h = harness();
    await expect(h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c' }, actor)).rejects.toBeInstanceOf(BadRequestException);
    // The point is not the refusal but that no code was spent on it.
    expect(h.tokens.redeem).not.toHaveBeenCalled();
    expect(h.stored.azureToken).toBeNull();
  });

  it('refuses a state that is not the one we issued', async () => {
    const h = harness();
    await expect(h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'someone-elses' }, actor))
      .rejects.toThrow(/state-mismatch/);
    expect(h.tokens.redeem).not.toHaveBeenCalled();
  });

  it('refuses a REPLAY of a state already used', async () => {
    const h = harness({ codeRequest: {
      state: 'ours', verifier: 'v-1', expectedTenantId: TENANT, issuedAtMs: NOW, consumedAt: new Date(),
    } });
    await expect(h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor))
      .rejects.toThrow(/state-consumed/);
    expect(h.tokens.redeem).not.toHaveBeenCalled();
  });

  it('refuses when the attempt never issued a code request at all', async () => {
    const h = harness({ codeRequest: null });
    await expect(h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor))
      .rejects.toThrow(/state-mismatch/);
    expect(h.tokens.redeem).not.toHaveBeenCalled();
  });

  it('reads a customer REFUSAL as a refusal rather than an error to retry', async () => {
    const h = harness();
    await expect(h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { state: 'ours', error: 'access_denied' }, actor))
      .rejects.toThrow(/declined/);
    expect(h.tokens.redeem).not.toHaveBeenCalled();
  });
});

describe('the order is the security', () => {
  it('CONSUMES the state before exchanging, so a racing replay loses even if Microsoft is slow', async () => {
    const h = harness();
    await h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor);

    // The consume must already have been WRITTEN by the time the exchange ran. Asserting it merely precedes the
    // STORE proves far less: a consume placed after the exchange still precedes the store, and a replay arriving
    // during a slow Microsoft round trip would find the state unconsumed and spend the code a second time.
    const consumeIndex = h.patched.findIndex((p) => (p.codeRequest as { consumedAt?: Date })?.consumedAt);
    expect(consumeIndex).toBeGreaterThanOrEqual(0);
    expect(h.seen.patchesBeforeRedeem).toBeGreaterThan(consumeIndex);
  });

  it('stores NOTHING when the exchange itself fails', async () => {
    const h = harness({ redeem: jest.fn(async () => { throw new Error('token endpoint refused the exchange (invalid_grant)'); }) });
    await expect(h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor)).rejects.toThrow(/invalid_grant/);
    expect(h.stored.azureToken).toBeNull();
  });
});

describe('two callbacks arriving together', () => {
  /**
   * WHAT THIS TEST DOES AND DOES NOT PROVE, because the difference is easy to miss and I nearly claimed the
   * stronger one. It shows the SECOND callback is refused and the code is spent once — but the refusal here comes
   * from the service's own re-read seeing `consumedAt` already set, because this double is synchronous and the
   * two calls cannot genuinely interleave. Deleting the atomicity from the claim leaves this test green.
   *
   * The atomicity itself is therefore proved where it actually lives — against real Mongo, in
   * `test/express-token-custody.e2e-spec.ts` ("exactly one of two concurrent claims wins"), where the filter is
   * the arbiter rather than the event loop. This one still earns its place: it pins the observable behaviour of
   * the endpoint, which is that a repeated callback is refused rather than charged twice.
   */
  it('refuses a repeated callback and spends the code once', async () => {
    const h = harness();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    // The first exchange hangs until we let it go, so the second callback is genuinely concurrent rather than
    // merely subsequent.
    h.tokens.redeem.mockImplementation(async () => {
      await gate;
      return { accessToken: REAL_ACCESS, refreshToken: REAL_REFRESH,
        expiresAt: new Date(NOW + 3_600_000), scope: 'https://management.azure.com/user_impersonation', idToken: 'signed-id-token' };
    });

    const first = h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor);
    const second = h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor)
      .then(() => 'accepted').catch((e: Error) => e.message);
    release();

    await expect(first).resolves.toBeDefined();
    expect(await second).toMatch(/state-consumed/);
    expect(h.tokens.redeem).toHaveBeenCalledTimes(1);
  });
});

describe('an attempt that finished while Microsoft was answering', () => {
  it('stores NOTHING — the transition that would have cleared it has already happened', async () => {
    const h = harness();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    h.tokens.redeem.mockImplementation(async () => {
      // The operator abandons the attempt mid-exchange.
      h.stored.state = 'abandoned';
      await gate;
      return { accessToken: REAL_ACCESS, refreshToken: REAL_REFRESH,
        expiresAt: new Date(NOW + 3_600_000), scope: 'https://management.azure.com/user_impersonation', idToken: 'signed-id-token' };
    });

    const p = h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor);
    release();

    await expect(p).rejects.toThrow(/changed before token publication/);
    // A live credential on a record nothing will clean up is the thing this refusal exists to prevent.
    expect(h.stored.azureToken).toBeNull();
  });

  it('refuses to even claim a code request on an attempt that is already terminal', async () => {
    const h = harness();
    h.stored.state = 'granted';
    await expect(h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor))
      .rejects.toThrow(/state-consumed/);
    expect(h.tokens.redeem).not.toHaveBeenCalled();
  });
});

describe('what is stored, and what can never be read back', () => {
  it('stores CIPHERTEXT for both tokens — the plaintext never rests anywhere', async () => {
    const h = harness();
    await h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor);
    const token = h.stored.azureToken as { accessEnc: string; refreshEnc: string };
    expect(token.accessEnc).toBe(`enc:${Buffer.from(REAL_ACCESS).toString('base64')}`);
    expect(token.refreshEnc).toBe(`enc:${Buffer.from(REAL_REFRESH).toString('base64')}`);
    // Said the other way round, because this is the assertion that actually matters:
    expect(JSON.stringify(h.stored)).not.toContain(REAL_ACCESS);
    expect(JSON.stringify(h.stored)).not.toContain(REAL_REFRESH);
  });

  it('never returns a token to the caller — the view has no field that could carry one', async () => {
    const h = harness();
    const view = await h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor);
    const rendered = JSON.stringify(view);
    expect(rendered).not.toContain(REAL_ACCESS);
    expect(rendered).not.toContain(REAL_REFRESH);
    expect(rendered).not.toContain('enc:'); // not even the ciphertext leaves the server
  });

  it('records a null refresh token rather than failing when Entra returned none', async () => {
    const h = harness({ redeem: jest.fn(async () => ({
      accessToken: REAL_ACCESS, refreshToken: null,
      expiresAt: new Date(NOW + 3_600_000), scope: 'https://management.azure.com/user_impersonation', idToken:'signed-id',
    })) });
    await h.svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor);
    expect((h.stored.azureToken as { refreshEnc: string | null }).refreshEnc).toBeNull();
  });

  it('refuses to take a token at all when custody is unavailable', async () => {
    // Better to refuse than to hold a customer's credential in plaintext because the crypto seam was absent.
    const attempts = { get: jest.fn(async () => ({ _id: ATTEMPT, orgId: 'oeng', state: 'awaiting-admin-consent',
      actor:{...actor,session:expressActorBinding(ctx,actor)},startedAt: new Date(NOW), updatedAt: new Date(NOW),
      codeRequest: { state: stateDigest('ours'), verifier: 'v', expectedTenantId: TENANT, issuedAtMs: NOW, consumedAt: null } })),
      patchLive: jest.fn(), consumeCodeRequest: jest.fn(), storeAzureToken: jest.fn() };
    const tokens = { redeem: jest.fn(), refresh: jest.fn() };
    const svc = new ExpressConnectService(
      attempts as never, {} as never, {} as never, {issue:jest.fn()} as never, {} as never, {} as never,
      undefined as never, tokens as never, undefined as never,
    );
    await expect(svc.redeemAuthorizationCode(ctx, ATTEMPT, { code: 'c', state: 'ours' }, actor))
      .rejects.toThrow(/custody is unavailable/);
    expect(tokens.redeem).not.toHaveBeenCalled();
    expect(attempts.consumeCodeRequest).not.toHaveBeenCalled(); // and the code was not spent to find that out
  });
});
