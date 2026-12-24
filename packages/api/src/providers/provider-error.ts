/**
 * `classifyProviderError` — the ERROR-CATEGORY-PRESERVING bridge across the provider seam (seam-rewire-DESIGN §3,
 * the "silent behavior-break the seam introduces" BLOCKER).
 *
 * THE PROBLEM. Before the rewire, a consumer (the worker's backoff/abort, the wake path's spot-block classifier)
 * called the raw Azure SDK directly, so the RAW SDK error — with its status code + message — reached
 * `classifyAzureError`, which re-parses status/text into the distinct category (auth_failed / forbidden / capacity /
 * quota / spot_price_too_low / sku_region_unavailable / …). After the rewire the call goes through the seam's Azure
 * adapter, which throws an `AzurePowerError(category, op, safeMessage)` whose `message` is the SANITIZED string
 * (e.g. "Azure operation failed" for `unknown`). Feeding THAT sanitized message back into `classifyAzureError`
 * RE-classifies it — and most safe messages fall through to `unknown` (the status code + raw text are gone). The
 * account-wide auth failure that today aborts the account would silently degrade into a per-VM `unknown`, and a spot
 * capacity/quota/price block would collapse into a generic "failed" wake.
 *
 * THE FIX (this helper). The adapter error ALREADY carries the authoritative `category` (the adapter classified the
 * RAW SDK error once, at the boundary, before sanitizing the message). So a consumer reading an error that crossed
 * the seam MUST read that typed `category` DIRECTLY — never re-parse the sanitized message. `classifyProviderError`:
 *  - returns the typed `err.category` when the error is a provider seam error (a `*PowerError`/`*CostError` carrying a
 *    string `category`), trusting the classification the adapter already made at the boundary;
 *  - falls back to `classifyAzureError(err)` ONLY for an UNTYPED error (a raw SDK error that never crossed the
 *    adapter — e.g. a direct-path call in a not-yet-rewired consumer, or a non-provider error), so the direct path
 *    keeps its exact behavior.
 * The result is the SAME `AzureErrorCode` either way — so a consumer's branch (account-abort vs per-VM bump vs the
 * distinct spot-block class) is IDENTICAL whether the error came directly or through the seam (the call-equivalence /
 * category-equivalence the per-step characterization test pins).
 */
import { classifyAzureError, type AzureErrorCode } from '../azure/azure-error';

/**
 * A structural predicate for "an error that crossed the provider seam and carries the adapter's authoritative
 * category". The seam's typed errors (`AzurePowerError`/`AwsPowerError`, future `*CostError`, …) all (a) extend
 * `Error` and (b) expose a non-empty string `category` drawn from the `AzureErrorCode` taxonomy (the adapter
 * classified the RAW SDK error at the boundary, then sanitized the message). We match STRUCTURALLY — an `Error`
 * INSTANCE carrying a non-empty string `category` — rather than a single concrete class, so the helper is
 * cloud-agnostic and imports no adapter error class (a future `*CostError` works unchanged). The `instanceof Error`
 * arm is deliberate (codex review): a RAW SDK/MSAL error classifies via `code`/`statusCode`/`name`, NEVER a
 * `category` field, so a real provider error is matched while a stray plain object (or a raw error that happens to
 * carry an unrelated `category`-shaped POJO) is NOT — it falls through to `classifyAzureError` text-parsing, keeping
 * the direct (not-yet-rewired) path's exact behavior.
 */
function isTypedProviderError(err: unknown): err is Error & { category: string } {
  if (!(err instanceof Error)) return false;
  const category = (err as Error & { category?: unknown }).category;
  return typeof category === 'string' && category.length > 0;
}

/**
 * Classify an error that MAY have crossed the provider seam into the canonical `AzureErrorCode`. Reads the typed
 * `category` from a seam error (the adapter's authoritative classification, never the sanitized message); for an
 * untyped/raw error it falls back to `classifyAzureError` so the direct (not-yet-rewired) path is unchanged.
 */
export function classifyProviderError(err: unknown): AzureErrorCode {
  if (isTypedProviderError(err)) {
    return err.category as AzureErrorCode;
  }
  return classifyAzureError(err);
}
