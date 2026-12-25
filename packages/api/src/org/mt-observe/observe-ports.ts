import type { DiscoveredVmV1, AttachedResourceV1 } from '@idlezero/contracts';

/**
 * The ONLY two ports the observe module may touch (design §3.3 — read-only BY CONSTRUCTION). There is NO power,
 * tag, disk, network, or governance port here — an observed VM can never be mutated because the write capability
 * does not exist in this bounded context. Live bindings hit Azure with READER creds; the default is a GATE-D stub.
 */

/** Read-only inventory over an account's EXCLUSIVE scope. Requires ≥ Reader. Paginated (codex M9). */
export interface ObservationInventoryPort {
  /** List candidate VMs in the account's server-owned exclusive scope (subscription or scopeRg). */
  listObservableVms(input: { accountId: string; subscriptionId: string; scopeRg?: string | null; pageToken?: string }): Promise<{
    vms: DiscoveredVmV1[];
    nextPageToken?: string;
  }>;
  /** Resolve ONE VM by its azure id within the exclusive scope — returns the canonical id + immutable UUID + the
   *  bounded attached-resource set (OS/data disks + public IP), or null when not in scope / not found (codex R2). */
  resolveVm(input: { accountId: string; subscriptionId: string; scopeRg?: string | null; azureVmId: string }): Promise<{
    canonicalResourceId: string;
    vmInstanceId: string;
    name: string;
    size: string;
    region: string;
    priorityAsSeen: 'spot' | 'on-demand' | 'unknown';
    attached: Array<Omit<AttachedResourceV1, 'attachedFrom' | 'attachedTo'>>;
  } | null>;
}

/** Read-only Cost Management over a bounded resource-id set within a time window (codex B2/R3/R4). */
export interface ObservedCostReader {
  costFor(input: {
    accountId: string;
    subscriptionId: string;
    resources: AttachedResourceV1[]; // the attached set with per-resource intervals
    windowStart: string; // ISO
    windowEnd?: string; // ISO (finalizedAt) — open = now
  }): Promise<{
    currency: string | null;
    components: Array<{ resourceId: string; kind: string; monthToDateUsd: number | null }>;
    totalMonthToDate: number | null; // null when ANY component is unknown (never a silent short-sum)
  }>;
}

export const OBSERVE_INVENTORY = Symbol('OBSERVE_INVENTORY');
export const OBSERVED_COST = Symbol('OBSERVED_COST');

/** GATE-D default binding: live cloud inventory/cost is not wired in this environment (no creds). Throws honestly. */
export const OBSERVE_GATE_D_MESSAGE = 'observe: live cloud inventory/cost is not wired (GATE-D)';
export class ObserveGateDError extends Error {
  constructor() {
    super(OBSERVE_GATE_D_MESSAGE);
    this.name = 'ObserveGateDError';
  }
}
