import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { AzureInteractiveOAuthController } from './azure-interactive-connect.controller';
import type { AzureInteractiveConnectService } from './azure-interactive-connect.service';

/**
 * THE MICROSOFT RETURN SAYS WHAT WENT WRONG (finding `interactive-first-discovery-failure-strands-the-customer`).
 *
 * Every failure used to redirect with `azure_connection=failed`, so a refusal, a wrong-browser return and a broken
 * network were the same word on screen. The outcome is now chosen from a FIXED set — and that set is what this
 * pins, including that an exception's own text never reaches the redirect (§5.1: a message is provider- and
 * attacker-influenced; putting it in a URL would let a stranger write on our screen).
 */
const ORIGIN = 'https://app.test';
const redirectOf = async (thrown: Error | null, next?: Awaited<ReturnType<AzureInteractiveConnectService['callback']>>) => {
  const connections = { callback: jest.fn(async () => { if (thrown) throw thrown; return next; }) } as unknown as AzureInteractiveConnectService;
  const ctrl = new AzureInteractiveOAuthController(connections);
  const headers: Record<string, string> = {};
  let redirected = '';
  const res = { setHeader: (k: string, v: string) => { headers[k] = v; }, redirect: (u: string) => { redirected = u; } };
  await ctrl.callback({ userId: 'u1', orgId: 'o1' } as never, { sessionID: 's1' } as never, res as never, 'state-value', 'code-value');
  return { redirected, headers };
};

describe('the interactive callback reports a SPECIFIC outcome', () => {
  beforeAll(() => { process.env.AZURE_INTERACTIVE_WEB_ORIGIN = ORIGIN; });
  afterAll(() => { delete process.env.AZURE_INTERACTIVE_WEB_ORIGIN; });

  it('success → connected', async () => {
    expect((await redirectOf(null)).redirected).toBe(`${ORIGIN}/accounts?azure_connection=connected`);
  });
  it('returns the exact server-created connection ID for concurrent-tab callback selection', async () => {
    const id = 'a'.repeat(48);
    expect((await redirectOf(null, { connectionId: id })).redirected).toBe(`${ORIGIN}/accounts?azure_connection=connected&azure_connection_id=${id}`);
  });
  it('never reflects a malformed connection ID from an unexpected service result', async () => {
    expect((await redirectOf(null, { connectionId: '&redirect=https://evil.test' })).redirected).toBe(`${ORIGIN}/accounts?azure_connection=connected`);
  });

  it('identity discovery redirects to the server-generated Azure authorization without reporting connected', async () => {
    const authorizeUrl = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/authorize?state=fresh';
    const result = await redirectOf(null, { authorizeUrl });
    expect(result.redirected).toBe(authorizeUrl);
    expect(result.headers['Cache-Control']).toBe('no-store');
    expect(result.headers['Referrer-Policy']).toBe('no-referrer');
  });
  it('consumer identity returns a fixed directory-needed outcome without identity tokens', async () => {
    expect((await redirectOf(null, { outcome: 'directory-required' })).redirected).toBe(`${ORIGIN}/accounts?azure_connection=directory-required`);
  });
  it('directory choices redirect with the exact opaque pending id, never a connection id', async () => {
    const discoveryId = 'd'.repeat(48);
    expect((await redirectOf(null, { outcome: 'directory-selection-required', discoveryId })).redirected)
      .toBe(`${ORIGIN}/accounts?azure_connection=directory-selection-required&azure_discovery_id=${discoveryId}`);
    expect((await redirectOf(null, { outcome: 'directory-selection-required', discoveryId: '&secret=hidden' })).redirected)
      .toBe(`${ORIGIN}/accounts?azure_connection=directory-selection-required`);
  });
  it.each(['discovery-empty', 'discovery-failed'] as const)('reports terminal %s without claiming a connection or retrying OAuth', async outcome => {
    expect((await redirectOf(null, { outcome })).redirected).toBe(`${ORIGIN}/accounts?azure_connection=${outcome}`);
  });

  it('a wrong-browser return is its OWN outcome, not a generic failure', async () => {
    const e = new ForbiddenException('This Microsoft return does not belong to this browser session');
    expect((await redirectOf(e)).redirected).toContain('azure_connection=browser');
  });

  it('a cancelled or expired attempt is its own outcome', async () => {
    const e = new ForbiddenException('This connection was cancelled or expired');
    expect((await redirectOf(e)).redirected).toContain('azure_connection=expired');
  });

  it('any other 403 reads as refused — the customer is told to try another directory', async () => {
    const e = new ForbiddenException('Microsoft returned a different directory');
    expect((await redirectOf(e)).redirected).toContain('azure_connection=refused');
  });

  it('everything else stays the generic failure', async () => {
    expect((await redirectOf(new ServiceUnavailableException('capacity'))).redirected).toContain('azure_connection=failed');
    expect((await redirectOf(new Error('socket hang up'))).redirected).toContain('azure_connection=failed');
  });

  it('the exception TEXT never reaches the redirect, however hostile', async () => {
    const e = new Error('<script>alert(1)</script> https://evil.test');
    const { redirected } = await redirectOf(e);
    expect(redirected).toBe(`${ORIGIN}/accounts?azure_connection=failed`);
    expect(redirected).not.toMatch(/script|evil/i);
  });

  it('the response stays uncached and referrer-free whatever the outcome', async () => {
    const { headers } = await redirectOf(new ForbiddenException('nope'));
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
  });
});

/** ROUND-10 REVIEW — a reauth-coded refusal is an EXPIRY, and a missing attempt is not a browser mismatch. */
describe('round-10 corrections to the outcome', () => {
  beforeAll(() => { process.env.AZURE_INTERACTIVE_WEB_ORIGIN = ORIGIN; });
  afterAll(() => { delete process.env.AZURE_INTERACTIVE_WEB_ORIGIN; });

  it('a 403 carrying azure-reauth-required is EXPIRED, not refused', async () => {
    const e = new ForbiddenException({ code: 'azure-reauth-required', message: 'Microsoft authorization expired; reconnect' });
    expect((await redirectOf(e)).redirected).toContain('azure_connection=expired');
  });

  it('a connection removed during callback completion reports ended authorization, not denied Azure access', async () => {
    const e = new ForbiddenException({ code: 'azure-connection-unavailable', message: 'Reconnect Microsoft for this session and workspace' });
    expect((await redirectOf(e)).redirected).toContain('azure_connection=expired');
  });
  it('does not classify a server failure as a disappeared authorization merely from its code', async () => {
    const e = new ServiceUnavailableException({ code: 'azure-connection-unavailable', message: 'Service unavailable' });
    expect((await redirectOf(e)).redirected).toContain('azure_connection=failed');
  });

  it('the new "expired or was already used" wording maps to expired, not to browser', async () => {
    const e = new ForbiddenException('This Microsoft sign-in expired or was already used; start it again');
    const { redirected } = await redirectOf(e);
    expect(redirected).toContain('azure_connection=expired');
    expect(redirected).not.toContain('browser');
  });
});
