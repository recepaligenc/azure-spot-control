/**
 * The canonical SESSION-LESS MACHINE-ROUTE families — the ONE list, shared by the gateway and the api.
 *
 * WHY THIS IS SHARED (GW-2, 2026-07-26). The same knowledge — "which api paths are session-less external POSTs that
 * authenticate with their OWN material" — existed in TWO places that had to agree and did not:
 *  - the gateway's classifier (`gateway/src/machine-routes.ts`), which forwards them without a BFF session; and
 *  - the api's CSRF exemption predicate (`api/src/app.setup.ts`), which listed only the Stripe webhook and
 *    `/api/ingest/*`.
 * So `POST /api/v1/wake` and `POST /api/agent/token` were classified as machine routes by the gateway — and then
 * 403'd by the api's browser CSRF middleware before their own token check could run, because a machine client
 * cannot hold the double-submit cookie. Nothing exercised those two routes, so the divergence was invisible.
 *
 * Adding two more strings to the api's list would have fixed the symptom and left the duplication. This module is
 * the root-cause fix: one list, both consumers derive from it, and a parity test fails if a consumer stops using it.
 *
 * MEMBERSHIP RULE — a family belongs here only if it is BOTH:
 *  (a) session-less (no cookie for CSRF to protect), and
 *  (b) authenticated by its own per-request material over the raw body (Stripe signature · per-source ingest
 *      authMode · activator token · agent token).
 * CSRF adds nothing to such a route and would only refuse a legitimate caller before its real verdict. It is NOT a
 * place to park a route that is merely inconvenient to send a token with.
 */
export const MACHINE_ROUTE_PREFIXES = [
  '/api/ingest', // M5 lifecycle-event ingest — per-source authMode material (Entra JWT / static secret / relay HMAC)
  '/api/v1/wake', // M6 activator ingress — activator_keys token
  '/api/agent', // M9.1 devbox agent — agent_keys ≤15min token
  '/api/billing/webhook', // Stripe — signature over the RAW body (must never be re-parsed/buffered differently)
] as const;

export type MachineRoutePrefix = (typeof MACHINE_ROUTE_PREFIXES)[number];

/**
 * Exact-or-child match. `path === p || path.startsWith(p + '/')` deliberately — a bare `startsWith(p)` would also
 * match a DIFFERENT family whose name merely begins the same way (`/api/agents/...` is not `/api/agent`), silently
 * granting it a CSRF exemption it was never assessed for.
 */
export function isMachineRoutePath(path: string): boolean {
  return MACHINE_ROUTE_PREFIXES.some((p) => path === p || path.startsWith(p + '/'));
}

/**
 * The Express second-administrator routes ("METHOD /path", exact — never a prefix). They are not application-
 * authenticated: their own HttpOnly cookie, browser origin and custom mutation header are checked inside the API.
 *
 * ONE list for the API's CSRF exemption (app.setup.ts) AND the gateway's passthrough (gateway machine-routes.ts).
 * It used to be two hand-kept copies, and adding a route to one of them produced a 403 at the other (2026-10-04).
 */
export const EXPRESS_GUEST_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/mt/express/handoff/redeem',
  'GET /api/mt/express/handoff/session',
  'POST /api/mt/express/handoff/discover',
  'POST /api/mt/express/handoff/scope',
  'POST /api/mt/express/handoff/grant',
  'GET /api/mt/express/handoff/code-callback',
  'POST /api/mt/express/handoff/authorize',
]);
