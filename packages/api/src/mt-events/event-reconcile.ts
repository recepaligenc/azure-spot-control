/**
 * PURE domain — the reconcile-against-API decision (design §6.3; codex B3 + M12). Event = trigger, API = truth.
 *
 * Given the classified kind + the live VM (already read from ARM under the BOUND account's creds) + the source's
 * binding, decide ONE of: apply | supersede | hold | reject. Zero I/O — the SDK read happens at the edge and is
 * passed in. The EXPLICIT `vmBelongsToOrgAccount` nonce gate is applied HERE (codex M12: `getManagedVm` checks only
 * `managedBy`, NOT the `spotOrg` nonce — the org/account binding is NOT confirmed by getManagedVm alone).
 *
 * The fail-closed rules that make a forged/stale/cross-org event harmless even past auth:
 *  - API unreachable (live === null) → HOLD, apply NOTHING unconfirmed (codex B3 — never write a fact on the event
 *    alone; a forged "evicted" during an ARM outage must not flip a victim's state).
 *  - API contradicts (event says evicted but the VM reads running) → SUPERSEDE (low-noise), no stale write.
 *  - the nonce/id/priority/subscription gate fails → REJECT:not-managed / sub-mismatch (T3/T5), nothing written.
 */
import { vmBelongsToOrgAccount, type OrgGateVm } from '../azure/spot-org-gate';
// Relative import of the contract's own file (see event-classify.ts note) — compiles before the index re-export.
import type { LifecycleKind } from '../../../contracts/src/m5-event-ingestion';

/** The live VM as read back from ARM (the subset reconcileDecision needs). */
export interface ReconcileLiveVm extends OrgGateVm {
  azureId: string;
  priority: string;
  powerState: string;
}

export interface ReconcileInputs {
  kind: LifecycleKind;
  payloadVmAzureId: string; // the vmAzureId the inbound event named (must equal the live read)
  sourceSubscriptionId: string; // the subscription the EventSource is bound to
  accountSubscriptionId: string; // the bound account's subscription (must equal the source's)
  accountNonce: string; // the bound account's spOrgNonce (the per-org isolation gate)
  namePrefix?: string; // optional MANAGED_NAME_PREFIX gate
  live: ReconcileLiveVm | null; // the ARM read result; null = unreachable / vanished / not-managed-by-tool
}

export type ReconcileOutcome = 'apply' | 'supersede' | 'hold' | 'reject';
export type ReconcileReason =
  | 'ok'
  | 'api-contradicts'
  | 'api-unreachable'
  | 'not-managed'
  | 'sub-mismatch';

export interface ReconcileDecision {
  outcome: ReconcileOutcome;
  reason: ReconcileReason;
  kind: LifecycleKind;
}

/** Does the classified kind assert the VM is DOWN (deallocated)? Those are confirmed against a deallocated read. */
function expectsDeallocated(kind: LifecycleKind): boolean {
  return (
    kind === 'evicted' ||
    kind === 'tool-stopped' ||
    kind === 'externally-stopped' ||
    kind === 'platform-maintenance' ||
    kind === 'host-failure' ||
    kind === 'deallocated' ||
    kind === 'unknown-platform-deallocate'
  );
}

export function reconcileDecision(i: ReconcileInputs): ReconcileDecision {
  // 0) subscription binding — the source MUST concern the bound account's subscription (cross-account misroute, T3)
  if (i.sourceSubscriptionId !== i.accountSubscriptionId) {
    return { outcome: 'reject', reason: 'sub-mismatch', kind: i.kind };
  }

  // 1) API unreachable → HOLD; NEVER apply a fact unconfirmed (codex B3 — the fail-closed fix)
  if (i.live === null) {
    return { outcome: 'hold', reason: 'api-unreachable', kind: i.kind };
  }

  // 2) the EXPLICIT nonce gate (codex M12) — getManagedVm only proves `managedBy`, NOT the org/account binding
  const gate = vmBelongsToOrgAccount({ name: i.live.name, tags: i.live.tags }, i.accountNonce, i.namePrefix);
  if (!gate.ok) {
    return { outcome: 'reject', reason: 'not-managed', kind: i.kind };
  }

  // 3) the payload must name the SAME VM the API returned (a payload pointing at another VM is rejected, T3)
  if (i.live.azureId !== i.payloadVmAzureId) {
    return { outcome: 'reject', reason: 'not-managed', kind: i.kind };
  }

  // 4) EVICTION is spot-only — and only eviction (DOMAIN §4). This used to refuse EVERY kind on a non-spot VM,
  //    ahead of the per-kind dispatch below, so an on-demand box's start, stop, maintenance and delete facts were
  //    all rejected as "not-managed" — a box we manage, called unmanaged, because of a rule about evictions
  //    (ISLET finding (a), 2026-09-19). Scoped now to what its reason covers, like `classifyAzureLifecycle`, which
  //    already yields `evicted` only for a spot VM. An eviction claimed for a non-spot VM is a claim the API
  //    contradicts, so it is superseded — not rejected as unmanaged, which it is not.
  if (i.kind === 'evicted' && i.live.priority.toLowerCase() !== 'spot') {
    return { outcome: 'supersede', reason: 'api-contradicts', kind: i.kind };
  }

  const power = i.live.powerState.toLowerCase();

  // 5) reconcile the classified kind against the live power state (the API is the truth)
  if (i.kind === 'started') {
    // recovery: confirmed only if the VM actually reads running
    if (power === 'running') return { outcome: 'apply', reason: 'ok', kind: i.kind };
    return { outcome: 'supersede', reason: 'api-contradicts', kind: i.kind };
  }

  if (expectsDeallocated(i.kind)) {
    // a down-fact (evicted/stopped/maintenance/...) is applied only if the VM actually reads down
    if (power === 'deallocated' || power === 'stopped') return { outcome: 'apply', reason: 'ok', kind: i.kind };
    // the event says down but the VM reads running → stale / out-of-order / forged → supersede (no stale write)
    return { outcome: 'supersede', reason: 'api-contradicts', kind: i.kind };
  }

  // deleted / unknown — applied as the recorded fact (no power assertion to contradict)
  return { outcome: 'apply', reason: 'ok', kind: i.kind };
}
