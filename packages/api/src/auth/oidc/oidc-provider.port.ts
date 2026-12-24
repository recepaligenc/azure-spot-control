/**
 * The Entra OIDC provider SEAM (AUTH-ARCHITECTURE §3b, W3). Every LIVE Entra interaction — the `/token` code
 * exchange and the JWKS fetch used to validate the ID-token signature — is behind THIS narrow injectable port
 * (§3.6 small named seams), so a unit/e2e test fakes it and NEVER hits live Entra (the W3 scope: mocked only;
 * the live app registration is W3-live/GATE-D). Kept SECRETLESS-safe: the port returns tokens/keys but the
 * implementations MUST NOT log the raw token/code text (§5.3) — an OidcError carries only a sanitized category.
 *
 * The DI lesson (load-bearing): this is a PROVIDER token, injected via @Inject — NestJS ignores TS default-param
 * values, so the mock in tests is wired as a real provider, not a hand-constructed default.
 */

import type { JsonWebKey } from 'node:crypto';

/** The DI token for the Entra provider (a NestJS provider — a default-param value would be ignored). */
export const OIDC_PROVIDER = Symbol('OIDC_PROVIDER');

/** The typed error taxonomy for every honest OIDC refusal — a caller branches on `code`, never parses a string (§3.7). */
export type OidcErrorCode =
  | 'oidc-mfa-required'
  | 'oidc-disabled' // the SSO flag is off (per-deployment) — the reversible local-only fallback (§7-W3)
  | 'oidc-state-invalid' // state missing / mismatch / replayed (CSRF/replay — T5)
  | 'oidc-nonce-invalid' // the ID-token nonce != the one minted at start (replay — T5)
  | 'oidc-code-invalid' // the /token exchange rejected the code (bad/expired/replayed code — T5 replay)
  | 'oidc-token-invalid' // ID-token signature / iss / aud / exp failed validation (T5)
  | 'oidc-tenant-not-allowed' // the token `tid` is not on the per-org allow-list / maps to no org (T3/T5 tenant pin)
  | 'oidc-no-account' // no (tid,oid) link and the tenant's JIT policy is 'deny' — "ask an admin" (§4.3)
  | 'oidc-provider-unavailable'; // the Entra token endpoint / JWKS was unreachable (degrade, not a 5xx leak, §3.7)

/**
 * A typed identity error carrying a SAFE, category-only message — NEVER the raw token/code/SDK text (§5.3). The
 * distinct `code` keeps failure modes UN-collapsed (§3.7 / DOMAIN "don't collapse failure modes"): a `tid`-not-allowed
 * refusal reads differently from a bad-signature refusal in the audit/log.
 */
export class OidcError extends Error {
  constructor(
    readonly code: OidcErrorCode,
    safeMessage: string,
  ) {
    super(safeMessage);
    this.name = 'OidcError';
  }
}

/** The tokens Entra returns from the `/token` code exchange. */
export interface OidcTokenSet {
  /** The ID token (a signed JWT) — validated for the LOGIN identity (iss/aud/tid/nonce/exp/signature, §3b step 3). */
  idToken: string;
  /**
   * The BACKEND-API access token — its `aud` is THIS backend API (NOT Microsoft Graph, NOT the ID token). Required so
   * a later OBO wave (W4) can exchange it for a delegated ARM token; an ID token can NOT be an OBO subject (§3b step 1,
   * codex). W3 obtains + retains it (opaque here) so the callback is OBO-ready; W3 does NOT itself call OBO.
   */
  accessToken?: string;
  expiresIn?: number;
}

/** A JWKS key set (RFC 7517) — the public keys used to verify the ID-token RS256 signature. */
export interface OidcJwks {
  keys: (JsonWebKey & { kid?: string; use?: string; alg?: string })[];
}

/**
 * The narrow Entra seam. BOTH methods are mocked in tests (never a live Entra call). Implementations that DO reach
 * live Entra (W3-live/GATE-D) must apply timeouts + structured logging + sanitize errors to an OidcError category
 * (§3.4/§3.7) — the port contract already forbids leaking raw material.
 */
export interface OidcProvider {
  /**
   * Exchange an authorization `code` + the PKCE `codeVerifier` at Entra `/token` for the token set. The FIRST use of a
   * code succeeds; a REPLAY of the same code MUST be rejected by Entra (`oidc-code-invalid`) — codes are single-use.
   */
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    authority: string;
  }): Promise<OidcTokenSet>;

  /** Fetch the signing JWKS for the authority (cached in a live impl). Used to verify the ID-token RS256 signature. */
  getJwks(authority: string): Promise<OidcJwks>;
}
