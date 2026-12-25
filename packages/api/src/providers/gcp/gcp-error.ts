/**
 * `classifyGcpError` — the PURE GCP spot-taxonomy mapper (the §3.6 seam #5, design §3.3). The GCP twin of
 * `classifyAzureError` (azure-error.ts:36): it maps a GCP start/power failure into the SAME canonical
 * `SpotBlockClass` ('capacity' | 'quota' | 'spot_price_too_low' | 'sku_region_unavailable') without COLLAPSING the
 * distinct classes (DOMAIN §4 / G6). Each class needs a DIFFERENT operator action, so a quota error must NOT be
 * mislabeled `capacity` (you'd "wait" forever instead of raising the quota).
 *
 * Two non-negotiable rules carried over from the Azure reference:
 *   1. QUOTA-BEFORE-CAPACITY precedence (azure-error.ts:56) — a fixture carrying BOTH signals classifies `quota`.
 *   2. `spot_price_too_low` is NEVER produced by GCP (design §3.3) — GCP Spot has no per-VM max-price bid, so no GCP
 *      signal maps to it; the class stays in the shared enum ONLY for cross-cloud parity (Azure emits it).
 *
 * PURE: reads the structured GCP Operation-error fields (`error.errors[].code`, `error.details[].reason`,
 * top-level gRPC `code`/`message`) — no SDK call, no I/O. Returns a canonical class or a non-spot category.
 */
import type { SpotBlockClass } from '@idlezero/contracts';

/**
 * The classifier's output: a DISTINCT spot block class, or a non-spot category. NEVER a generic `failed`.
 * `cross_account` is the confused-deputy refusal the ADAPTER raises directly (the GCP twin of
 * `AzurePowerError('cross_account')` / `AwsPowerError('cross_account')`) — a caller-supplied selfLink whose
 * embedded project does NOT match the bound account's project. It is NEVER produced by `classifyGcpError`
 * (a provider error can't mean "cross project"); it stays in the union ONLY so the adapter's pre-SDK
 * project-scope gate throws the SAME category Azure/AWS do (cross-cloud parity, §3.7 diagnosability).
 */
export type GcpErrorClass = SpotBlockClass | 'auth' | 'network' | 'not_found' | 'cross_account' | 'unknown';

/** Collect every signal string a GCP error may carry: each `errors[].code`/`.reason`, each `details[].reason`, the
 *  top-level `message`, and the gRPC numeric `code` — all lowercased so matching is case-insensitive. */
function gcpSignals(err: unknown): { codes: string[]; message: string; grpc: number | null; http: number | null } {
  const e = (err ?? {}) as {
    code?: unknown;
    message?: unknown;
    error?: { code?: unknown; message?: unknown; errors?: unknown; details?: unknown };
  };
  const codes: string[] = [];
  // Collect EVERY message string too — a real GCP Operation stockout can carry its human signal ("does not have
  // enough resources") ONLY in the NESTED `errors[].message`/`details[].message`, with no specific code, so the
  // message regexes (capacity/sku/quota) must see those nested messages, not just the top-level/root ones.
  const messages: string[] = [];
  if (typeof e.message === 'string') messages.push(e.message);
  const root = e.error && typeof e.error === 'object' ? e.error : {};
  if (typeof (root as { message?: unknown }).message === 'string') messages.push((root as { message: string }).message);
  const errors = Array.isArray((root as { errors?: unknown }).errors) ? (root as { errors: unknown[] }).errors : [];
  for (const it of errors) {
    const o = (it ?? {}) as { code?: unknown; reason?: unknown; message?: unknown };
    if (typeof o.code === 'string') codes.push(o.code.toLowerCase());
    if (typeof o.reason === 'string') codes.push(o.reason.toLowerCase());
    if (typeof o.message === 'string') messages.push(o.message); // the nested per-error human message
  }
  const details = Array.isArray((root as { details?: unknown }).details) ? (root as { details: unknown[] }).details : [];
  for (const it of details) {
    const o = (it ?? {}) as { reason?: unknown; message?: unknown };
    if (typeof o.reason === 'string') codes.push(o.reason.toLowerCase());
    if (typeof o.message === 'string') messages.push(o.message); // the nested per-detail human message
  }
  const message = messages.join(' ').toLowerCase();
  const grpc = typeof e.code === 'number' ? e.code : null;
  const http = typeof (root as { code?: unknown }).code === 'number' ? (root as { code: number }).code : null;
  return { codes, message, grpc, http };
}

const has = (codes: string[], message: string, needle: string): boolean =>
  codes.some((c) => c.includes(needle)) || message.includes(needle);

export function classifyGcpError(err: unknown): GcpErrorClass {
  const { codes, message, grpc, http } = gcpSignals(err);

  // auth: gRPC UNAUTHENTICATED(16)/PERMISSION_DENIED(7), HTTP 401/403, or the named reasons.
  if (grpc === 16 || grpc === 7 || http === 401 || http === 403 || has(codes, message, 'permission_denied') || has(codes, message, 'unauthenticated')) {
    return 'auth';
  }
  // not_found: gRPC NOT_FOUND(5) or HTTP 404 — but MACHINE_TYPE_NOT_FOUND is a SKU signal, handled below FIRST.
  // QUOTA before CAPACITY (precedence): a quota error needs operator action, not a wait.
  if (has(codes, message, 'quota_exceeded') || has(codes, message, 'rate_limit_exceeded') || /\bquota\b/.test(message)) {
    return 'quota';
  }
  // sku_region_unavailable: the machine type isn't offered in this zone (≠ transient capacity).
  if (has(codes, message, 'machine_type_not_found') || /not (offered|available) in (the )?(zone|region)/.test(message)) {
    return 'sku_region_unavailable';
  }
  // capacity: spot stockout — the zone has no resources NOW (wait/retry, NO on-demand fallback). CAPACITY-SPECIFIC
  // evidence ONLY: GCP/gRPC RESOURCE_EXHAUSTED (code 8) is OVERLOADED — it is used for BOTH quota AND stockout, so a
  // bare `RESOURCE_EXHAUSTED` / grpc-8 with NO pool-exhaustion signal must NOT be guessed as capacity (it would tell the
  // operator to "wait" forever when the real fix is "raise the quota"). Quota is already handled ABOVE; a generic
  // RESOURCE_EXHAUSTED with neither a quota nor a pool-exhaustion signal falls through to `unknown` (operator investigates).
  if (
    has(codes, message, 'zone_resource_pool_exhausted') ||
    has(codes, message, 'resource_pool_exhausted') ||
    /stockout|does not have enough resources/.test(message)
  ) {
    return 'capacity';
  }
  if (grpc === 5 || http === 404 || has(codes, message, 'not_found')) return 'not_found';
  // network: gRPC UNAVAILABLE(14)/DEADLINE_EXCEEDED(4), or transient strings.
  if (grpc === 14 || grpc === 4 || has(codes, message, 'unavailable') || /timeout|econnrefused|getaddrinfo|network/.test(message)) {
    return 'network';
  }
  // spot_price_too_low is NEVER returned here (GCP has no max-price bid, design §3.3) — fall through to unknown.
  return 'unknown';
}
