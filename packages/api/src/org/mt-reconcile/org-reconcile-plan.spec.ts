import { planVmReconcile } from './org-reconcile-plan';
import { MANAGED_BY_VALUE, TAG, type ManagedVm, type PowerState } from '../../azure/vm-tags';
import type { Now } from '../../reconcile-shared/desired-state';

const NONCE_A = 'n' + 'a'.repeat(24); // a well-formed account nonce (n + 24 hex)
const NONCE_B = 'n' + 'b'.repeat(24); // a DIFFERENT org's nonce

// A Wednesday 10:00, no holidays — schedule windows are irrelevant unless a VM carries schedule tags.
const NOW: Now = { weekdayIso: 3, minutes: 600, epochMs: Date.parse('2026-06-24T10:00:00Z'), dateIso: '2026-06-24', holidays: new Set() };

function vm(tags: Record<string, string>, powerState: PowerState = 'deallocated', name = 'spot-box'): ManagedVm {
  return { azureId: '/subs/x/rg/r/vm/' + name, name, resourceGroup: 'r', region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot', powerState, tags };
}
const managed = (extra: Record<string, string> = {}) => ({ [TAG.managedBy]: MANAGED_BY_VALUE, ...extra });

describe('planVmReconcile — the multi-tenant worker per-VM plan (isolation + intent + action)', () => {
  describe('org isolation gate (fails closed)', () => {
    it('CLAIMS a VM tagged with the reconciling account own nonce', () => {
      const p = planVmReconcile(vm(managed({ [TAG.spotOrg]: NONCE_A })), NONCE_A, undefined, NOW);
      expect(p.gate).toEqual({ ok: true, reason: 'ok' });
      expect(p.action).toBeDefined();
    });

    it('REJECTS a VM tagged for ANOTHER org — no intent, no action (the core multi-tenant boundary)', () => {
      const p = planVmReconcile(vm(managed({ [TAG.spotOrg]: NONCE_B })), NONCE_A, undefined, NOW);
      expect(p.gate).toEqual({ ok: false, reason: 'other-org' });
      expect(p.eff).toBeUndefined();
      expect(p.action).toBeUndefined();
    });

    it('REJECTS a managed-but-unclaimed VM (no spotOrg tag) — not yet any org', () => {
      const p = planVmReconcile(vm(managed()), NONCE_A, undefined, NOW);
      expect(p.gate.reason).toBe('no-org-tag');
      expect(p.action).toBeUndefined();
    });

    it('REJECTS when the VM is not managed by spot-gatekeeper at all', () => {
      const p = planVmReconcile(vm({ [TAG.spotOrg]: NONCE_A }), NONCE_A, undefined, NOW);
      expect(p.gate.reason).toBe('not-managed');
    });

    it('FAILS CLOSED on a malformed account nonce (never matches any VM)', () => {
      const p = planVmReconcile(vm(managed({ [TAG.spotOrg]: NONCE_A })), '   ', undefined, NOW);
      expect(p.gate.reason).toBe('account-has-no-nonce');
      expect(p.action).toBeUndefined();
    });

    it('applies the optional name-prefix gate AFTER the org checks pass', () => {
      const claimed = managed({ [TAG.spotOrg]: NONCE_A });
      expect(planVmReconcile(vm(claimed, 'deallocated', 'team-box'), NONCE_A, 'spot-', NOW).gate.reason).toBe('name-prefix');
      expect(planVmReconcile(vm(claimed, 'deallocated', 'spot-box'), NONCE_A, 'spot-', NOW).gate.ok).toBe(true);
    });
  });

  describe('intent + action for a CLAIMED VM', () => {
    const claim = (extra: Record<string, string> = {}) => managed({ [TAG.spotOrg]: NONCE_A, ...extra });

    it('default intent is stopped → a running VM is deallocated (safe scale-to-zero)', () => {
      const p = planVmReconcile(vm(claim(), 'running'), NONCE_A, undefined, NOW);
      expect(p.eff?.desired).toBe('stopped');
      expect(p.action).toBe('deallocate');
    });

    it('a manual run override starts a deallocated VM', () => {
      const p = planVmReconcile(vm(claim({ [TAG.manualOverride]: 'run' }), 'deallocated'), NONCE_A, undefined, NOW);
      expect(p.eff).toMatchObject({ desired: 'running', source: 'override' });
      expect(p.action).toBe('start');
    });

    it('no action when the VM is already in the desired state', () => {
      const p = planVmReconcile(vm(claim({ [TAG.manualOverride]: 'run' }), 'running'), NONCE_A, undefined, NOW);
      expect(p.action).toBe('none');
    });

    it('no action while the VM is transitioning (never re-issue mid-flight)', () => {
      const p = planVmReconcile(vm(claim({ [TAG.manualOverride]: 'run' }), 'starting'), NONCE_A, undefined, NOW);
      expect(p.action).toBe('none');
    });

    it('an open schedule window overrides the stopped default → start', () => {
      // Wed (day 3), open 09:00–17:00 → 10:00 is inside the window.
      const p = planVmReconcile(
        vm(claim({ [TAG.scheduleEnabled]: 'true', [TAG.openUk]: '09:00', [TAG.closeUk]: '17:00', [TAG.days]: '1,2,3,4,5' }), 'deallocated'),
        NONCE_A,
        undefined,
        NOW,
      );
      expect(p.eff).toMatchObject({ desired: 'running', source: 'schedule' });
      expect(p.action).toBe('start');
    });
  });
});
