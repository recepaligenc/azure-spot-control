/**
 * §5.5 negative-security tests for the sign-in leg. Its whole job is to learn ONE fact — which directory the
 * customer administers — without asking them for it, so the tests are mostly about refusing to learn it from
 * anyone who was not asked.
 */
import { buildSigninUrl, verifySigninState, SIGNIN_STATE_TTL_MS, newSigninState, newSigninNonce, isPersonalAccountTenant, MSA_CONSUMERS_TENANT, type PendingSignin } from './express-signin';

const CLIENT = '11111111-2222-3333-4444-555555555555';
const REDIRECT = 'https://api-local.spotcontrol.example/api/mt/express/signin-callback';
const NOW = 1_770_000_000_000;

const pending = (over: Partial<PendingSignin> = {}): PendingSignin => ({
  state: 'st-abc', nonce: 'no-abc', issuedAtMs: NOW, consumedAt: null, ...over,
});

describe('buildSigninUrl', () => {
  it('signs in at /organizations by default — only a directory administrator can finish this flow', () => {
    // `/common` would let a personal Microsoft account sign in successfully and only THEN dead-end, because the
    // `tid` it returns is Microsoft's shared personal-accounts pseudo-directory and admin consent refuses that by
    // name (AADSTS9002328) — observed against the owner's own account, 2026-08-09. Refusing at the door is the
    // kinder failure. NOT because such a person administers no directory: that reason was false and is corrected
    // in `express-msa-boundary-overdeclared`.
    const url = new URL(buildSigninUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 's', nonce: 'n' }));
    expect(url.pathname).toBe('/organizations/oauth2/v2.0/authorize');
  });

  it('asks for an IDENTITY token only — no code to exchange, so no client secret to hold', () => {
    const url = new URL(buildSigninUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 's', nonce: 'n' }));
    expect(url.searchParams.get('response_type')).toBe('id_token');
    expect(url.searchParams.get('scope')).toBe('openid profile');
  });

  it('has the token POSTed back — never in a URL, a history entry or a proxy log', () => {
    const url = new URL(buildSigninUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 's', nonce: 'n' }));
    expect(url.searchParams.get('response_mode')).toBe('form_post');
  });

  it('carries BOTH guards: state (is this ours?) and nonce (is this token ours?)', () => {
    const url = new URL(buildSigninUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 'st', nonce: 'no' }));
    expect(url.searchParams.get('state')).toBe('st');
    expect(url.searchParams.get('nonce')).toBe('no');
  });

  it('names NO directory — that is the fact we are here to learn', () => {
    const url = buildSigninUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 's', nonce: 'n' });
    expect(url).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/oauth2/i);
  });

  it('always offers the account picker — a browser already signed in personally would sail through silently', () => {
    const url = new URL(buildSigninUrl({ clientId: CLIENT, redirectUri: REDIRECT, state: 's', nonce: 'n' }));
    expect(url.searchParams.get('prompt')).toBe('select_account');
  });

  it('the authority is NOT switchable — /common cannot be reached from any input (2026-08-25)', () => {
    // The removed `allowPersonalAccounts` knob switched this to `/common`, whose only reachable effect was a
    // sign-in that succeeds and then dead-ends at admin consent. This asserts the knob cannot come back by
    // accident: no extra property on the input may move the authority.
    const sneaky = {
      clientId: CLIENT, redirectUri: REDIRECT, state: 's', nonce: 'n',
      allowPersonalAccounts: true, authority: 'common', tenant: 'common',
    } as unknown as Parameters<typeof buildSigninUrl>[0];
    expect(new URL(buildSigninUrl(sneaky)).pathname).toBe('/organizations/oauth2/v2.0/authorize');
  });

  it.each(['clientId', 'redirectUri', 'state', 'nonce'] as const)('REFUSES to build without %s', (missing) => {
    const input = { clientId: CLIENT, redirectUri: REDIRECT, state: 's', nonce: 'n', [missing]: '' };
    expect(() => buildSigninUrl(input)).toThrow(/missing|https/);
  });

  it('refuses a non-https redirect — the identity token is POSTed to it', () => {
    expect(() => buildSigninUrl({ clientId: CLIENT, redirectUri: 'http://x.example', state: 's', nonce: 'n' }))
      .toThrow(/https/);
  });
});

describe('newSigninState / newSigninNonce', () => {
  it('are long and unguessable, and differ every time', () => {
    expect(newSigninState().length).toBeGreaterThanOrEqual(40);
    expect(newSigninState()).not.toBe(newSigninState());
    expect(newSigninNonce()).not.toBe(newSigninNonce());
  });
});

describe('isPersonalAccountTenant', () => {
  it('recognises the personal-account pseudo-directory — it is not an organisation and cannot be consented to', () => {
    // Observed live 2026-08-09: a personal sign-in returns this `tid`, and admin consent for it answers
    // AADSTS9002328. Detecting it here is what lets the surface say something the customer can act on, instead of
    // sending them to a Microsoft error page.
    expect(isPersonalAccountTenant(MSA_CONSUMERS_TENANT)).toBe(true);
    expect(isPersonalAccountTenant(MSA_CONSUMERS_TENANT.toUpperCase())).toBe(true);
  });

  it('does NOT flag a real organisation', () => {
    expect(isPersonalAccountTenant('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe(false);
  });
});

describe('verifySigninState', () => {
  const good = { state: 'st-abc', id_token: 'header.payload.sig' };

  it('accepts a callback for a sign-in we started', () => {
    expect(verifySigninState(pending(), good, NOW + 1000)).toEqual({ ok: true });
  });

  it('REFUSES an unsolicited callback — a signature on a token nobody asked for proves nothing', () => {
    expect(verifySigninState(null, good, NOW)).toMatchObject({ ok: false, reason: 'state-mismatch' });
  });

  it('REFUSES a missing state', () => {
    expect(verifySigninState(pending(), { id_token: 'a.b.c' }, NOW)).toMatchObject({ reason: 'state-missing' });
  });

  it('REFUSES a state we never issued', () => {
    expect(verifySigninState(pending(), { ...good, state: 'other' }, NOW)).toMatchObject({ reason: 'state-mismatch' });
  });

  it('REFUSES a REPLAYED state', () => {
    expect(verifySigninState(pending({ consumedAt: new Date(NOW) }), good, NOW + 5)).toMatchObject({ reason: 'state-consumed' });
  });

  it('REFUSES an expired state', () => {
    expect(verifySigninState(pending(), good, NOW + SIGNIN_STATE_TTL_MS + 1)).toMatchObject({ reason: 'state-expired' });
  });

  it('treats a cancelled sign-in as an answer, not as a token to inspect', () => {
    expect(verifySigninState(pending(), { state: 'st-abc', error: 'access_denied' }, NOW))
      .toMatchObject({ reason: 'error-returned' });
  });

  it('REFUSES a callback with a valid state but NO token', () => {
    expect(verifySigninState(pending(), { state: 'st-abc' }, NOW)).toMatchObject({ reason: 'error-returned' });
  });
});

describe('sign-in can target a KNOWN directory — the door personal Microsoft accounts were shut out of', () => {
  /**
   * `/organizations` cannot LOOK UP a raw personal-account address, so Microsoft answers "we could not find an
   * account with that username" and the customer never reaches us. The barrier was never authority: an MSA that
   * signed up for Azure is the Global Administrator of the directory Microsoft created for it, and Microsoft's own
   * admin-consent guidance says to "use the tenant ID" for exactly that case.
   *
   * This does not by itself admit a FIRST-TIME personal-account customer — something still has to supply the
   * directory without asking them to read a GUID out of a portal. It removes the barrier from the step that had
   * no way around it.
   */
  const base = { clientId: '11111111-1111-1111-1111-111111111111', redirectUri: 'https://app.example/cb', state: 's'.repeat(20), nonce: 'n'.repeat(20) };

  it('defaults to /organizations when no directory is known — unchanged behaviour', () => {
    expect(buildSigninUrl(base)).toContain('/organizations/oauth2/v2.0/authorize');
  });

  it('signs in AT the directory when one is known, by GUID', () => {
    const t = '22222222-2222-2222-2222-222222222222';
    expect(buildSigninUrl({ ...base, tenantId: t })).toContain(`/${t}/oauth2/v2.0/authorize`);
  });

  it('…and by verified domain, which is what a customer can actually read off their portal', () => {
    expect(buildSigninUrl({ ...base, tenantId: 'contoso.onmicrosoft.com' }))
      .toContain('/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
  });

  it('an empty or blank tenant falls back to /organizations rather than building a broken path', () => {
    expect(buildSigninUrl({ ...base, tenantId: '' })).toContain('/organizations/');
    expect(buildSigninUrl({ ...base, tenantId: '   ' })).toContain('/organizations/');
  });

  it.each([
    ['a path escape', '../../evil'],
    ['a slash', 'contoso/evil'],
    ['a scheme', 'https://evil.example'],
    ['an encoded slash', 'contoso%2Fevil'],
    ['a query smuggle', 'contoso?x=1'],
    ['a fragment', 'contoso#x'],
    ['a backslash', 'contoso\\evil'],
    ['whitespace inside', 'con toso'],
    ['a bare word that is neither', 'organizations!'],
  ])('REFUSES %s rather than encoding it away — the value becomes a URL path segment (§5.1)', (_l, bad) => {
    expect(() => buildSigninUrl({ ...base, tenantId: bad })).toThrow(/GUID or a verified domain/);
  });

  it('never offers /common, which accepts a personal account and dead-ends at consent', () => {
    expect(buildSigninUrl(base)).not.toContain('/common/');
    expect(buildSigninUrl({ ...base, tenantId: 'contoso.onmicrosoft.com' })).not.toContain('/common/');
  });
});
