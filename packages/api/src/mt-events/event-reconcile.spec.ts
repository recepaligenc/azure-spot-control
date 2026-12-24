import { reconcileDecision, type ReconcileInputs, type ReconcileLiveVm } from './event-reconcile';

const NONCE = 'n' + 'a'.repeat(24); // a well-formed account nonce
const VM_ID = '/subs/s/rg/r/providers/Microsoft.Compute/virtualMachines/box';

// A live VM as read back from ARM, claimed by THIS account's nonce, matching the payload (non-null builder).
function liveVm(over: Partial<ReconcileLiveVm> = {}): ReconcileLiveVm {
  return {
    azureId: VM_ID,
    name: 'box',
    tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE },
    priority: 'spot',
    powerState: 'deallocated',
    ...over,
  };
}

function inputs(over: Partial<ReconcileInputs> = {}): ReconcileInputs {
  return {
    kind: 'evicted',
    payloadVmAzureId: VM_ID,
    sourceSubscriptionId: 's',
    accountSubscriptionId: 's',
    accountNonce: NONCE,
    namePrefix: undefined,
    live: liveVm(),
    ...over,
  };
}

describe('reconcileDecision — event = trigger, API = truth (design §6.3; codex B3 + M12)', () => {
  describe('apply — API + the EXPLICIT nonce gate AGREE', () => {
    it('applies `evicted` when the VM reads deallocated, is spot, nonce-matched, ids agree', () => {
      const d = reconcileDecision(inputs());
      expect(d.outcome).toBe('apply');
      expect(d.kind).toBe('evicted');
    });

    it('applies `started` (recovery) when the VM reads running and the event is a start', () => {
      const d = reconcileDecision(inputs({ kind: 'started', live: liveVm({ powerState: 'running' }) }));
      expect(d.outcome).toBe('apply');
      expect(d.kind).toBe('started');
    });
  });

  describe('supersede — the API CONTRADICTS the event (stale / out-of-order / forged)', () => {
    it('supersedes an `evicted` event when the live VM actually reads running (no stale state applied)', () => {
      const d = reconcileDecision(inputs({ live: liveVm({ powerState: 'running' }) }));
      expect(d.outcome).toBe('supersede');
      expect(d.reason).toBe('api-contradicts');
    });
  });

  describe('hold — the API is UNREACHABLE: never apply a fact unconfirmed (codex B3 — the fail-closed fix)', () => {
    it('HOLDS (does not apply) when the live read returned null/unreachable', () => {
      const d = reconcileDecision(inputs({ live: null }));
      expect(d.outcome).toBe('hold');
      expect(d.reason).toBe('api-unreachable');
    });
  });

  describe('reject:not-managed — the nonce / id / subscription gate FAILS (T3/T5 cross-org defense)', () => {
    it('rejects when the live VM is claimed by ANOTHER org nonce (cross-org)', () => {
      const otherNonce = 'n' + 'b'.repeat(24);
      const d = reconcileDecision(inputs({ live: liveVm({ tags: { managedBy: 'spot-gatekeeper', spotOrg: otherNonce } }) }));
      expect(d.outcome).toBe('reject');
      expect(d.reason).toBe('not-managed');
    });

    it('rejects when the live VM is NOT managed by spot-gatekeeper at all', () => {
      const d = reconcileDecision(inputs({ live: liveVm({ tags: {} }) }));
      expect(d.outcome).toBe('reject');
      expect(d.reason).toBe('not-managed');
    });

    it('rejects when the live VM azureId does NOT match the payload (a payload naming another VM)', () => {
      const d = reconcileDecision(inputs({ payloadVmAzureId: '/subs/s/rg/r/providers/Microsoft.Compute/virtualMachines/OTHER' }));
      expect(d.outcome).toBe('reject');
      expect(d.reason).toBe('not-managed');
    });

    it('an EVICTION claimed for a non-spot VM is superseded — the API contradicts it; the box is not "unmanaged"', () => {
      const d = reconcileDecision(inputs({ live: liveVm({ priority: 'regular' }) }));
      expect(d.outcome).toBe('supersede');
      expect(d.reason).toBe('api-contradicts');
    });

    it.each([
      ['started', 'running'], ['externally-stopped', 'deallocated'], ['platform-maintenance', 'deallocated'],
      ['host-failure', 'deallocated'], ['deleted', 'deallocated'],
    ] as const)('an ON-DEMAND box\'s %s fact is applied like any managed box (ISLET (a), 2026-09-19)', (kind, powerState) => {
      const d = reconcileDecision(inputs({ kind, live: liveVm({ priority: 'regular', powerState }) }));
      expect(d).toEqual({ outcome: 'apply', reason: 'ok', kind });
    });
  });

  describe('subscription mismatch — the source binding does not match the account (422-class, design T3)', () => {
    it('rejects:sub-mismatch when the source subscription != the account subscription', () => {
      const d = reconcileDecision(inputs({ sourceSubscriptionId: 's', accountSubscriptionId: 'OTHER' }));
      expect(d.outcome).toBe('reject');
      expect(d.reason).toBe('sub-mismatch');
    });
  });

  describe('name-prefix gate (optional MANAGED_NAME_PREFIX)', () => {
    it('rejects:not-managed when the VM name fails the configured name prefix', () => {
      const d = reconcileDecision(inputs({ namePrefix: 'spot-', live: liveVm({ name: 'other-box' }) }));
      expect(d.outcome).toBe('reject');
      expect(d.reason).toBe('not-managed');
    });

    it('applies when the VM name passes the configured name prefix', () => {
      const d = reconcileDecision(inputs({ namePrefix: 'box', live: liveVm({ name: 'box' }) }));
      expect(d.outcome).toBe('apply');
    });
  });

  describe('non-eviction kinds are applied as their distinct fact (never relabeled to evicted)', () => {
    it('applies an `externally-stopped` fact as-is (distinct, not an eviction)', () => {
      const d = reconcileDecision(inputs({ kind: 'externally-stopped' }));
      expect(d.outcome).toBe('apply');
      expect(d.kind).toBe('externally-stopped');
    });
  });
});
