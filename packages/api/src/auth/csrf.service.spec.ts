import type { Request, Response } from 'express';
import { CsrfService } from './csrf.service';

// Isolated unit guard for the token-ISSUING contract. Does NOT import AppModule, so it is unaffected by
// unrelated compile breakage elsewhere in the graph.
//
// Root cause of the "invalid csrf token" login lock-out: GET /auth/csrf issued tokens with csrf-csrf's
// DEFAULT (overwrite=false, validateOnReuse=TRUE), which THROWS invalidCsrfTokenError when the request
// carries a cookie that no longer validates (secret rotation / corrupt value) — WITHOUT re-issuing a cookie.
// The SPA can then never self-heal and every mutation 403s until cookies are cleared by hand.
//
// The fix issues with (overwrite=false, validateOnReuse=false): a VALID existing token is REUSED (no
// per-GET cookie churn that would race multi-tab mutations), while an INVALID/stale cookie falls through to
// a FRESH pair instead of throwing (self-heal).

const COOKIE = 'idlezero.csrf'; // non-prod name (isProd=false)

function fakeRes(): { res: Response; setCookie: jest.Mock } {
  const setCookie = jest.fn();
  const res = { cookie: setCookie } as unknown as Response;
  return { res, setCookie };
}
function fakeReq(cookies: Record<string, string> = {}): Request {
  return { cookies, headers: {} } as unknown as Request;
}
/** The `${token}|${hash}` value the service wrote to the cookie on its most recent generateToken call. */
function issuedCookie(setCookie: jest.Mock): string {
  return setCookie.mock.calls.at(-1)![1] as string;
}

describe('CsrfService (token-issuing contract)', () => {
  // Snapshot the three env vars the service reads so this spec can't pollute later suites (codex).
  const snap = {
    SESSION_SECRET: process.env.SESSION_SECRET,
    CSRF_SECRET: process.env.CSRF_SECRET,
    NODE_ENV: process.env.NODE_ENV,
  };
  const setEnv = (k: keyof typeof snap, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };

  beforeAll(() => {
    process.env.SESSION_SECRET = 'unit-test-session-secret-at-least-32-characters-long';
    delete process.env.CSRF_SECRET; // secret = SESSION_SECRET
    delete process.env.NODE_ENV; // non-prod cookie name/flags
  });
  afterAll(() => {
    (Object.keys(snap) as (keyof typeof snap)[]).forEach((k) => setEnv(k, snap[k]));
  });

  it('mints a token + sets the cookie on a fresh request (no prior cookie)', () => {
    const { res, setCookie } = fakeRes();
    const token = new CsrfService().generateToken(fakeReq(), res);
    expect(token).toBeTruthy();
    expect(setCookie).toHaveBeenCalledTimes(1);
    expect(setCookie.mock.calls[0][0]).toBe(COOKIE);
    expect(issuedCookie(setCookie)).toBe(`${token}|${issuedCookie(setCookie).split('|')[1]}`); // cookie is `${token}|${hash}`
  });

  it('RE-ISSUES a fresh token instead of throwing when the request carries a STALE/invalid cookie (self-heal)', () => {
    const { res, setCookie } = fakeRes();
    const stale = 'stale-token|deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    let token = '';
    expect(() => {
      token = new CsrfService().generateToken(fakeReq({ [COOKIE]: stale }), res);
    }).not.toThrow(); // the DEFAULT validateOnReuse=true THREW here — the bug
    expect(token).toBeTruthy();
    expect(token).not.toBe('stale-token');
    expect(setCookie).toHaveBeenCalledTimes(1); // a FRESH cookie heals the stale one
  });

  it('REUSES a valid existing token (no per-GET churn — multi-tab safe)', () => {
    // Regression against the naive `overwrite=true` fix, which would rotate the cookie on every GET and
    // invalidate a token already in use by another tab. With overwrite=false a valid cookie is reused.
    const svc = new CsrfService();
    const first = fakeRes();
    const token1 = svc.generateToken(fakeReq(), first.res);
    const validCookie = issuedCookie(first.setCookie);

    const second = fakeRes();
    const token2 = svc.generateToken(fakeReq({ [COOKIE]: validCookie }), second.res);
    expect(token2).toBe(token1); // SAME token — the first tab's token stays valid
    expect(issuedCookie(second.setCookie)).toBe(validCookie);
  });

  it('the issued token validates via the protection middleware (double-submit still holds)', () => {
    const svc = new CsrfService();
    const { res, setCookie } = fakeRes();
    const token = svc.generateToken(fakeReq({ [COOKIE]: 'stale|bad' }), res);
    const cookieValue = issuedCookie(setCookie);
    const req = { method: 'POST', cookies: { [COOKIE]: cookieValue }, headers: { 'x-csrf-token': token } } as unknown as Request;
    const next = jest.fn();
    svc.protection(req, fakeRes().res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeUndefined(); // next() with NO error → CSRF accepted
  });

  it('rejects a mutating request whose header token does NOT match the cookie (negative)', () => {
    const svc = new CsrfService();
    const { res, setCookie } = fakeRes();
    const token = svc.generateToken(fakeReq(), res);
    const cookieValue = issuedCookie(setCookie);
    const req = { method: 'POST', cookies: { [COOKIE]: cookieValue }, headers: { 'x-csrf-token': `${token}tampered` } } as unknown as Request;
    const next = jest.fn();
    svc.protection(req, fakeRes().res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeDefined(); // next(err) → rejected
  });
});
