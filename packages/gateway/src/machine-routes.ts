/**
 * The §3.4 session-less machine-route matrix: these api path families authenticate with their OWN key
 * registries INSIDE the api (kid → row rebind, revocation epochs) — the gateway passes them through with the
 * RAW body preserved, NO cookie/CSRF handling, and NEVER an InternalContextV1 (a machine route receiving a
 * user context is a test-asserted failure). Kept as data so the classifier is greppable and testable.
 */
// VALUE imports from contracts go via the relative path (repo convention, see context-signer.ts — tsc compiles
// contracts into dist; a package-name value import would require() TS sources at runtime and crash the gateway).
// codex reproduced exactly that SyntaxError before this was corrected.
import { EXPRESS_GUEST_ROUTES, MACHINE_ROUTE_PREFIXES as MACHINE_ROUTE_PREFIXES_SHARED, isMachineRoutePath as isMachineRoutePathShared } from '../../contracts/src/machine-routes';
// The REAL api controller mounts (verified against the controllers, not the design's shorthand):
//   @Controller('ingest')  → /api/ingest/*   (M5 webhook ingest — per-source material over the raw body)
//   @Controller('v1/wake') → /api/v1/wake/*  (M6 wake activator — activator_keys token)
//   @Controller('agent')   → /api/agent/*    (M9.1 devbox agent — agent_keys ≤15min token)
// (The M7 Azure consent CALLBACK route does not exist yet — added here when it lands.)
// GW-2 (2026-07-26): the list itself now lives in @idlezero/contracts so the api's CSRF exemption derives from the SAME
// source. Keeping a second copy here is what let the two diverge — see the module header there.
const MACHINE_PREFIXES = MACHINE_ROUTE_PREFIXES_SHARED;

/** Api-SELF-AUTHENTICATED surfaces: the gateway forwards them WITHOUT a BFF session because the API
 *  authenticates each one itself — either @Public() (login/register/csrf/OIDC/liveness) or by its OWN legacy
 *  idlezero.sid cookie + CSRF (me · logout — the legacy, non-Keycloak session flow the SPA still restores/ends
 *  through the single edge; coexistence). The gateway adds nothing here and, as everywhere, STRIPS any inbound
 *  internal-context header.
 *  ENUMERATED EXACT PATHS, not the old blanket '/api/auth' prefix (2026-07-19 root-cause fix): the prefix
 *  pushed GET /api/auth/my-ip — session-guarded, with NO legacy-cookie consumer — through this credential-less
 *  lane, so a BFF-authenticated caller always got 401 'Authentication required' (the create-wizard symptom).
 *  my-ip now rides the USER lane, where the gateway mints the signed InternalContextV1 the api's
 *  SessionAuthGuard accepts. No prefix families (codex hardening): a future guarded route nested under /login
 *  or /oidc must not silently become public. Keep this set in lockstep with the api's routes under
 *  @Controller('auth') / @Controller('auth/oidc') — machine-routes.spec asserts both directions. */
const PUBLIC_PASSTHROUGH_EXACT = new Set([
  '/api/health',
  '/api/auth/login',
  '/api/auth/login/2fa',
  '/api/auth/csrf',
  '/api/auth/register',
  '/api/auth/me', // legacy cookie session restore (api-authenticated)
  '/api/auth/logout', // legacy cookie session end (api CSRF applies)
]);

/** A narrowly scoped Express guest has its own HttpOnly cookie/header contract inside the API.
 * Never grant a prefix: organizer/application-authenticated Express routes retain the signed user lane. */
// One list shared with the API's CSRF exemption (contracts/src/machine-routes.ts), so the two cannot diverge.
const EXPRESS_GUEST_PASSTHROUGH = EXPRESS_GUEST_ROUTES;

export function isPublicPassthrough(path: string, method?: string): boolean {
  return PUBLIC_PASSTHROUGH_EXACT.has(path) || EXPRESS_GUEST_PASSTHROUGH.has(`${method?.toUpperCase()} ${path}`);
}

export function isMachineRoute(path: string): boolean {
  // Path-segment-exact prefix match: '/api/mt/events/ingest-evil' must NOT classify as a machine route.
  // Delegates to the shared predicate — the gateway used to re-implement exact-or-child, so the LISTS could not
  // diverge but the SEMANTICS still could (codex GW2-R1-4).
  return isMachineRoutePathShared(path);
}

export const MACHINE_ROUTE_PREFIXES = MACHINE_PREFIXES;
