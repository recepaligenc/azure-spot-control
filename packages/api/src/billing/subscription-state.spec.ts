import { effectiveAccess, type SubscriptionState } from './subscription-state';

const NOW = new Date('2026-06-25T12:00:00Z');
const sub = (over: Partial<SubscriptionState>): SubscriptionState => ({ planTier: 'professional', status: 'active', ...over });

describe('billing/subscription-state — status → effective access (§4a)', () => {
  it('no subscription → Free, can grow', () => {
    expect(effectiveAccess(null, NOW)).toMatchObject({ entitlement: { maxServers: 1, maxUsers: 2 }, canGrow: true, reason: 'free-no-subscription' });
  });

  it('active/trialing → the paid tier, can grow', () => {
    expect(effectiveAccess(sub({ status: 'active' }), NOW)).toMatchObject({ entitlement: { maxServers: 10 }, canGrow: true });
    expect(effectiveAccess(sub({ status: 'trialing', planTier: 'standard' }), NOW)).toMatchObject({ entitlement: { maxServers: 5 }, canGrow: true });
  });

  it('incomplete → Free (payment never confirmed)', () => {
    expect(effectiveAccess(sub({ status: 'incomplete' }), NOW)).toMatchObject({ entitlement: { maxServers: 1 }, reason: 'incomplete-never-confirmed' });
  });

  describe('past_due — paid cap during grace, then read-only (never force-stop)', () => {
    it('within grace → paid tier + canGrow', () => {
      const s = sub({ status: 'past_due', currentPeriodEnd: new Date('2026-06-24T12:00:00Z') }); // 1d ago, grace 3d
      expect(effectiveAccess(s, NOW)).toMatchObject({ entitlement: { maxServers: 10 }, canGrow: true, reason: 'past_due-grace' });
    });
    it('past grace → paid tier kept but canGrow=false (read-only)', () => {
      const s = sub({ status: 'past_due', currentPeriodEnd: new Date('2026-06-20T12:00:00Z') }); // 5d ago, grace 3d
      expect(effectiveAccess(s, NOW)).toMatchObject({ entitlement: { maxServers: 10 }, canGrow: false, reason: 'past_due-readonly' });
    });
    it('no period end → immediate read-only', () => {
      expect(effectiveAccess(sub({ status: 'past_due', currentPeriodEnd: null }), NOW)).toMatchObject({ canGrow: false, reason: 'past_due-readonly' });
    });
  });

  describe('canceled — paid until period end, then Free (worker never deletes for billing)', () => {
    it('before period end → still the paid tier', () => {
      expect(effectiveAccess(sub({ status: 'canceled', currentPeriodEnd: new Date('2026-06-30T12:00:00Z') }), NOW)).toMatchObject({ entitlement: { maxServers: 10 }, reason: 'canceled-until-period-end' });
    });
    it('after period end → Free', () => {
      expect(effectiveAccess(sub({ status: 'canceled', currentPeriodEnd: new Date('2026-06-01T12:00:00Z') }), NOW)).toMatchObject({ entitlement: { maxServers: 1 }, canGrow: true, reason: 'canceled-reverted-free' });
    });
  });

  it('an unknown status fails closed to read-only Free', () => {
    expect(effectiveAccess({ planTier: 'professional', status: 'paused' as never }, NOW)).toMatchObject({ entitlement: { maxServers: 1 }, canGrow: false });
  });

  it('a corrupt stored tier on an active sub THROWS (never silently masks paid as Free)', () => {
    expect(() => effectiveAccess({ planTier: 'plat' as never, status: 'active' }, NOW)).toThrow(/corrupt plan tier/);
  });
});

describe('canceled + ended_at (owner rule 2026-07-19: an IMMEDIATE cancel is Free NOW)', () => {
  const NOW = new Date('2026-07-19T20:00:00Z');
  const FUTURE = new Date('2026-08-19T00:00:00Z');

  it('an immediately-ended subscription (endedAt in the past, period end in the future) is Free NOW', () => {
    const a = effectiveAccess({ planTier: 'enterprise', status: 'canceled', currentPeriodEnd: FUTURE, endedAt: new Date('2026-07-19T19:59:00Z') }, NOW);
    expect(a.reason).toBe('canceled-reverted-free');
    expect(a.entitlement.maxServers).toBe(1); // Free cap
  });

  it('a scheduled death (no endedAt yet, period end in the future) keeps the paid cap until period end — customer flow unchanged', () => {
    const a = effectiveAccess({ planTier: 'enterprise', status: 'canceled', currentPeriodEnd: FUTURE, endedAt: null }, NOW);
    expect(a.reason).toBe('canceled-until-period-end');
  });
});
