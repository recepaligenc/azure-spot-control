/**
 * M6 typed error taxonomy (design §6, §3.7 diagnosability). Each error names its CATEGORY and the operation +
 * ids that produced it (sanitized — no secrets, no cross-org names). A caught error is re-thrown WITH context,
 * never bare. These map to the HTTP statuses the ingress returns (the controller translates category → status).
 */
export type WakeErrorCategory =
  | 'host_unregistered' // §5.6 — host not in the signed registry for this account (403)
  | 'registry_stale' // registryVersion behind the latest signed snapshot (403 re-pull)
  | 'binding_mismatch' // host resolves to a box outside this activator's account binding (409 confused deputy)
  | 'activator_unauthorized' // forged/expired/replayed token, unknown/disabled kid (401)
  | 'token_replayed' // replayed jti inside the window (401)
  | 'token_revoked' // revocationEpoch behind / kid disabled (401)
  | 'org_suspended' // §3.1.1 — the org is platform-suspended (403)
  | 'account_disabled' // §3.1.1 — the account is disabled / not in the org (403)
  | 'rate_limited' // per-account/per-host rate-limit (429)
  | 'wake_budget_exceeded' // per-box wake budget (429)
  | 'sni_host_mismatch' // §5.1 — duplicate/forwarded/SNI-mismatch host (400/403)
  | 'upstream_blocked' // §5.2 — SSRF/deny-list rejection of the proxy target
  | 'cas_conflict' // §2.1 — the actionId CAS lost to a fresher write
  | 'dedupe_join'; // joined an in-flight wake (informational; not an error path)

export interface WakeErrorContext {
  operation: string;
  orgId?: string;
  accountId?: string;
  boxAzureId?: string;
  host?: string;
  correlationId?: string;
}

/** A typed wake error carrying its category + a sanitized context (op + ids) — never raw Azure/credential text. */
export class WakeError extends Error {
  constructor(
    readonly category: WakeErrorCategory,
    readonly context: WakeErrorContext,
    message?: string,
  ) {
    super(message ?? category);
    this.name = 'WakeError';
  }
}

/** The HTTP status each category maps to (the controller / ingress translates this). */
export function wakeErrorStatus(category: WakeErrorCategory): number {
  switch (category) {
    case 'activator_unauthorized':
    case 'token_replayed':
    case 'token_revoked':
      return 401;
    case 'host_unregistered':
    case 'registry_stale':
    case 'org_suspended':
    case 'account_disabled':
    case 'sni_host_mismatch':
      return 403;
    case 'binding_mismatch':
      return 409;
    case 'rate_limited':
    case 'wake_budget_exceeded':
      return 429;
    case 'upstream_blocked':
    case 'cas_conflict':
    case 'dedupe_join':
      return 400;
  }
}
