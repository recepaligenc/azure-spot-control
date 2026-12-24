/**
 * The On-Behalf-Of (OBO) exchange SEAM (AUTH-ARCHITECTURE §3d, W4). The live Entra interaction —
 * exchanging the user's backend-API access token (the OBO subject, from W3) for a DELEGATED ARM token carrying the
 * USER's OWN Azure RBAC — is behind THIS narrow injectable port (§3.6 small named seams), so a unit/e2e test fakes it
 * and never hits live Entra/Azure in tests. Production uses EntraOboExchange; live permission setup remains owner-run.
 *
 * SECRETLESS-SAFE: the port takes/returns tokens but implementations MUST NOT log the raw subject/delegated token
 * text (§5.3) — an `OboError` carries only a sanitized category (+ an allow-listed claims-challenge value where
 * Conditional-Access demands re-consent).
 *
 * The DI lesson (load-bearing): this is a PROVIDER token, injected via @Inject — NestJS ignores TS default-param
 * values, so the provider must be registered in the module. OboModule binds EntraOboExchange. The throwing
 * fallback is only for deliberately unwired/direct construction, never the production binding.
 */

/** The DI token for the OBO exchange provider (a NestJS provider — a default-param value would be ignored). */
export const OBO_EXCHANGE = Symbol('OBO_EXCHANGE');

/**
 * The typed taxonomy for every honest OBO refusal — a caller branches on `code`, never parses a string (§3.7 /
 * DOMAIN "don't collapse failure modes"). Each keeps a DISTINCT failure mode so the interactive degradation (§3e)
 * and the audit read differently for a missing-subject vs a claims-challenge vs an Azure-forbidden.
 */
export type OboErrorCode =
  | 'obo-disabled' // AUTH_OBO_ENABLED is off — the OFF path never calls the exchange; internal guard only
  | 'obo-no-subject-token' // no SSO backend-API access token for this session (e.g. a local-password login) — refuse
  | 'obo-claims-challenge' // Conditional-Access step-up (MFA/device) — surfaced ACTIONABLE (401 + re-consent), never swallowed
  | 'obo-exchange-failed' // a transient/unknown exchange failure — sanitized, degrade (never a raw token/MSAL leak)
  | 'obo-forbidden'; // the token authorized as the USER but Azure refused (the user lacks Azure RBAC) — 403, honest, NEVER retried as workload

/**
 * A typed OBO error carrying a SAFE, category-only message — NEVER the raw subject/delegated token / SDK / MSAL text
 * (§5.3). For a Conditional-Access step-up it MAY carry the allow-listed `claimsChallenge` value the SPA must echo
 * back to Entra to re-consent — nothing else from the raw error.
 */
export class OboError extends Error {
  constructor(
    readonly code: OboErrorCode,
    safeMessage: string,
    /** For `obo-claims-challenge` only: the allow-listed Conditional-Access claims value to surface (WWW-Authenticate). */
    readonly claimsChallenge?: string,
  ) {
    super(safeMessage);
    this.name = 'OboError';
  }
}

/** The delegated ARM token the exchange yields — short-lived, carrying the USER's own Azure RBAC. Never persisted. */
export interface DelegatedTokenResult {
  /** The raw delegated ARM access token (an @azure/identity-consumable bearer). NEVER logged/returned to the browser. */
  token: string;
  /** Absolute expiry (epoch ms) — the cache TTL never outlives it. */
  expiresAt: number;
}

/**
 * The narrow Entra OBO seam. `exchange` is mocked in tests (never a live Entra/Azure call). A LIVE implementation
 * (W4-live/GATE-D) must apply timeouts + structured logging + sanitize errors to an `OboError` category (§3.4/§3.7),
 * and MUST map an Entra Conditional-Access response to `obo-claims-challenge` (not swallow it) and an ARM 403 to
 * `obo-forbidden`. The subject token MUST be the backend-API access token (aud = this backend API); an ID token can
 * NOT be an OBO subject (§3b/§3d).
 */
export interface OboExchangePort {
  exchange(input: {
    /** The user's backend-API access token (the OBO subject) — aud = this backend API. */
    subjectToken: string;
    /** The delegated ARM scope requested (`https://management.azure.com/user_impersonation` this wave). */
    scope: string;
    /** The user's tenant the delegated token is minted in (the token carries the user's tenant-scoped RBAC). */
    tenantId: string;
  }): Promise<DelegatedTokenResult>;
}

/**
 * Fail-closed fallback for direct construction without a provider. OboModule registers EntraOboExchange.
 */
export class ThrowingOboExchange implements OboExchangePort {
  exchange(): Promise<DelegatedTokenResult> {
    throw new OboError(
      'obo-exchange-failed',
      'OBO exchange is not wired live (W4-live / GATE-D) — the delegated ARM API-permission consent is owner-run.',
    );
  }
}
