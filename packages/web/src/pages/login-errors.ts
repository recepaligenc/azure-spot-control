/**
 * What the sign-in screen tells a person when a sign-in attempt fails (UI-F-003).
 *
 * Three failures used to read the same ("Sign-in failed"), so a locked-out person kept retrying and a person facing a
 * stopped backend assumed they had mistyped. Each now says what happened and what to do:
 * - 401 → wrong username or password;
 * - 429 → locked out for N minutes (the API sends `retryAfterSec`, packages/api/src/auth/auth.controller.ts);
 * - 5xx, or no answer at all (fetch rejects with a TypeError before any status exists) → the service is unreachable,
 *   which is not the person's fault and is not fixed by retyping the password.
 * Any other status keeps the server's own message. The status is read STRUCTURALLY, not with `instanceof ApiError`,
 * for the same reason as auth.tsx's logout: a duplicated class must not turn a 429 into "unreachable".
 */
export function signInErrorMessage(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== 'number') return SERVICE_UNREACHABLE;
  if (status === 401) return 'Invalid credentials';
  if (status === 429) return lockoutMessage((err as { retryAfterSec?: unknown }).retryAfterSec);
  if (status >= 500) return SERVICE_UNREACHABLE;
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && message.trim() ? message : 'Sign-in failed';
}

export const SERVICE_UNREACHABLE = 'The sign-in service is not reachable right now. Your details were not checked — try again in a moment.';

function lockoutMessage(retryAfterSec: unknown): string {
  if (typeof retryAfterSec !== 'number' || !Number.isFinite(retryAfterSec) || retryAfterSec <= 0) {
    return 'Too many attempts — sign-in is paused for a while. Try again later.';
  }
  const minutes = Math.ceil(retryAfterSec / 60);
  return `Too many attempts — try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}
