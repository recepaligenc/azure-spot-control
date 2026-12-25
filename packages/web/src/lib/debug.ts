/**
 * The app's ONE debug switch (global rule: every development ships one, OFF by default).
 *
 * On when either is set:
 *  - `localStorage['idlezero.debug'] === '1'` — flip it in the browser console of a running app, no rebuild needed;
 *  - `VITE_DEBUG=1` at build time — for a dev server or a local container started with it.
 *
 * Every line goes through `debugLog`, so the format is one shape everywhere: `[spot] <ISO time> <event> <json>`.
 * Callers log ids and names of what happened (views, sections, cloud), never tokens, secrets or response bodies.
 */
const STORAGE_KEY = 'idlezero.debug';

export function isDebug(): boolean {
  if (import.meta.env.VITE_DEBUG === '1') return true;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    // Storage can be unavailable (privacy mode, blocked site data). The switch then reads OFF — its default.
    return false;
  }
}

export function debugLog(event: string, data?: Record<string, unknown>): void {
  if (!isDebug()) return;
  console.debug(`[spot] ${new Date().toISOString()} ${event} ${JSON.stringify(data ?? {})}`);
}
