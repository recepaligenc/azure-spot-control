/**
 * `gcp-ingest-auth` — the MOCKED GCP Pub/Sub OIDC PUSH verifier + source-binding (the `pubsub-oidc` ingest edge,
 * design §2 `ProviderIngestAuth` / threat G3). The GCP analog of `verifyEntraClaims` (ingest-auth.ts): the customer's
 * Pub/Sub PUSH subscription delivers each event with a Google-issued OIDC token in the `Authorization: Bearer`
 * header; this verifier proves the delivery is genuinely from THIS source before any event is applied.
 *
 * The FULL check set (design §2 (a)-(e), codex MAJOR — "iss/aud/SA/exp" alone skips signature validation; a forgery
 * passes if the signature isn't verified). In ORDER:
 *   (a) the JWT SIGNATURE verifies against Google's published JWKS (the LOAD-BEARING check; an unsigned/badly-signed
 *       token is rejected FIRST). Signature verification is an I/O concern (fetch JWKS by `kid`) done at the edge
 *       behind an injected, MOCKABLE `verifySignature` — the PURE claim checks live here and are unit-tested.
 *   (b) `iss` ∈ {https://accounts.google.com, accounts.google.com} EXACT (no substring).
 *   (c) `aud` === the source's per-source pinned audience (the vendor webhook URL the subscription was configured
 *       with) — per-source, not one shared value.
 *   (d) `email` === the source's expected push service-account email AND `email_verified === true`.
 *   (e) `exp`/`iat`/`nbf` valid with a small clock-skew tolerance (≤60s).
 * Each failure → BAD_AUTH (the caller maps to 401), NO side effect. FAILS CLOSED on any missing/blank material.
 *
 * Source-binding (design §2): the Pub/Sub push envelope's `subscription` field must equal the source's expected
 * binding (the GCP analog of Azure's `aeg-subscription-name` header) — a SUB_MISMATCH otherwise.
 */

/** The per-source pinned OIDC validation parameters (configured at registration; never user-controlled per request). */
export interface GcpPushPin {
  /** The audience the push subscription was configured with = the vendor webhook URL (per-source, not shared). */
  audience: string;
  /** The push subscription's service-account email (the OIDC token's `email` must equal this). */
  pushServiceAccountEmail: string;
  /** The Pub/Sub subscription resource name this source is bound to (the source-binding check). */
  expectedSubscription: string;
}

/** The CLAIMS extracted from a Google OIDC push token (signature verified separately at the edge — see verify()). */
export interface GcpOidcClaims {
  iss: string;
  aud: string;
  email?: string;
  email_verified?: boolean;
  exp: number; // unix seconds
  iat?: number; // unix seconds
  nbf?: number; // unix seconds
}

export type GcpAuthReason =
  | 'bad-signature' // (a) the JWT signature failed JWKS verification — the load-bearing reject
  | 'issuer' // (b) iss not an exact Google issuer
  | 'audience' // (c) aud not the source's pinned per-source audience
  | 'email' // (d) wrong push-SA email, or email_verified !== true
  | 'expired' // (e) exp in the past (beyond skew), or iat/nbf in the future (beyond skew)
  | 'missing'; // no token presented → fail closed
export type GcpAuthResult = { ok: true } | { ok: false; reason: GcpAuthReason };

const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const SKEW_SECONDS = 60;

/** Verifies a decoded Google OIDC token's signature against Google's JWKS. INJECTED + MOCKABLE — the live impl
 *  fetches https://www.googleapis.com/oauth2/v3/certs (cached/rotated by `kid`). Returns false on any bad signature. */
export type GcpJwksVerifier = (token: string) => boolean;

/**
 * The PURE Google-OIDC claim verifier (the (a)-(e) check set). `verifySignature` is the injected JWKS edge step —
 * called FIRST (a). `token` is the raw bearer JWT (for the signature check); `claims` are its already-decoded body.
 * Order is exactly (a) signature → (b) issuer → (c) audience → (d) email → (e) time, so the most security-critical
 * reject (a forged signature) is returned first.
 */
export function verifyGcpPushAuth(
  token: string | undefined | null,
  claims: GcpOidcClaims | null,
  pin: GcpPushPin,
  nowMs: number,
  verifySignature: GcpJwksVerifier,
): GcpAuthResult {
  if (!token || !claims) return { ok: false, reason: 'missing' }; // no credential presented → fail closed
  // (a) LOAD-BEARING: signature must verify against Google's JWKS — an unsigned/wrong-key token is rejected FIRST.
  if (!verifySignature(token)) return { ok: false, reason: 'bad-signature' };
  // (b) issuer EXACT (no substring) — a lookalike `accounts.google.com.evil.test` must NOT pass.
  if (!claims.iss || !GOOGLE_ISSUERS.has(claims.iss)) return { ok: false, reason: 'issuer' };
  // (c) per-source pinned audience (the vendor webhook URL the subscription was configured with).
  if (!pin.audience || claims.aud !== pin.audience) return { ok: false, reason: 'audience' };
  // (d) push-SA email exact AND email_verified === true.
  if (!pin.pushServiceAccountEmail || claims.email !== pin.pushServiceAccountEmail || claims.email_verified !== true) {
    return { ok: false, reason: 'email' };
  }
  // (e) time validity with ≤60s skew: exp must be in the future, iat/nbf must not be in the future (beyond skew).
  const nowS = Math.floor(nowMs / 1000);
  if (!Number.isFinite(claims.exp) || claims.exp + SKEW_SECONDS <= nowS) return { ok: false, reason: 'expired' };
  if (typeof claims.iat === 'number' && claims.iat - SKEW_SECONDS > nowS) return { ok: false, reason: 'expired' };
  if (typeof claims.nbf === 'number' && claims.nbf - SKEW_SECONDS > nowS) return { ok: false, reason: 'expired' };
  return { ok: true };
}

/**
 * Source-binding: the Pub/Sub push envelope's `subscription` field must equal the source's expected binding (design
 * §2 — the GCP analog of `aeg-subscription-name`). FAILS CLOSED on a missing/blank/mismatched subscription. The
 * `body` is read defensively (never assumes a shape; a non-string `subscription` is a mismatch, never a throw).
 */
export function gcpSourceBindingMatches(pin: GcpPushPin, body: unknown): boolean {
  if (!pin.expectedSubscription) return false; // misconfigured source → matches nothing
  const sub = body && typeof body === 'object' ? (body as { subscription?: unknown }).subscription : undefined;
  if (typeof sub !== 'string' || !sub) return false;
  return sub === pin.expectedSubscription;
}
