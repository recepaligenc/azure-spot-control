import { canTransition, isCompletable, isTerminal } from './bind-state-machine';

describe('bind-state-machine — legal onboarding transitions (design §6)', () => {
  describe('canTransition', () => {
    it('allows pending → installed → verified (the happy path)', () => {
      expect(canTransition('pending', 'installed')).toBe(true);
      expect(canTransition('installed', 'verified')).toBe(true);
    });

    it('allows installed → needs-attention (a partial install, NO silent downgrade)', () => {
      expect(canTransition('installed', 'needs-attention')).toBe(true);
    });

    it('allows needs-attention → verified (an EXPLICIT org-admin acceptance)', () => {
      expect(canTransition('needs-attention', 'verified')).toBe(true);
    });

    it('allows verified → needs-attention (a later re-check found revoked/insufficient perms)', () => {
      expect(canTransition('verified', 'needs-attention')).toBe(true);
    });

    it('REJECTS an illegal jump: expired → verified (a stale bind can never complete, A3)', () => {
      expect(canTransition('expired', 'verified')).toBe(false);
      expect(canTransition('expired', 'installed')).toBe(false);
    });

    it('REJECTS leaving a terminal failed state', () => {
      expect(canTransition('failed', 'installed')).toBe(false);
      expect(canTransition('failed', 'verified')).toBe(false);
    });

    it('REJECTS a no-op self-transition (a transition must be a real move)', () => {
      expect(canTransition('pending', 'pending')).toBe(false);
      expect(canTransition('verified', 'verified')).toBe(false);
    });
  });

  describe('isCompletable — the TTL + state gate at complete()', () => {
    const NOW = 1_000_000;
    it('a pending bind within its TTL is completable', () => {
      expect(isCompletable('pending', NOW, NOW + 1000)).toBe(true);
    });
    it('a needs-attention bind is completable (re-apply + re-check)', () => {
      expect(isCompletable('needs-attention', NOW, NOW + 1000)).toBe(true);
    });
    it('an EXPIRED-by-TTL bind is NOT completable even if state is pending (A3 replay close)', () => {
      expect(isCompletable('pending', NOW, NOW - 1)).toBe(false);
    });
    it('a verified / failed / expired bind is NOT completable', () => {
      expect(isCompletable('verified', NOW, NOW + 1000)).toBe(false);
      expect(isCompletable('failed', NOW, NOW + 1000)).toBe(false);
      expect(isCompletable('expired', NOW, NOW + 1000)).toBe(false);
    });
  });

  describe('isTerminal', () => {
    it('verified / failed / expired are terminal; pending / installed / needs-attention are not', () => {
      expect(isTerminal('verified')).toBe(true);
      expect(isTerminal('failed')).toBe(true);
      expect(isTerminal('expired')).toBe(true);
      expect(isTerminal('pending')).toBe(false);
      expect(isTerminal('installed')).toBe(false);
      expect(isTerminal('needs-attention')).toBe(false);
    });
  });
});
