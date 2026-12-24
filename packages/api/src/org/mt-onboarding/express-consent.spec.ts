/**
 * §5.5 negative-security tests. This module decides whether to believe that a customer's administrator approved
 * anything, so nearly every case below asserts a REFUSAL — the previous version of this step believed a button
 * press, which is the consent-bypass `MtOnboardingService.complete` already refuses for Azure.
 */
import {
  buildConsentUrl, newConsentState, verifyConsentCallback, CONSENT_STATE_TTL_MS, type PendingConsent,
} from './express-consent';

const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CLIENT = '11111111-2222-3333-4444-555555555555';
const REDIRECT = 'https://api-local.spotcontrol.example/api/mt/express/consent-callback';
const NOW = 1_770_000_000_000;

const pending = (over: Partial<PendingConsent> = {}): PendingConsent => ({
  state: 'st-abc', expectedTenantId: TENANT, issuedAtMs: NOW, consumedAt: null, ...over,
});

describe('buildConsentUrl', () => {
  it('produces a tenant-scoped admin-consent URL carrying client id, redirect and state', () => {
    const url = new URL(buildConsentUrl({ tenantId: TENANT, clientId: CLIENT, redirectUri: REDIRECT, state: 'st-abc' }));
    expect(url.host).toBe('login.microsoftonline.com');
    expect(url.pathname).toBe(`/${TENANT}/v2.0/adminconsent`);
    expect(url.searchParams.get('client_id')).toBe(CLIENT);
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('state')).toBe('st-abc');
    // REQUIRED by the v2.0 endpoint — live Entra refused to render the consent screen without it
    // (AADSTS900144, 2026-08-09), so its presence is pinned rather than assumed.
    expect(url.searchParams.get('scope')).toBe('https://management.azure.com/.default');
  });

  it('always carries a scope — the v2.0 endpoint refuses outright without one', () => {
    for (const tenantId of [TENANT, null]) {
      const url = new URL(buildConsentUrl({ tenantId, clientId: CLIENT, redirectUri: REDIRECT, state: 's' }));
      expect(url.searchParams.get('scope')).toBeTruthy();
    }
  });

  it.each(['clientId', 'redirectUri', 'state'] as const)('REFUSES to build without %s', (missing) => {
    // A half-formed consent link does not fail politely at Microsoft — it lands the customer on an error page with
    // our name on it, and the product looks broken rather than unconfigured. (The existing bind flow emits a URL
    // with neither client_id nor redirect_uri, which is why it could never have completed.)
    const input = { tenantId: TENANT, clientId: CLIENT, redirectUri: REDIRECT, state: 'st-abc', [missing]: '' };
    expect(() => buildConsentUrl(input)).toThrow(/missing|GUID|https/);
  });

  it('refuses a non-https redirect — the state would ride an unencrypted hop', () => {
    expect(() => buildConsentUrl({ tenantId: TENANT, clientId: CLIENT, redirectUri: 'http://x.example', state: 's' }))
      .toThrow(/https/);
  });

  it('names NO directory by default — a URL that names one works for exactly one customer', () => {
    // The multi-tenant invariant: every customer has a different directory, so the product may never bake one in.
    const url = new URL(buildConsentUrl({ tenantId: null, clientId: CLIENT, redirectUri: REDIRECT, state: 's' }));
    expect(url.pathname).toBe('/organizations/v2.0/adminconsent');
  });

  it('NEVER uses /common or /consumers — Entra refuses them outright on admin consent', () => {
    // AADSTS9002328, measured 2026-08-09. A previous version reasoned its way to `common` because it accepts more
    // identity types; Microsoft's rule is simply different, and this pins it so the reasoning cannot come back.
    const url = buildConsentUrl({ tenantId: null, clientId: CLIENT, redirectUri: REDIRECT, state: 's' });
    expect(url).not.toContain('/common/');
    expect(url).not.toContain('/consumers/');
  });

  it('accepts a verified DOMAIN as the directory, not only a GUID — Microsoft allows both', () => {
    const url = new URL(buildConsentUrl({ tenantId: 'contoso.onmicrosoft.com', clientId: CLIENT, redirectUri: REDIRECT, state: 's' }));
    expect(url.pathname).toBe('/contoso.onmicrosoft.com/v2.0/adminconsent');
  });

  it.each(['../evil', 'a/b', 'http://x', '..', 'has space'])('refuses %s — it becomes a URL path segment', (bad) => {
    expect(() => buildConsentUrl({ tenantId: bad, clientId: CLIENT, redirectUri: REDIRECT, state: 's' }))
      .toThrow(/GUID or a verified domain/);
  });
});

describe('newConsentState', () => {
  it('is long and unguessable — it is the only thing binding a callback to a request we made', () => {
    const a = newConsentState();
    expect(a.length).toBeGreaterThanOrEqual(40);
    expect(a).not.toBe(newConsentState());
  });
});

describe('verifyConsentCallback', () => {
  const good = { state: 'st-abc', admin_consent: 'True', tenant: TENANT };

  it('accepts a callback that matches the request we issued', () => {
    // A PINNED directory needs no confirmation — we already knew which one it had to be.
    expect(verifyConsentCallback(pending(), good, NOW + 1000))
      .toEqual({ ok: true, tenantId: TENANT, needsTenantConfirmation: false });
  });

  it('REFUSES a callback with no state — nobody may invoke this and claim a consent', () => {
    expect(verifyConsentCallback(pending(), { admin_consent: 'True', tenant: TENANT }, NOW))
      .toMatchObject({ ok: false, reason: 'state-missing' });
  });

  it('REFUSES a state we never issued', () => {
    expect(verifyConsentCallback(pending(), { ...good, state: 'st-other' }, NOW))
      .toMatchObject({ ok: false, reason: 'state-mismatch' });
  });

  it('REFUSES when there is no pending request at all', () => {
    expect(verifyConsentCallback(null, good, NOW)).toMatchObject({ ok: false, reason: 'state-mismatch' });
  });

  it('REFUSES a REPLAYED state — single use', () => {
    expect(verifyConsentCallback(pending({ consumedAt: new Date(NOW) }), good, NOW + 10))
      .toMatchObject({ ok: false, reason: 'state-consumed' });
  });

  it('REFUSES an expired state', () => {
    expect(verifyConsentCallback(pending(), good, NOW + CONSENT_STATE_TTL_MS + 1))
      .toMatchObject({ ok: false, reason: 'state-expired' });
  });

  it('reads a DECLINE as a decline, not as an error — and never as success', () => {
    // Entra returns to the same URL when the administrator says no. Treating any arrival as approval would turn a
    // refusal into a connection.
    const v = verifyConsentCallback(pending(), { state: 'st-abc', error: 'access_denied' }, NOW);
    expect(v).toMatchObject({ ok: false, reason: 'declined', declined: true });
  });

  it.each(['False', 'false', '', 'TRUE-ish', undefined])('only an explicit true is consent (admin_consent=%s)', (v) => {
    expect(verifyConsentCallback(pending(), { state: 'st-abc', admin_consent: v as string, tenant: TENANT }, NOW).ok)
      .toBe(false);
  });

  it('with NO pinned directory the reported one is accepted but FLAGGED for confirmation', () => {
    const v = verifyConsentCallback(pending({ expectedTenantId: null }), good, NOW);
    expect(v).toMatchObject({ ok: true, tenantId: TENANT, needsTenantConfirmation: true });
  });

  it('a MISSING tenant on the callback is still refused — we would have nothing to confirm', () => {
    expect(verifyConsentCallback(pending({ expectedTenantId: null }), { state: 'st-abc', admin_consent: 'True' }, NOW))
      .toMatchObject({ ok: false, reason: 'tenant-missing' });
  });

  it('REFUSES a consent granted in a DIFFERENT directory — the anti-substitution check', () => {
    // A real consent, for the wrong customer. Without this it would be accepted as this attempt's.
    expect(verifyConsentCallback(pending(), { ...good, tenant: '99999999-9999-9999-9999-999999999999' }, NOW))
      .toMatchObject({ ok: false, reason: 'tenant-mismatch' });
  });

  it('accepts a tenant that differs only in CASE — Azure does not preserve GUID casing', () => {
    expect(verifyConsentCallback(pending(), { ...good, tenant: TENANT.toUpperCase() }, NOW).ok).toBe(true);
  });

  it('checks STATE before anything else — the rest of the query string is a stranger\'s input', () => {
    // With a bad state, a mismatched tenant must still report the STATE problem: nothing else has been established
    // as ours yet, so reasoning about it would be reasoning about attacker-supplied data.
    const v = verifyConsentCallback(pending(), { state: 'wrong', admin_consent: 'True', tenant: 'someone-else' }, NOW);
    expect(v).toMatchObject({ reason: 'state-mismatch' });
  });
});
