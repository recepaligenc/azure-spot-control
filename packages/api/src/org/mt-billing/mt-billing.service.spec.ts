import { MtBillingService } from './mt-billing.module';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

function make(over: { sub?: unknown; entitlement?: { maxUsers: number; maxServers: number }; seats?: number; boxes?: number } = {}) {
  const billing = {
    billingRootId: jest.fn(async () => 'root'),
    getSubscription: jest.fn(async () => over.sub ?? null),
    resolveAccess: jest.fn(async () => ({ entitlement: over.entitlement ?? { maxUsers: 10, maxServers: 5 }, canGrow: true })),
  };
  const entitlement = {
    countMembers: jest.fn(async () => over.seats ?? 0),
    countServers: jest.fn(async () => over.boxes ?? 0),
  };
  return { svc: new MtBillingService(billing as never, entitlement as never), billing, entitlement };
}

describe('MtBillingService — org subscription view (Wave 3 wiring)', () => {
  it('maps subscription + entitlement + counts to the billing view', async () => {
    const { svc, billing, entitlement } = make({
      sub: { planTier: 'standard', currentPeriodEnd: new Date('2026-07-01T00:00:00Z') },
      entitlement: { maxUsers: 10, maxServers: 5 },
      seats: 5,
      boxes: 16,
    });
    expect(await svc.get(ctx)).toEqual({
      plan: 'Standard', planTier: 'standard', seatsUsed: 5, seatsTotal: 10, managedBoxes: 16, boxesTotal: 5, canGrow: true, renews: '2026-07-01T00:00:00.000Z', pendingDowngradeTier: null, changeEffectiveAt: null, billingInterval: null,
    });
    expect(billing.billingRootId).toHaveBeenCalledWith('oeng');
    expect(entitlement.countMembers).toHaveBeenCalledWith('oeng');
    expect(entitlement.countServers).toHaveBeenCalledWith('oeng');
  });

  it('a free org (no subscription) → Free plan, null renews, the free seat cap', async () => {
    const { svc } = make({ sub: null, entitlement: { maxUsers: 2, maxServers: 1 }, seats: 1, boxes: 0 });
    const out = await svc.get(ctx);
    expect(out.plan).toBe('Free');
    expect(out.planTier).toBe('free');
    expect(out.renews).toBeNull();
    expect(out.seatsTotal).toBe(2);
  });

  it('enterprise unlimited seats → seatsTotal null (never a fabricated number)', async () => {
    const { svc } = make({ sub: { planTier: 'enterprise' }, entitlement: { maxUsers: Infinity, maxServers: Infinity }, seats: 50, boxes: 200 });
    const out = await svc.get(ctx);
    expect(out.seatsTotal).toBeNull();
    expect(out.managedBoxes).toBe(200);
    expect(out.boxesTotal).toBeNull(); // unlimited box cap → null, never a fabricated number (parity with seatsTotal)
  });

  /**
   * The screen offers a Monthly/Yearly choice and, since the owner's rule of 2026-09-24, a yearly plan may not
   * move to monthly. A screen that cannot SEE the current period keeps offering a button the server refuses.
   */
  it('exposes the period a PAID plan is billed on, so the screen can stop offering monthly to a yearly customer', async () => {
    const { svc } = make({ sub: { planTier: 'standard', billingInterval: 'year' }, entitlement: { maxUsers: 10, maxServers: 5 } });
    expect((await svc.get(ctx)).billingInterval).toBe('year');
  });

  it('a free org has no period, and an unrecorded one stays null rather than guessing monthly', async () => {
    expect((await make({ sub: null, entitlement: { maxUsers: 2, maxServers: 1 } }).svc.get(ctx)).billingInterval).toBeNull();
    expect((await make({ sub: { planTier: 'standard' }, entitlement: { maxUsers: 10, maxServers: 5 } }).svc.get(ctx)).billingInterval).toBeNull();
  });
});
