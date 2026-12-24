// M14 — Observe an existing VM (track cost ONLY). BEYOND-SPOT wave C2 (design/BEYOND-SPOT-DESIGN.md, owner
// GATE-A 2026-07-10). NEVER "adopt" — the control plane never powers, schedules, tags, or mutates an observed VM
// (managementMode:'observed'); it only READS inventory + cost. Codex-hardened (design rounds 1-5): exclusive-scope
// only, server-resolved attached-resource cost, immutable vmInstanceId + UUID-bounded cost window, no raw tags.
// Type-only shapes shared by api + web/mock; NO runtime code.

/** An account's observation scope. 'exclusive' = a dedicated subscription/RG this org owns ALONE (safe to attribute
 *  an untagged VM's cost without the spotOrg nonce); 'shared' (or undeclared) = observation REFUSED (codex B1). The
 *  operator DECLARES this — a trust-sensitive claim (org-admin + audited): claiming a shared sub is exclusive would
 *  let this org see cost of a VM that another of OUR tenants also connected to the same Azure subscription. */
export const OBSERVATION_SCOPES = ['exclusive', 'shared'] as const;
export type ObservationScopeV1 = (typeof OBSERVATION_SCOPES)[number];
export interface SetObservationScopeRequestV1 {
  accountId: string;
  scope: ObservationScopeV1;
}

/** The read-only projection of an EXISTING account VM the discovery found. NO raw Azure tags (codex M12 — tags carry
 *  owner/project/secret data and, on a shared sub, could leak another org's spotOrg nonce); minimal derived flags. */
export interface DiscoveredVmV1 {
  v: 1;
  azureVmId: string; // the Azure resource id (path) as returned by inventory
  vmInstanceId: string; // Azure's IMMUTABLE VM `vmId` UUID (identity — survives a same-path recreate as a NEW id)
  name: string;
  size: string;
  region: string;
  priorityAsSeen: 'spot' | 'on-demand' | 'unknown';
  powerStateAsSeen: string;
  managedByThisOrg: boolean; // already ours (has our spotOrg nonce) — filtered OUT of the observe-candidate list
  managedByOtherOrg: boolean; // carries a DIFFERENT spotOrg nonce — never observable (would be cross-tenant)
}

/** POST /mt/observe body — always READ-ONLY; there is NO `mode` (no lifecycle option in v1, codex m14). The server
 *  re-resolves the VM from inventory within the account's EXCLUSIVE scope before storing (codex R2-blocker). */
export interface ObserveRequestV1 {
  accountId: string;
  azureVmId: string;
}

/** One billable resource in the observed VM's cost set + the interval it counted (codex R4 — attachment drift is
 *  time-bounded). The set ALWAYS includes the VM's own COMPUTE meter ('vm-compute', resourceId = the canonical VM
 *  id) — omitting it would silently short-sum the dominant cost (codex C2 BLOCKER) — plus its attached OS/data
 *  disk(s) and public IP. `attachedTo` closes when a resource is detached (or the VM is finalized). */
export interface AttachedResourceV1 {
  resourceId: string;
  kind: 'vm-compute' | 'os-disk' | 'data-disk' | 'public-ip';
  attachedFrom: string; // ISO
  attachedTo?: string; // ISO — open while still counting
}

export type ObservedStateV1 =
  | 'observed-active'
  | 'observed-not-found' // the path's live vmInstanceId no longer matches the stored UUID (delete / recreate)
  | 'observed-forbidden' // lost Reader RBAC
  | 'observed-cost-unavailable' // Cost Management unreachable
  | 'released'; // the user stopped observing

/** The stored observed row (tenant collection `o_<org>_observed_vms`). NON-secret. NO power/schedule/idle fields —
 *  they don't exist for an observed VM. Cost is bounded by [observeStartAt, finalizedAt|lastVerifiedMatchAt]. */
export interface ObservedVmV1 {
  v: 1;
  id: string;
  accountId: string;
  canonicalResourceId: string; // the provider-returned canonical id (never the raw caller string)
  vmInstanceId: string; // immutable UUID — identity + not-found comparisons use THIS, not the path (codex R2)
  attachedResources: AttachedResourceV1[]; // the bounded VM+disk+IP set with per-resource intervals (codex R3/R4)
  observeStartAt: string; // ISO — cost window start (= the server-validation instant)
  lastVerifiedMatchAt: string; // ISO — last sweep the path's live UUID == the stored UUID (finalize anchor, codex R5)
  finalizedAt?: string; // ISO — set = lastVerifiedMatchAt on a UUID mismatch; no cost attributed after it
  name: string;
  size: string;
  region: string;
  priorityAsSeen: 'spot' | 'on-demand' | 'unknown';
  state: ObservedStateV1;
  lastCostAt?: string; // ISO
  lastSeenAt: string; // ISO
}

/** The observed VM cost, summed across the attached set within the bounded window. COMPUTE+disk+IP, real
 *  Cost-Management actuals; `total` is null (UNAVAILABLE, never a silent short-sum) if ANY component is unknown. */
export interface ObservedCostV1 {
  v: 1;
  observedVmId: string;
  currency: string | null;
  components: Array<{ resourceId: string; kind: string; monthToDateUsd: number | null }>; // — for an unknown slice
  totalMonthToDate: number | null; // null when any component is unknown OR the scope is unpriceable (never $0)
  disclosure: string; // "Cost Management actuals (~2-day lag); snapshot/standalone-NIC meters excluded"
}

export const OBSERVED_COST_DISCLOSURE =
  'Real Cost Management actuals (~2-day lag) for the VM COMPUTE meter + its attached OS/data disk(s) + public IP. ' +
  'Snapshot and standalone-NIC meters are excluded. A `—` component makes the total unavailable (never a silent short-sum).';

export interface ObservedVmListV1 {
  v: 1;
  observed: ObservedVmV1[];
  /** Whether the caller may observe/release (org-admin — cost is money data). */
  canManage: boolean;
}
