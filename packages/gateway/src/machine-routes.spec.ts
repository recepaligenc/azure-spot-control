import { isMachineRoute, isPublicPassthrough } from './machine-routes';

describe('machine-route classifier (§3.4)', () => {
  it.each([
    ['POST', '/api/mt/express/handoff/redeem'], ['GET', '/api/mt/express/handoff/session'],
    ['POST', '/api/mt/express/handoff/discover'], ['POST', '/api/mt/express/handoff/scope'],
    ['POST', '/api/mt/express/handoff/grant'], ['GET', '/api/mt/express/handoff/code-callback'],
    ['POST', '/api/mt/express/handoff/authorize'],
  ])('forwards only the exact Express guest method and path: %s %s', (method, path) => {
    expect(isPublicPassthrough(path, method)).toBe(true);
    expect(isPublicPassthrough(path, method === 'GET' ? 'POST' : 'GET')).toBe(false);
    expect(isPublicPassthrough(path + '/extra', method)).toBe(false);
    expect(isPublicPassthrough(path + '-evil', method)).toBe(false);
    expect(isPublicPassthrough(path)).toBe(false);
    expect(isMachineRoute(path)).toBe(false);
  });
  it.each(['/api/mt/express', '/api/mt/express/handoff', '/api/mt/azure-interactive/callback'])('%s remains application-authenticated', path => {
    expect(isPublicPassthrough(path, 'GET')).toBe(false);
    expect(isPublicPassthrough(path, 'POST')).toBe(false);
  });
  it.each([
    '/api/ingest/src1',
    '/api/v1/wake',
    '/api/v1/wake/host1',
    '/api/agent/report',
    '/api/ingest', // exact prefix itself
  ])('classifies %s as machine', (p) => {
    expect(isMachineRoute(p)).toBe(true);
  });

  it.each([
    '/api/mt/vms',
    '/api/auth/login',
    '/api/v1', // parent of the family is NOT machine
    '/api/ingest-evil', // segment-exact: a crafted sibling must not ride the machine lane
    '/api/agentx',
    '/session/me',
  ])('classifies %s as user traffic', (p) => {
    expect(isMachineRoute(p)).toBe(false);
  });

  it('the Stripe webhook is a machine route (raw-body signature)', () => {
    expect(isMachineRoute('/api/billing/webhook')).toBe(true);
  });

  it.each([
    '/api/health',
    '/api/auth/login',
    '/api/auth/login/2fa',
    '/api/auth/csrf',
    '/api/auth/register',
          // LEGACY-SESSION surfaces (cookie-auth'd + CSRF'd by the API itself, NOT @Public): they stay on the
    // passthrough lane so the legacy (non-Keycloak) login flow keeps working through the edge — the SPA
    // restores a legacy session via GET /me and ends it via POST /logout with the api's idlezero.sid cookie
    // (codex round-1 blocking finding: forcing these onto the BFF user lane broke that coexistence).
    '/api/auth/me',
    '/api/auth/logout',
  ])('api-self-authenticated surface %s passes through WITHOUT a BFF session', (p) =>
    expect(isPublicPassthrough(p)).toBe(true),
  );
  it.each(['/api/mt/vms', '/api/healthz', '/api/authx', '/api/auth/oidc/start', '/api/auth/oidc/status', '/api/auth/oidc/callback', '/api/mt/express/oauth/code-callback', '/api/mt/express/oauth/consent-callback', '/api/mt/express/oauth/signin-callback'])('%s is NOT public passthrough', (p) =>
    expect(isPublicPassthrough(p)).toBe(false),
  );
  // Regression (2026-07-19): the blanket '/api/auth' prefix sent GET /api/auth/my-ip through the public lane
  // with no credential the api could use — a BFF-authenticated create wizard always 401ed. my-ip has NO legacy
  // consumer that needs the cookie passthrough (the SPA falls back to a browser-side lookup), so it rides the
  // USER lane where the gateway mints an InternalContextV1.
  it('session-guarded /api/auth/my-ip is NOT public passthrough (rides the user lane)', () =>
    expect(isPublicPassthrough('/api/auth/my-ip')).toBe(false));
  // EXACT-path classification (codex hardening): no prefix families — a future guarded route nested under
  // /login or /oidc must NOT silently become public.
  it('crafted siblings/descendants of the public surfaces stay OFF the public lane (exact match)', () => {
    expect(isPublicPassthrough('/api/auth/loginx')).toBe(false);
    expect(isPublicPassthrough('/api/auth/login/extra')).toBe(false);
    expect(isPublicPassthrough('/api/auth/oidcx')).toBe(false);
    expect(isPublicPassthrough('/api/auth/oidc/future-admin')).toBe(false);
    expect(isPublicPassthrough('/api/auth/me/sub')).toBe(false);
  });
});
