/**
 * Cookies from before the rename (OSS-P2-005, wave 3). Nothing reads them any more, so a browser that still holds
 * them carries dead session and CSRF values on every request. They are removed when a person signs in or signs out;
 * signing in again once after the update is accepted (plan, part A step 4). This list is the ONLY place that knows
 * the old names.
 */
const RETIRED_COOKIE_BASE_NAMES = ['spot.sid', 'spot.csrf', 'spot.gw.sid', 'spot.gw.csrf'] as const;

/** Every old name: plain (development) and with the `__Host-` prefix (production). */
export const RETIRED_COOKIE_NAMES: readonly string[] = RETIRED_COOKIE_BASE_NAMES.flatMap((n) => [n, `__Host-${n}`]);

interface ClearingResponse { clearCookie(name: string, options?: Record<string, unknown>): unknown }
interface CookieRequest { headers: { cookie?: string | string[] | undefined }; path: string }

/** The old cookies this request carries. Names only: a value is never read, kept or logged. */
export function retiredCookiesIn(cookieHeader: string | string[] | undefined): string[] {
  const header = Array.isArray(cookieHeader) ? cookieHeader.join(';') : cookieHeader ?? '';
  const present = new Set(header.split(';').map((pair) => pair.split('=', 1)[0]!.trim()));
  return RETIRED_COOKIE_NAMES.filter((name) => present.has(name));
}

/**
 * Removes the old cookies the request carries. All of them were set host-only on path `/`; a `__Host-` cookie is
 * only accepted (also for removal) with Secure, so that prefix decides the flag, not the running mode.
 */
export function clearRetiredCookies(cookieHeader: string | string[] | undefined, res: ClearingResponse): string[] {
  const names = retiredCookiesIn(cookieHeader);
  for (const name of names) res.clearCookie(name, { path: '/', httpOnly: true, sameSite: 'lax', secure: name.startsWith('__Host-') });
  return names;
}

/**
 * Middleware: on the given sign-in and sign-out paths, remove the old cookies before the handler runs. It does not
 * wait for the sign-in to succeed, because the old cookies have no function either way.
 */
export function clearRetiredCookiesOn(paths: RegExp) {
  return (req: CookieRequest, res: ClearingResponse, next: () => void): void => {
    if (paths.test(req.path)) clearRetiredCookies(req.headers.cookie, res);
    next();
  };
}
