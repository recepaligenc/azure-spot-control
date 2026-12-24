import { isAzureTenantId } from '../../providers/azure/azure-tenant-id';
// Re-exported below under onboarding's local name — the same FUNCTION, not a wrapper, so single ownership is
// assertable by identity. A wrapper would let two equivalent implementations pass an equivalence test.
/**
 * PURE domain (§3.6) — grammar validators for every customer-supplied cloud identifier (design §5 A8 SSRF/injection).
 *
 * Onboarding accepts ids that later flow into cloud calls, audit detail, and (indirectly) collection routing. Every
 * one is WHITELIST-validated (charset + length + structural shape) BEFORE use — never string-concatenated into a
 * cloud call, a Mongo collection name (`db.collection(<input>)` is forbidden — access is via orgStore only), or an
 * outbound fetch (the vendor never fetches a customer URL during onboarding). Prototype-pollution own keys are
 * rejected at the boundary. These are PURE predicates so a malicious id reproduces as a unit test with no infra.
 */

/** Own keys forbidden anywhere in an onboarding body that bypasses the ValidationPipe (§5.1 prototype pollution). */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** True if `value` (or any nested object/array, bounded depth) carries a forbidden own key. Also a DoS depth guard. */
export function hasDangerousKeys(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || typeof value !== 'object') return false;
  for (const k of Object.keys(value as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(k)) return true;
    if (hasDangerousKeys((value as Record<string, unknown>)[k], depth + 1)) return true;
  }
  return false;
}

// ── Per-cloud id grammars (anchored, length-bounded — never a free regex on user input, ReDoS-safe) ──────────────

/** AWS role ARN: arn:aws:iam::<12-digit-account>:role/<path/name>. Anchored, bounded — no `..`, no whitespace. */
const AWS_ROLE_ARN = /^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]{1,128}$/;
/** AWS account id — exactly 12 digits. */
const AWS_ACCOUNT_ID = /^\d{12}$/;
/** A GCP project id — 6–30 chars, lowercase letter start, letters/digits/hyphens (Google's own grammar). */
const GCP_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** A GCP WIF provider resource name. Bounded; the `//iam.googleapis.com/...` full-resource grammar. */
const GCP_WIF_PROVIDER = /^\/\/iam\.googleapis\.com\/projects\/\d{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{1,64}\/providers\/[a-z0-9-]{1,64}$/;
/** A GCP service-account email — <name>@<project>.iam.gserviceaccount.com (or a Google-managed SA domain). */
const GCP_SA_EMAIL = /^[a-z0-9-]{1,64}@[a-z0-9.-]{1,128}\.(iam\.)?gserviceaccount\.com$/;
/** An Azure subscription id / tenant id — a GUID (8-4-4-4-12 hex). */
/** A cloud region token — lowercase letters, digits, hyphens (us-east-1, westeurope, us-central1). */
const REGION = /^[a-z0-9-]{1,32}$/;
/** A BigQuery dataset / table token — letters, digits, underscores (Google's grammar). */
const BQ_TOKEN = /^[A-Za-z0-9_]{1,1024}$/;

const test = (re: RegExp, v: unknown): boolean => typeof v === 'string' && re.test(v);

export const isAwsRoleArn = (v: unknown): boolean => test(AWS_ROLE_ARN, v);
export const isAwsAccountId = (v: unknown): boolean => test(AWS_ACCOUNT_ID, v);
export const isGcpProjectId = (v: unknown): boolean => test(GCP_PROJECT_ID, v);
export const isGcpWifProvider = (v: unknown): boolean => test(GCP_WIF_PROVIDER, v);
export const isGcpSaEmail = (v: unknown): boolean => test(GCP_SA_EMAIL, v);
/**
 * An Azure tenant id. The RULE lives in the Azure provider module, which is the thing that knows what one is;
 * this is a re-export so onboarding's callers keep their local name and there is still exactly one grammar
 * (review, 2026-08-31 — an event-source service had started importing this one, which is the wrong direction).
 */
export { isAzureTenantId as isAzureGuid };
export const isRegion = (v: unknown): boolean => test(REGION, v);

/** Validate an optional BigQuery billing-export ref (project+dataset+table) — every part grammar-checked. */
export function isBillingExportRef(ref: unknown): boolean {
  if (ref === null || ref === undefined) return true; // optional
  if (typeof ref !== 'object') return false;
  const r = ref as Record<string, unknown>;
  return isGcpProjectId(r.projectId) && test(BQ_TOKEN, r.dataset) && test(BQ_TOKEN, r.table);
}
