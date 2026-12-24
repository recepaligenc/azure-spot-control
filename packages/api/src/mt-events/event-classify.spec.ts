import {
  classifyAzureLifecycle,
  SPOT_PREEMPTION_REASONS,
  isSpotPreemptionReason,
  type NormalizedAzureEvent,
} from './event-classify';

// A normalized Azure event — the ProviderEventAdapter's output shape, the pure classifier's INPUT (design §6.2).
function ev(over: Partial<NormalizedAzureEvent> = {}): NormalizedAzureEvent {
  return {
    operation: 'Microsoft.Compute/virtualMachines/deallocate/action',
    status: 'Succeeded',
    resourceHealthReason: null,
    callerKind: 'platform',
    vmPriority: 'spot',
    vmEvictionPolicy: 'Deallocate',
    livePowerState: 'deallocated',
    ...over,
  };
}

describe('classifyAzureLifecycle — the pure spot lifecycle classifier (design §6.2; DOMAIN §4 — do NOT collapse)', () => {
  describe('evicted REQUIRES positive spot-preemption evidence (codex M5/R2-M4) — never caller-identity alone', () => {
    it('classifies a spot deallocate WITH a preemption reason + deallocated as `evicted`', () => {
      const reason = SPOT_PREEMPTION_REASONS[0];
      expect(classifyAzureLifecycle(ev({ resourceHealthReason: reason, livePowerState: 'deallocated' }))).toBe('evicted');
    });

    it('does NOT classify a platform deallocate with NO recognizable reason as evicted — it is `unknown-platform-deallocate`', () => {
      expect(classifyAzureLifecycle(ev({ resourceHealthReason: null, callerKind: 'platform' }))).toBe(
        'unknown-platform-deallocate',
      );
    });

    it('does NOT classify a deallocate with a reason OUTSIDE the SPOT_PREEMPTION_REASONS allowlist as evicted', () => {
      expect(classifyAzureLifecycle(ev({ resourceHealthReason: 'SomeUnlistedReason' }))).not.toBe('evicted');
    });

    it('NEVER classifies a NON-spot VM as evicted even with a preemption reason (eviction is spot-only)', () => {
      const reason = SPOT_PREEMPTION_REASONS[0];
      expect(classifyAzureLifecycle(ev({ vmPriority: 'regular', resourceHealthReason: reason }))).not.toBe('evicted');
    });

    it('does NOT classify a preemption-reason event as evicted when the live VM still reads running (API-contradicted)', () => {
      const reason = SPOT_PREEMPTION_REASONS[0];
      // a still-running VM with a (stale) preemption signal is NOT evicted — reconcileDecision will supersede it
      expect(classifyAzureLifecycle(ev({ resourceHealthReason: reason, livePowerState: 'running' }))).not.toBe('evicted');
    });
  });

  describe('the DISTINCT non-eviction deallocate kinds (never collapsed into evicted)', () => {
    it('classifies a deallocate by the TOOL own service principal as `tool-stopped`', () => {
      expect(classifyAzureLifecycle(ev({ callerKind: 'tool-sp' }))).toBe('tool-stopped');
    });

    it('classifies a deallocate by a CUSTOMER principal outside the tool as `externally-stopped`', () => {
      expect(classifyAzureLifecycle(ev({ callerKind: 'customer' }))).toBe('externally-stopped');
    });

    it('classifies a maintenance/redeploy/repair reason as `platform-maintenance` (NOT evicted)', () => {
      expect(classifyAzureLifecycle(ev({ resourceHealthReason: 'PlatformMaintenance', callerKind: 'platform' }))).toBe(
        'platform-maintenance',
      );
    });

    it('classifies a Resource-Health host-failure reason as `host-failure` (NOT evicted)', () => {
      expect(classifyAzureLifecycle(ev({ resourceHealthReason: 'HostFailure', callerKind: 'platform' }))).toBe(
        'host-failure',
      );
    });
  });

  describe('start / delete / unknown', () => {
    it('classifies a successful start as `started`', () => {
      expect(
        classifyAzureLifecycle(
          ev({ operation: 'Microsoft.Compute/virtualMachines/start/action', livePowerState: 'running' }),
        ),
      ).toBe('started');
    });

    it('classifies a delete as `deleted`', () => {
      expect(classifyAzureLifecycle(ev({ operation: 'Microsoft.Compute/virtualMachines/delete/action' }))).toBe(
        'deleted',
      );
    });

    it('classifies an unrecognized operation as `unknown` (never silently dropped — §1.2)', () => {
      expect(classifyAzureLifecycle(ev({ operation: 'Microsoft.Compute/virtualMachines/capture/action' }))).toBe(
        'unknown',
      );
    });
  });

  describe('SPOT_PREEMPTION_REASONS allowlist (codex R2-M4 — the build-gated positive trigger)', () => {
    it('is a non-empty, named allowlist of reason strings', () => {
      expect(Array.isArray(SPOT_PREEMPTION_REASONS)).toBe(true);
      expect(SPOT_PREEMPTION_REASONS.length).toBeGreaterThan(0);
    });

    it('isSpotPreemptionReason is case-insensitive and rejects unlisted/blank/undefined reasons', () => {
      expect(isSpotPreemptionReason(SPOT_PREEMPTION_REASONS[0])).toBe(true);
      expect(isSpotPreemptionReason(SPOT_PREEMPTION_REASONS[0]!.toUpperCase())).toBe(true);
      expect(isSpotPreemptionReason('not-a-preemption-reason')).toBe(false);
      expect(isSpotPreemptionReason('')).toBe(false);
      expect(isSpotPreemptionReason(undefined)).toBe(false);
      expect(isSpotPreemptionReason(null)).toBe(false);
    });
  });

  describe('boundary / hostile input', () => {
    it('classifies an empty/garbage operation as `unknown` without throwing', () => {
      expect(classifyAzureLifecycle(ev({ operation: '' }))).toBe('unknown');
      expect(classifyAzureLifecycle(ev({ operation: '../../etc/passwd' }))).toBe('unknown');
    });

    it('a deallocate whose status is FAILED is not a lifecycle transition → `unknown` (no false evicted)', () => {
      const reason = SPOT_PREEMPTION_REASONS[0];
      expect(classifyAzureLifecycle(ev({ status: 'Failed', resourceHealthReason: reason }))).toBe('unknown');
    });
  });
});
