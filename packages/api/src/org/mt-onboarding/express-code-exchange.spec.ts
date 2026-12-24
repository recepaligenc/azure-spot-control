import {
  ARM_USER_IMPERSONATION, OFFLINE_ACCESS, CODE_STATE_TTL_MS, codeScopes, newCodeState, newCodeVerifier,
  codeChallengeFor, buildAuthorizationUrl, verifyCodeCallback, readTokenResponse, type PendingCodeRequest,
} from './express-code-exchange';

/**
 * The authorization-code leg. Every test here is about something that arrived from OUTSIDE — a callback, a token
 * endpoint's answer — which is the whole reason this module is pure: these decisions are worth checking one by one
 * rather than through an integration that exercises the happy path and calls it covered.
 */
const pending = (over: Partial<PendingCodeRequest> = {}): PendingCodeRequest => ({
  state: 'the-state-we-issued',
  expectedTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  issuedAtMs: 1_000_000,
  consumedAt: null,
  ...over,
});

describe('what we ask Entra for', () => {
  it('asks for ONE Azure permission, and names offline_access explicitly', () => {
    // The scope is the only bound left on this token: with a refresh token its LIFETIME is unbounded, so what it
    // can DO is what limits the damage. A widened scope here would quietly remove that bound.
    expect(codeScopes()).toBe(`openid profile ${ARM_USER_IMPERSONATION} ${OFFLINE_ACCESS}`);
    expect(ARM_USER_IMPERSONATION).toBe('https://management.azure.com/user_impersonation');
  });

  it('asks for offline_access BECAUSE the owner chose it — this is the line that implements that decision', () => {
    // Kept as its own assertion so removing the refresh token is a deliberate act with a failing test attached,
    // never a quiet edit. The owner overrode my recommendation here (CUSTODY=ONAY; REFRESH=EVET).
    expect(codeScopes()).toContain('offline_access');
  });

  it('addresses the LEARNED directory, never /common or /organizations', () => {
    const url = buildAuthorizationUrl({
      tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      clientId: 'client-1', redirectUri: 'https://app.example/cb', state: 's', codeChallenge: 'c',
    });
    // Those two forms fail for exactly the customers this route exists to serve — measured in express-signin.ts.
    expect(url).toContain('/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/oauth2/v2.0/authorize');
    expect(url).not.toContain('/common/');
    expect(url).not.toContain('/organizations/');
  });

  it('carries PKCE, which the client secret does not make redundant', () => {
    // The secret proves WE are exchanging the code; PKCE proves the exchange belongs to the session that started
    // it. A code intercepted in the redirect is the case the secret alone does not cover.
    const url = new URL(buildAuthorizationUrl({
      tenantId: 't', clientId: 'c', redirectUri: 'https://app.example/cb', state: 's', codeChallenge: 'chal',
    }));
    expect(url.searchParams.get('code_challenge')).toBe('chal');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('mints unguessable state and verifiers, and a challenge that is a real digest of the verifier', () => {
    expect(newCodeState()).not.toBe(newCodeState());
    const v = newCodeVerifier();
    expect(v.length).toBeGreaterThanOrEqual(43); // 256 bits base64url — the RFC's floor, not a decoration
    expect(codeChallengeFor(v)).toBe(codeChallengeFor(v));
    expect(codeChallengeFor(v)).not.toBe(v); // a challenge equal to its verifier would defeat the point entirely
  });
});

describe('what we are willing to believe when the customer comes back', () => {
  const now = 1_000_000;

  it('accepts a callback that matches a request we made', () => {
    expect(verifyCodeCallback(pending(), { state: 'the-state-we-issued', code: 'abc' }, now))
      .toEqual({ ok: true, code: 'abc' });
  });

  it('refuses a callback with no state — without it, anyone can invoke this route and claim a code', () => {
    expect(verifyCodeCallback(pending(), { code: 'abc' }, now)).toMatchObject({ ok: false, reason: 'state-missing' });
  });

  it('refuses a state that is not the one we issued', () => {
    expect(verifyCodeCallback(pending(), { state: 'someone-elses', code: 'abc' }, now))
      .toMatchObject({ ok: false, reason: 'state-mismatch' });
    // ...and the same when we have no pending request at all, which is the replay-after-completion case.
    expect(verifyCodeCallback(null, { state: 'the-state-we-issued', code: 'abc' }, now))
      .toMatchObject({ ok: false, reason: 'state-mismatch' });
  });

  it('refuses a state that has already been used — single-use is what makes a replay useless', () => {
    expect(verifyCodeCallback(pending({ consumedAt: new Date() }), { state: 'the-state-we-issued', code: 'abc' }, now))
      .toMatchObject({ ok: false, reason: 'state-consumed' });
  });

  it('refuses a state past its window', () => {
    const late = now + CODE_STATE_TTL_MS + 1;
    expect(verifyCodeCallback(pending(), { state: 'the-state-we-issued', code: 'abc' }, late))
      .toMatchObject({ ok: false, reason: 'state-expired' });
  });

  it('reads a REFUSAL as a refusal, and says so distinctly', () => {
    // Entra returns to this same URL when the customer declines. Treating any arrival as success would be the
    // consent-bypass this repo refuses elsewhere.
    const v = verifyCodeCallback(pending(), { state: 'the-state-we-issued', error: 'access_denied' }, now);
    expect(v).toMatchObject({ ok: false, reason: 'declined', declined: true });
  });

  it('refuses an arrival with neither error nor code — a broken callback is not a success', () => {
    expect(verifyCodeCallback(pending(), { state: 'the-state-we-issued' }, now))
      .toMatchObject({ ok: false, reason: 'code-missing', declined: false });
  });
});

describe('what we are willing to believe the token endpoint told us', () => {
  const now = 1_700_000_000_000;

  it('accepts a usable grant and computes when the access token stops working', () => {
    const v = readTokenResponse(
      { access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: ARM_USER_IMPERSONATION }, now,
    );
    expect(v).toMatchObject({ ok: true });
    if (!v.ok) throw new Error('unreachable');
    expect(v.grant.accessToken).toBe('at');
    expect(v.grant.refreshToken).toBe('rt');
    expect(v.grant.expiresAt).toEqual(new Date(now + 3_600_000));
  });

  it('accepts expires_in as a numeric STRING, because Entra has sent both', () => {
    const v = readTokenResponse({ access_token: 'at', expires_in: '3599' }, now);
    expect(v).toMatchObject({ ok: true });
    if (!v.ok) throw new Error('unreachable');
    expect(v.grant.expiresAt).toEqual(new Date(now + 3_599_000));
  });

  it('treats a MISSING refresh token as null, not as a failure', () => {
    // Asking for offline_access does not guarantee one. Failing the exchange over it would strand a customer who
    // could otherwise finish — the wizard simply behaves as it would have without the refresh decision.
    const v = readTokenResponse({ access_token: 'at', expires_in: 3600 }, now);
    expect(v).toMatchObject({ ok: true });
    if (!v.ok) throw new Error('unreachable');
    expect(v.grant.refreshToken).toBeNull();
  });

  it('refuses every shape that is present, correctly typed, and still unusable', () => {
    // A type check is not a validity check. Each of these would pass `typeof` and fail at the first ARM call,
    // where it would look like a confusing 401 instead of a clear refusal here.
    const hostile: unknown[] = [
      null, undefined, 'a string', 42, [],
      {},                                            // nothing at all
      { access_token: '', expires_in: 3600 },        // present, empty
      { access_token: '   ', expires_in: 3600 },     // present, whitespace
      { access_token: 'at' },                        // no expiry
      { access_token: 'at', expires_in: 0 },         // expired on arrival
      { access_token: 'at', expires_in: -60 },       // expired before arrival
      { access_token: 'at', expires_in: 'soon' },    // a string that is not a number
      { access_token: 'at', expires_in: '' },        // Number('') is 0 — the emptiness check must come first
      { access_token: 'at', expires_in: null },      // Number(null) is 0, same trap
      { access_token: 'at', expires_in: Number.NaN },
      { access_token: 'at', expires_in: Number.POSITIVE_INFINITY },
      { access_token: 42, expires_in: 3600 },        // right name, wrong type
    ];
    for (const body of hostile) {
      expect(readTokenResponse(body, now).ok).toBe(false);
    }
  });

  it('reports an endpoint error WITHOUT echoing its description', () => {
    // `error_description` is attacker-influencable text that would otherwise land in our logs verbatim.
    const v = readTokenResponse(
      { error: 'invalid_grant', error_description: 'evil <script> text the log should never carry' }, now,
    );
    expect(v).toMatchObject({ ok: false });
    if (v.ok) throw new Error('unreachable');
    expect(v.reason).toContain('invalid_grant');
    expect(v.reason).not.toContain('evil');
  });

  it('defaults a missing scope to the one permission we asked for, never to something wider', () => {
    const v = readTokenResponse({ access_token: 'at', expires_in: 3600 }, now);
    if (!v.ok) throw new Error('unreachable');
    expect(v.grant.scope).toBe(ARM_USER_IMPERSONATION);
  });
});
