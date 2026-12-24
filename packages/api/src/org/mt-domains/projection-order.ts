/**
 * The M8↔M6 seam ordering rule (design §3.3) as a PURE reducer — the contract M6 implements when it projects M8's
 * `domain.*.v1` events into its wake-binding `host_registry`. Kept HERE (in M8's contract module) as a contract test
 * so the producer's guarantees are pinned: a poisoned/reordered/duplicated event can never mis-route.
 *
 * The bus is at-least-once AND out-of-order, so the rule is:
 *  (1) dedupe by `eventId` — apply each id once;
 *  (2) an OWNERSHIP event (verified/unverified) with `ownershipEpoch` ≤ the applied tombstone/state epoch is DROPPED;
 *      an `unverified` tombstone DOMINATES (a delayed lower-epoch enable cannot resurrect a disabled domain);
 *  (3) a box map/unmap is dropped if its `ownershipEpoch` < the domain's current epoch (a stale-domain mapping), and
 *      within an epoch the LATER per-host `mappingRevision` wins.
 * `at` / `correlationId` are trace/audit only — NEVER ordering (wall-clock skew across hops is not an order).
 */
import type { DomainEventV1 } from '../../../../contracts/src/m8-domains';

export interface HostBinding {
  boxAzureId: string;
  enabled: boolean;
  epoch: number;
  revision: number;
}

export interface ProjectionState {
  appliedEventIds: string[]; // bounded dedupe ledger (the relay/consumer trims it in practice)
  ownershipEpoch: number;
  ownership: 'verifying' | 'verified' | 'unverified';
  hosts: Record<string, HostBinding>;
}

const DEDUPE_LEDGER_MAX = 4096; // keep the ledger bounded (a real consumer uses a TTL set; this is the pure model)

/** Apply one event to the projection, honoring the ordering rule. Returns a NEW state (immutable reducer). */
export function applyDomainEvent(state: ProjectionState, event: DomainEventV1): ProjectionState {
  // (1) dedupe by eventId
  if (state.appliedEventIds.includes(event.eventId)) return state;
  const appliedEventIds = [...state.appliedEventIds, event.eventId].slice(-DEDUPE_LEDGER_MAX);
  const next: ProjectionState = { ...state, appliedEventIds, hosts: { ...state.hosts } };

  switch (event.type) {
    case 'domain.verified.v1': {
      // (2) drop a ≤-epoch ownership event (a tombstone/state at >= epoch dominates)
      if (event.ownershipEpoch <= next.ownershipEpoch) return next;
      next.ownershipEpoch = event.ownershipEpoch;
      next.ownership = 'verified';
      return next;
    }
    case 'domain.unverified.v1': {
      // a tombstone dominates ties too (≤): an unverified at the SAME epoch as a verified disables (deny wins)
      if (event.ownershipEpoch < next.ownershipEpoch) return next;
      next.ownershipEpoch = event.ownershipEpoch;
      next.ownership = 'unverified';
      return next;
    }
    case 'domain.box-mapped.v1': {
      if (event.ownershipEpoch < next.ownershipEpoch) return next; // (3) stale-domain mapping dropped
      const cur = next.hosts[event.host];
      if (cur && cur.epoch === event.ownershipEpoch && cur.revision >= event.mappingRevision) return next; // later wins
      next.hosts[event.host] = {
        boxAzureId: event.boxAzureId,
        enabled: event.enabled,
        epoch: event.ownershipEpoch,
        revision: event.mappingRevision,
      };
      return next;
    }
    case 'domain.box-unmapped.v1': {
      if (event.ownershipEpoch < next.ownershipEpoch) return next;
      const cur = next.hosts[event.host];
      if (cur && cur.epoch === event.ownershipEpoch && cur.revision >= event.mappingRevision) return next; // later wins
      // record the unmap as a disabled binding at this revision so a delayed earlier map can't resurrect it
      next.hosts[event.host] = {
        boxAzureId: cur?.boxAzureId ?? '',
        enabled: false,
        epoch: event.ownershipEpoch,
        revision: event.mappingRevision,
      };
      return next;
    }
    case 'cert.lifecycle.v1':
      // cert events do not change the routing projection (the consumer that handles TLS re-reads M8 state — §3.3)
      return next;
    default:
      return next;
  }
}

/**
 * Whether a host actually ROUTES in the projection — the kill-switch semantics M6 applies. A host routes only when:
 *  - the domain ownership is `verified` (an `unverified` tombstone disables ALL hosts under the domain — §3.3), AND
 *  - the host's binding is at the CURRENT ownership epoch (a stale-domain host entry never routes), AND
 *  - the host binding is enabled (not unmapped).
 * So a delayed lower-epoch map can never re-route a domain a higher-epoch unverified disabled.
 */
export function isHostRoutable(state: ProjectionState, host: string): boolean {
  if (state.ownership !== 'verified') return false;
  const binding = state.hosts[host];
  return !!binding && binding.enabled && binding.epoch >= state.ownershipEpoch;
}
