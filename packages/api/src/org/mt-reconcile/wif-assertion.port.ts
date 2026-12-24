import type { AzureWifConfigV1 } from '../../../../contracts/src/m7-onboarding';

/**
 * WIF runtime-mint seams (AUTH-ARCHITECTURE §4.2, W1). All logic here is SECRETLESS — a `wif` account carries no
 * credential at rest, so nothing is ever decrypted for it. Two things live in this file, both mockable so tests
 * never touch live Azure:
 *
 *  1. `WifAssertionProvider` — the injectable ASSERTION SOURCE for the topology-(a) client-assertion branch. It
 *     returns the `getAssertion` callback `ClientAssertionCredential` invokes at token-exchange time; the callback
 *     resolves the runtime OIDC token the workload presents (K8s / SPIRE / external-OIDC — §3a). Injecting it means
 *     the OIDC token is never fetched from a live issuer in a unit/e2e test — the mock returns a fixed string.
 *  2. `WifCredentialError` — a typed, SANITIZED error (never the raw MSAL/SDK/token text, which can echo material;
 *     §5.3) for every honest WIF refusal: the feature flag is off, the descriptor is incomplete, or the assertion
 *     source is unavailable. A `wif` account NEVER silently falls back to a stored secret (there is none) — the
 *     honest behaviour is a clear typed error (design §7-W1).
 */

/** The DI token for the assertion provider (a NestJS provider, per the DI lesson — a default-param value is ignored). */
export const WIF_ASSERTION_PROVIDER = Symbol('WIF_ASSERTION_PROVIDER');

/** The error categories — a typed taxonomy so a caller can branch on the reason without parsing a string (§3.7). */
export type WifCredentialErrorCode =
  | 'wif-disabled' // the AUTH_WIF_ENABLED flag (env or per-account) is off → reversible fallback expected upstream
  | 'wif-descriptor-incomplete' // the account is source:'wif' but the §4.1 descriptor is missing/partial
  | 'wif-assertion-source-unavailable' // the client-assertion branch has no assertion provider wired
  | 'wif-uami-disabled'; // azure-uami (host managed identity, topology b) is not permitted in this deployment (default)

/**
 * Map the WIF error code → the shared `AzureErrorCode` category the provider-seam classifier reads. Keeping these
 * DISTINCT (not collapsed to a generic bucket) is the §3.7 / DOMAIN "don't collapse failure modes" rule: the 24/7
 * worker's `classifyProviderError` reads `err.category`, so a WIF mint failure at 03:00 surfaces its distinct reason
 * in the log instead of a generic `unknown`. (`AzureErrorCode` string literals, kept in sync with `azure-error.ts`.)
 */
const CODE_TO_CATEGORY: Record<WifCredentialErrorCode, string> = {
  'wif-disabled': 'wif_disabled',
  'wif-descriptor-incomplete': 'wif_config',
  'wif-assertion-source-unavailable': 'wif_source_unavailable',
  'wif-uami-disabled': 'wif_uami_disabled',
};

/**
 * A typed identity error carrying a SAFE message — never the raw secret/SDK/MSAL/token text (§5.3). It also carries a
 * `category` in the shared `AzureErrorCode` taxonomy so it flows through the provider-seam `classifyProviderError`
 * (which reads `category`) WITHOUT being re-parsed/collapsed — the diagnosability the 24/7 operator needs (§3.7).
 */
export class WifCredentialError extends Error {
  /** The shared provider-seam category (read by `classifyProviderError`); mirrors `code`, kept distinct per reason. */
  readonly category: string;
  constructor(
    readonly code: WifCredentialErrorCode,
    safeMessage: string,
  ) {
    super(safeMessage);
    this.name = 'WifCredentialError';
    this.category = CODE_TO_CATEGORY[code];
  }
}

/**
 * The assertion source for the FIC / client-assertion branch (topology a). `getAssertion(wif)` returns the callback
 * `ClientAssertionCredential` calls to obtain the runtime OIDC token matched by `{issuer, subject, audience}`. The
 * callback is async and re-invoked on every token refresh, so a durable workload token stays fresh with no stored
 * secret. Kept NARROW (§3.6) so it can be faked in tests and swapped (K8s projected token / SPIRE / file) without
 * touching the credential seam.
 */
export interface WifAssertionProvider {
  /** Build the assertion callback for this WIF descriptor. Implementations MUST NOT log/return the raw token (§5.3). */
  getAssertion(wif: NonNullable<AzureWifConfigV1['wif']>): () => Promise<string>;
}
