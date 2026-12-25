// GW1 — the API-GATEWAY ↔ api INTERNAL CONTEXT contract (design/ARCH-GATEWAY-KEYCLOAK.md §3.3) + the gateway BFF
// session shapes the web app reads. The ONE definition both @idlezero/gateway (issuer) and @idlezero/api (verifier) agree
// on — neither imports the other (global §4.0 bidirectional isolation via this shared, dependency-light module).
// Type-only + header/claim-name constants; NO runtime code, NO secrets in any shape.
//
// Build authority: design/ARCH-GATEWAY-KEYCLOAK.md (owner-approved 2026-07-07, GATE B_gatewayKeycloak) — §3.3
// InternalContextV1 claims, §3.1 BFF session, §3.2 (iss,sub) identity keying. All shapes versioned (`v: 1`).

/** The request header the gateway forwards its signed context in. The EDGE and the GATEWAY both STRIP this header
 *  from every INBOUND external request (spoof defense, §3.3) — only the gateway itself may set it. */
export const INTERNAL_CONTEXT_HEADER = 'x-idlezero-internal-context' as const;

/** JWS `iss`/`aud` pins for the internal context token (exact-match verified, never a prefix). */
export const INTERNAL_CONTEXT_ISS = 'idlezero-gateway' as const;
export const INTERNAL_CONTEXT_AUD = 'idlezero-api' as const;

/** Max lifetime of one internal context token — it is PER-REQUEST (method+path bound), never a reusable bearer. */
export const INTERNAL_CONTEXT_TTL_S = 60 as const;

/**
 * The external identity key — `(iss, sub)` ALWAYS travel together (§3.2: a bare `sub` is only unique within one
 * issuer/realm; memberships, sessions and audit actors key on the pair, mirroring the Entra `(tid, oid)` rule).
 */
export interface IdpIdentityV1 {
  /** The OIDC issuer URL of the token that authenticated this user (exact `iss` claim). */
  iss: string;
  /** The issuer-scoped stable subject id. */
  sub: string;
}

/** How strongly the user authenticated at the IdP — mapped from `acr`/AMR by the gateway. When the deployment's
 *  2FA policy is ON, the gateway REFUSES to mint a context below `pwd+2fa` (§4a fail-closed). */
export type AuthStrengthV1 = 'pwd' | 'pwd+2fa';

/**
 * The claim set of the SIGNED internal context JWS (ES256) the gateway forwards to the api on every proxied,
 * user-authenticated request (§3.3). Standard JWT claims (`iss`,`aud`,`iat`,`nbf`,`exp`,`jti`) ride alongside and
 * are verified by the JWS layer; this interface names the spot-specific payload. The api trusts ONLY a verified
 * token — a request with a missing/invalid context on a gateway-authenticated route fails closed (401).
 * Session-less machine routes (webhook/activator/agent/onboarding-callback) NEVER carry this token (§3.4).
 */
export interface InternalContextClaimsV1 {
  v: 1;
  /** Gateway-generated digest of the BFF session; signed, never supplied by the browser. */
  sessionBinding?: string;
  /** The PLATFORM user id (the internal key memberships/audit use today; mapped from `idp` via the identity link). */
  userId: string;
  /** The external identity that authenticated (§3.2 — kept alongside the platform id for audit + re-keying). */
  idp: IdpIdentityV1;
  /** The gateway-RESOLVED active org (validated against membership/closure/suspension/IP — never client-trusted). */
  orgId: string;
  /** The user's role IN that org (the active membership's role, resolved live from Mongo — never from IdP claims). */
  role: string;
  /** The org-id subtree the active org may read across (closure-table result at resolution time). */
  subtreeIds: string[];
  /** Resolution-time org status — always 'active' on a minted token (a suspended org never mints). */
  orgStatus: 'active';
  /** IdP authentication strength (§4a). */
  authStrength: AuthStrengthV1;
  /** Correlation id threaded edge → gateway → api → worker/events (§3.7). */
  corrId: string;
  /** Bound HTTP method of the ONE request this token authorizes (upper-case). */
  m: string;
  /** Bound path (the api-facing path, query excluded) of the one request this token authorizes. */
  p: string;
  /** Hex SHA-256 of the raw request body — REQUIRED on mutating methods, absent on GET/HEAD (§3.3). */
  bh?: string;
}

/** GET /session/me — the BFF's "who am I" the SPA renders from (non-secret; no tokens ever cross to the browser). */
export interface SessionMeV1 {
  v: 1;
  userId: string;
  idp: IdpIdentityV1;
  /** Display/contact fields from the verified ID token — metadata only, NEVER a join/authz key
   *  (the join key is (iss,sub)→userId). `username` is Keycloak's `preferred_username`, a human handle
   *  the UI shows instead of the opaque userId; it is mutable, so it must stay display-only. */
  email?: string;
  displayName?: string;
  username?: string;
  /** The currently active org + role, when one is resolved (mirrors today's session/org semantics). */
  activeOrgId?: string;
  role?: string;
  authStrength: AuthStrengthV1;
}

/** GET /session/csrf — double-submit token for cookie-authenticated mutating routes (§3.1; `/session/callback`
 *  is exempt by design — it is protected by single-use `state` + `nonce` + PKCE instead). */
export interface SessionCsrfV1 {
  v: 1;
  token: string;
}
