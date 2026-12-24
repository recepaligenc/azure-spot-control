/**
 * GCP error fixtures — the REAL Operation-error shapes `classifyGcpError` must handle (design §3.3 codex MED).
 * GCP start failures surface through a long-running Operation error, not a flat string:
 *   `operation.error.errors[].code` (e.g. ZONE_RESOURCE_POOL_EXHAUSTED, QUOTA_EXCEEDED) and/or
 *   `error.details[].errorInfo.reason` (+ metadata for quota limits). These fixtures model that shape so the
 * mapper is tested against reality, MOCKED (no live GCP). Used by gcp-error.spec.ts and the compute-adapter spec.
 */

/** Spot capacity stockout → `capacity` (wait/retry, NO on-demand fallback). */
export const GCP_ERR_CAPACITY = {
  error: { errors: [{ code: 'ZONE_RESOURCE_POOL_EXHAUSTED', message: 'The zone does not have enough resources.' }] },
};

/** Quota exhausted → `quota` (operator must raise the quota — NOT a capacity wait). */
export const GCP_ERR_QUOTA = {
  error: {
    errors: [{ code: 'QUOTA_EXCEEDED', message: 'Quota CPUS exceeded.' }],
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXCEEDED', metadata: { limit: '24' } }],
  },
};

/** BOTH quota AND capacity signals present → must classify `quota` (quota-before-capacity precedence). */
export const GCP_ERR_QUOTA_AND_CAPACITY = {
  error: {
    errors: [
      { code: 'ZONE_RESOURCE_POOL_EXHAUSTED' },
      { code: 'QUOTA_EXCEEDED', message: 'Quota CPUS exceeded.' },
    ],
  },
};

/** Machine type not offered in the zone → `sku_region_unavailable` (change machine type / zone). */
export const GCP_ERR_SKU = {
  error: { errors: [{ code: 'MACHINE_TYPE_NOT_FOUND', message: "The resource 'machineType' was not found" }] },
};

/** Permission/identity failure → `auth`. */
export const GCP_ERR_AUTH = {
  error: { code: 403, message: 'PERMISSION_DENIED', errors: [{ reason: 'PERMISSION_DENIED' }] },
};
export const GCP_ERR_UNAUTHENTICATED = { code: 16, message: 'UNAUTHENTICATED: invalid federated token' };

/** Transient / network → `network`. */
export const GCP_ERR_NETWORK = { code: 14, message: 'UNAVAILABLE: the service is currently unavailable' };

/** Not found → `not_found`. */
export const GCP_ERR_NOT_FOUND = { code: 5, message: "NOT_FOUND: instance 'dev-box-1' was not found" };

/** Unrecognized → `unknown` (never silently dropped, never mislabeled as a spot class). */
export const GCP_ERR_UNKNOWN = { error: { errors: [{ code: 'SOMETHING_NEW' }] } };
