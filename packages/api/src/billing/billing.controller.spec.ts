import { BadRequestException } from '@nestjs/common';
import Stripe from 'stripe';
import { StripeWebhookController, BillingController } from './billing.controller';
import { StripeService } from './stripe.service';

function fakeStripe(priceMap: Record<string, 'standard' | 'professional' | 'enterprise'>, event?: Stripe.Event, throwSig = false) {
  return {
    priceMap,
    constructWebhookEvent: () => {
      if (throwSig) throw new Stripe.errors.StripeSignatureVerificationError('header', 'payload');
      return event!;
    },
  } as unknown as StripeService;
}
const subEvent = (over: Partial<Stripe.Subscription> & { metadata?: Record<string, string> }): Stripe.Event =>
  ({ id: 'evt_1', type: 'customer.subscription.updated', created: 1_750_000_000, data: { object: { status: 'active', items: { data: [{ price: { id: 'price_pro' } }] }, customer: 'cus_1', id: 'sub_1', current_period_end: 1_800_000_000, ...over } } } as unknown as Stripe.Event);

beforeAll(() => { process.env.APP_BASE_URL = 'https://app.test'; }); // required for checkout URL building
afterAll(() => { delete process.env.APP_BASE_URL; });

const WEBHOOK_MONGO = { registryCollection: () => ({ updateOne: async () => ({ matchedCount: 0 }), findOne: async () => null }) } as never;

describe('StripeWebhookController — the entitlement writer', () => {
  it('applies a subscription event to the org from metadata.rootOrgId', async () => {
    const billing = { applyStripeSubscription: jest.fn().mockResolvedValue({ applied: true }), getSubscription: jest.fn().mockResolvedValue(null) };
    const ctrl = new StripeWebhookController(fakeStripe({ price_pro: 'professional' }, subEvent({ metadata: { rootOrgId: 'oRoot' } })), billing as never, WEBHOOK_MONGO);
    const res = await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    expect(res).toEqual({ received: true });
    expect(billing.applyStripeSubscription).toHaveBeenCalledWith('oRoot', expect.objectContaining({ planTier: 'professional', status: 'active' }), 'evt_1', new Date(1_750_000_000 * 1000));
  });

  it('a bad signature → 400, no write', async () => {
    const billing = { applyStripeSubscription: jest.fn(), getSubscription: jest.fn().mockResolvedValue(null) };
    const ctrl = new StripeWebhookController(fakeStripe({}, undefined, true), billing as never, WEBHOOK_MONGO);
    await expect(ctrl.webhook({ rawBody: Buffer.from('x') } as never, 'bad')).rejects.toBeInstanceOf(BadRequestException);
    expect(billing.applyStripeSubscription).not.toHaveBeenCalled();
  });

  it('ignores (200, no write) an event missing rootOrgId metadata or a known price', async () => {
    const billing = { applyStripeSubscription: jest.fn(), getSubscription: jest.fn().mockResolvedValue(null) };
    const noMeta = new StripeWebhookController(fakeStripe({ price_pro: 'professional' }, subEvent({})), billing as never, WEBHOOK_MONGO);
    expect(await noMeta.webhook({ rawBody: Buffer.from('{}') } as never, 'sig')).toEqual({ received: true });
    const unknownPrice = new StripeWebhookController(fakeStripe({}, subEvent({ metadata: { rootOrgId: 'oRoot' } })), billing as never, WEBHOOK_MONGO);
    expect(await unknownPrice.webhook({ rawBody: Buffer.from('{}') } as never, 'sig')).toEqual({ received: true });
    expect(billing.applyStripeSubscription).not.toHaveBeenCalled();
  });

  it('ignores non-subscription event types (no write)', async () => {
    const billing = { applyStripeSubscription: jest.fn(), getSubscription: jest.fn().mockResolvedValue(null) };
    const evt = { id: 'evt_2', type: 'invoice.paid', created: 1, data: { object: {} } } as unknown as Stripe.Event;
    const ctrl = new StripeWebhookController(fakeStripe({ price_pro: 'professional' }, evt), billing as never, WEBHOOK_MONGO);
    expect(await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig')).toEqual({ received: true });
    expect(billing.applyStripeSubscription).not.toHaveBeenCalled();
  });
});

describe('BillingController.me', () => {
  it('returns the org plan + entitlement + canGrow', async () => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue({ planTier: 'standard', status: 'active' }),
      resolveAccess: jest.fn().mockResolvedValue({ entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active' }),
    };
    const entitlement = { countMembers: jest.fn().mockResolvedValue(3), countServers: jest.fn().mockResolvedValue(2) };
    const ctrl = new BillingController(billing as never, {} as never, entitlement as never);
    expect(await ctrl.me({ orgId: 'oChild' } as never)).toEqual({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 3, servers: 2 } });
  });

  it('reports Free for an org with no subscription', async () => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue(null),
      resolveAccess: jest.fn().mockResolvedValue({ entitlement: { maxServers: 1, maxUsers: 2 }, canGrow: true, reason: 'free-no-subscription' }),
    };
    const entitlement = { countMembers: jest.fn().mockResolvedValue(1), countServers: jest.fn().mockResolvedValue(0) };
    const ctrl = new BillingController(billing as never, {} as never, entitlement as never);
    expect(await ctrl.me({ orgId: 'oRoot' } as never)).toMatchObject({ planTier: 'free', status: 'none', usage: { users: 1 } });
  });
});

describe('StripeService (config)', () => {
  it('builds a priceMap from env + reports disabled when no key', () => {
    delete process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_PRICE_STANDARD = 'price_std';
    const svc = new StripeService();
    expect(svc.enabled()).toBe(false);
    expect(svc.priceMap).toMatchObject({ price_std: 'standard' });
  });

  it('createCheckoutSession throws (503) when Stripe is unconfigured', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const svc = new StripeService();
    await expect(svc.createCheckoutSession('oRoot', 'standard', 's', 'c')).rejects.toThrow(/not configured|no Stripe price/);
  });
});

describe('BillingController.downgrade (§4b — schedules at period end, never applies now)', () => {
  const mkCtrl = (over: { sub?: unknown; servers?: number; users?: number; stripe?: Record<string, jest.Mock> }) => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue(
        over.sub === undefined
          ? { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', currentPeriodEnd: new Date('2026-08-19T14:42:31.000Z') }
          : over.sub,
      ),
      recordPendingDowngrade: jest.fn().mockResolvedValue(undefined),
    };
    const stripe = {
      cancelAtPeriodEnd: jest.fn().mockResolvedValue({ effectiveAt: new Date('2026-08-19T14:42:31.000Z') }),
      scheduleDowngrade: jest.fn().mockResolvedValue({ effectiveAt: new Date('2026-08-19T14:42:31.000Z') }),
      priceForTier: jest.fn().mockReturnValue('price_std'),
      ...over.stripe,
    };
    const entitlement = {
      countServers: jest.fn().mockResolvedValue(over.servers ?? 1),
      countMembers: jest.fn().mockResolvedValue(over.users ?? 1),
    };
    return { ctrl: new BillingController(billing as never, stripe as never, entitlement as never), billing, stripe };
  };

  it('a YEARLY customer dropping a tier stays YEARLY — a downgrade may not also shorten the period', async () => {
    const { ctrl, stripe } = mkCtrl({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'year' } });
    await ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never);
    expect(stripe.priceForTier).toHaveBeenCalledWith('standard', 'year');
  });

  it('a YEARLY customer asking to drop a tier AND go monthly is refused (400), nothing scheduled', async () => {
    const { ctrl, stripe } = mkCtrl({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'year' } });
    await expect(ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'standard', interval: 'month' } as never))
      .rejects.toMatchObject({ status: 400 });
    expect(stripe.scheduleDowngrade).not.toHaveBeenCalled();
  });

  it('cancelling a YEARLY plan to Free is still allowed — it ends at period end, unrefunded (the owner\'s refund rule)', async () => {
    const { ctrl, stripe } = mkCtrl({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'year' } });
    await ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'free' } as never);
    expect(stripe.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1');
  });

  it('free target → cancel_at_period_end + pending marker recorded, entitlement untouched', async () => {
    const { ctrl, billing, stripe } = mkCtrl({});
    const res = await ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'free' } as never);
    expect(stripe.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1');
    expect(stripe.scheduleDowngrade).not.toHaveBeenCalled();
    expect(billing.recordPendingDowngrade).toHaveBeenCalledWith('oRoot', 'free');
    expect(res).toEqual({ scheduled: true, tier: 'free', effectiveAt: '2026-08-19T14:42:31.000Z' });
  });

  it('lower paid target → subscription schedule on the target price + pending marker', async () => {
    const { ctrl, billing, stripe } = mkCtrl({});
    const res = await ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never);
    expect(stripe.scheduleDowngrade).toHaveBeenCalledWith('sub_1', 'price_std');
    expect(stripe.cancelAtPeriodEnd).not.toHaveBeenCalled();
    expect(billing.recordPendingDowngrade).toHaveBeenCalledWith('oRoot', 'standard');
    expect(res.scheduled).toBe(true);
  });

  it('400 when the target is not LOWER than the current tier — no Stripe call, no marker', async () => {
    const { ctrl, billing, stripe } = mkCtrl({ sub: { planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_1' } });
    await expect(ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'professional' } as never)).rejects.toMatchObject({ status: 400 });
    expect(stripe.scheduleDowngrade).not.toHaveBeenCalled();
    expect(stripe.cancelAtPeriodEnd).not.toHaveBeenCalled();
    expect(billing.recordPendingDowngrade).not.toHaveBeenCalled();
  });

  it('400 when there is no active paid subscription — no side effects', async () => {
    const { ctrl, stripe } = mkCtrl({ sub: null });
    await expect(ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'free' } as never)).rejects.toMatchObject({ status: 400 });
    expect(stripe.cancelAtPeriodEnd).not.toHaveBeenCalled();
  });

  it('409 when current usage exceeds the target plan (§3: never orphan servers/users) — no side effects', async () => {
    const { ctrl, billing, stripe } = mkCtrl({ servers: 7, users: 3 }); // 7 boxes do not fit standard (5)
    await expect(ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 409 });
    expect(stripe.scheduleDowngrade).not.toHaveBeenCalled();
    expect(billing.recordPendingDowngrade).not.toHaveBeenCalled();
  });

  it('503 when the target paid tier has no configured price — no marker recorded', async () => {
    const { ctrl, billing } = mkCtrl({ stripe: { priceForTier: jest.fn().mockReturnValue(null) } });
    await expect(ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 503 });
    expect(billing.recordPendingDowngrade).not.toHaveBeenCalled();
  });

  it('the DOWNGRADE path obeys the same rule — the sweep that found it is why this test exists', async () => {
    /**
     * §1.6 rule 1: an accepted finding describes a defect SHAPE, not one line. The first repair patched the upgrade
     * and left the downgrade reading the mirror directly — and a downgrade is the more dangerous of the two, because
     * it is the one call a yearly customer makes that could ALSO shorten their period. Found by sweeping every
     * consumer, not by the reviewer.
     */
    const { ctrl } = mkCtrl({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', needsReconcile: true } });
    await expect((ctrl as unknown as { downgrade: (c: never, d: never) => Promise<unknown> })
      .downgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never))
      .rejects.toThrow(/billing period could not be confirmed/);
  });

});

describe('BillingController — in-place prorated upgrade + first-checkout guard (§4b)', () => {
  const mk = (over: { sub?: unknown; stripe?: Record<string, jest.Mock> } = {}) => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue(
        over.sub === undefined ? { planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month' } : over.sub,
      ),
      recordPendingDowngrade: jest.fn().mockResolvedValue(undefined),
      recordBillingInterval: jest.fn().mockResolvedValue(undefined),
      reserveCheckout: jest.fn().mockResolvedValue({ token: 'tok1', supersededSessionId: null, supersededIntent: null }),
      recordCheckoutIntent: jest.fn().mockResolvedValue(true),
      releaseCheckoutReservation: jest.fn().mockResolvedValue(undefined),
      attachCheckoutSession: jest.fn().mockResolvedValue(true),
    };
    const stripe = {
      priceForTier: jest.fn().mockReturnValue('price_pro'),
      upgradeSubscription: jest.fn().mockResolvedValue(undefined),
      previewUpgrade: jest.fn().mockResolvedValue({ amountDue: 3450, currency: 'usd' }),
      createCheckoutSession: jest.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/x', sessionId: 'cs_1' }),
      neutralizeCheckoutSession: jest.fn().mockResolvedValue(undefined),
      priceCatalog: jest.fn().mockResolvedValue({ standard: { month: { amount: 1900, currency: 'usd' } } }),
      isTestMode: jest.fn().mockReturnValue(true),
      ...over.stripe,
    };
    return { ctrl: new BillingController(billing as never, stripe as never, {} as never), billing, stripe };
  };

  it('upgrade: updates the EXISTING subscription in place with the interval price + clears any pending downgrade', async () => {
    const { ctrl, billing, stripe } = mk();
    const res = await ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'year' } as never);
    expect(stripe.priceForTier).toHaveBeenCalledWith('professional', 'year');
    expect(stripe.upgradeSubscription).toHaveBeenCalledWith('sub_1', 'price_pro', undefined);
    expect(stripe.createCheckoutSession).not.toHaveBeenCalled(); // never a second Checkout/subscription
    expect(billing.recordPendingDowngrade).toHaveBeenCalledWith('oRoot', null);
    expect(res).toEqual({ accepted: true, tier: 'professional' });
  });

  /**
   * FINDING 1 (cross-model review, 2026-09-25). The period rule (D16) reads `billingInterval` from the Mongo
   * mirror, and only the webhook ever wrote it — so between a month→year upgrade and that webhook arriving the
   * mirror still said `month`. A second upgrade in that window, with no explicit interval, resolved to `month`
   * and put a customer who had just paid for a year back onto monthly billing: the exact outcome D16 exists to
   * prevent, reached around the rule instead of through it.
   */
  it('upgrade RECORDS the period it just applied, so the next call cannot resolve from the superseded value', async () => {
    const { ctrl, billing } = mk();
    await ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'year' } as never);
    expect(billing.recordBillingInterval).toHaveBeenCalledWith('oRoot', 'year');
  });

  it('a same-tier month→year upgrade records the year too — that call exists ONLY to lengthen the period', async () => {
    const { ctrl, billing } = mk();
    await ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'standard', interval: 'year' } as never);
    expect(billing.recordBillingInterval).toHaveBeenCalledWith('oRoot', 'year');
  });

  it('a KNOWINGLY STALE mirror reads as UNKNOWN, so an unspecified request cannot shorten a paid year', async () => {
    /**
     * ROUND-2 FINDING. Recording the interval fixed the sequential case and left the invariant breakable: a monthly
     * webhook created BEFORE the upgrade still passes the strictly-newer filter and restores `month`. The record
     * marks itself `needsReconcile` in exactly that situation, and D16 already refuses on an unconfirmed period —
     * so the fix is to believe the record when it says it does not know.
     */
    const { ctrl } = mk({ sub: { planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', needsReconcile: true } });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional' } as never))
      .rejects.toThrow(/billing period could not be confirmed/);
  });

  it('...but asking for YEAR explicitly still works from that same stale state — lengthening shortens nothing', async () => {
    const { ctrl, billing } = mk({ sub: { planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', needsReconcile: true } });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'year' } as never)).resolves.toMatchObject({ accepted: true });
    expect(billing.recordBillingInterval).toHaveBeenCalledWith('oRoot', 'year');
  });

  it('records nothing when Stripe REFUSED the upgrade — the mirror must never claim a period Stripe did not apply', async () => {
    const { ctrl, billing } = mk({ stripe: { upgradeSubscription: jest.fn().mockRejectedValue(new Error('card declined')) } });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'year' } as never)).rejects.toThrow('card declined');
    expect(billing.recordBillingInterval).not.toHaveBeenCalled();
  });

  it('upgrade-preview returns Stripe\'s prorated amount without any side effect', async () => {
    const { ctrl, stripe, billing } = mk();
    const res = await ctrl.upgradePreview({ orgId: 'oRoot' } as never, 'professional', 'month');
    expect(res).toEqual({ amountDue: 3450, currency: 'usd' });
    expect(stripe.upgradeSubscription).not.toHaveBeenCalled();
    expect(billing.recordPendingDowngrade).not.toHaveBeenCalled();
  });

  it('upgrade 400 when the target is not HIGHER than the current tier — no Stripe call', async () => {
    const { ctrl, stripe } = mk({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1' } });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional' } as never)).rejects.toMatchObject({ status: 400 });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 400 });
    expect(stripe.upgradeSubscription).not.toHaveBeenCalled();
  });

  /**
   * THE BILLING PERIOD MAY LENGTHEN, NEVER SHORTEN (owner decision 2026-09-24; finding
   * `annual-to-monthly-upgrade-accepted`). Before this, a yearly customer moving up a tier was silently put on a
   * MONTHLY price: the year they had paid for was credited back as a negative proration and the shortened period
   * was invoiced as an upgrade. The tier check could not see it, because the tier really did go up.
   */
  describe('the billing period (owner rule: yearly may not become monthly)', () => {
    const yearly = (over: Record<string, unknown> = {}) => ({ planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'year', ...over });

    it('a YEARLY customer moving up a tier stays YEARLY when no interval is asked for', async () => {
      const { ctrl, stripe } = mk({ sub: yearly() });
      await ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional' } as never);
      expect(stripe.priceForTier).toHaveBeenCalledWith('professional', 'year');
    });

    it('a YEARLY customer asking for MONTHLY is refused (400) and no money moves', async () => {
      const { ctrl, stripe } = mk({ sub: yearly() });
      await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'month' } as never))
        .rejects.toMatchObject({ status: 400 });
      expect(stripe.priceForTier).not.toHaveBeenCalled();
      expect(stripe.upgradeSubscription).not.toHaveBeenCalled();
    });

    it('the PREVIEW refuses it the same way — it may never quote a price the upgrade would not charge', async () => {
      const { ctrl, stripe } = mk({ sub: yearly() });
      await expect(ctrl.upgradePreview({ orgId: 'oRoot' } as never, 'professional', 'month'))
        .rejects.toMatchObject({ status: 400 });
      expect(stripe.previewUpgrade).not.toHaveBeenCalled();
    });

    it('MONTHLY → YEARLY on the SAME tier is an upgrade (the owner allows lengthening)', async () => {
      const { ctrl, stripe } = mk({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month' } });
      const res = await ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'year' } as never);
      expect(stripe.priceForTier).toHaveBeenCalledWith('professional', 'year');
      expect(stripe.upgradeSubscription).toHaveBeenCalledWith('sub_1', 'price_pro', undefined);
      expect(res).toEqual({ accepted: true, tier: 'professional' });
    });

    it('the same tier on the same period is still not an upgrade (400, no Stripe call)', async () => {
      const { ctrl, stripe } = mk({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month' } });
      await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'month' } as never))
        .rejects.toMatchObject({ status: 400 });
      expect(stripe.upgradeSubscription).not.toHaveBeenCalled();
    });

    it('an UNRECORDED period refuses rather than assuming monthly — the assumption is what shortened a paid year', async () => {
      const { ctrl, stripe } = mk({ sub: { planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_1' } });
      await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional' } as never))
        .rejects.toMatchObject({ status: 400 });
      expect(stripe.upgradeSubscription).not.toHaveBeenCalled();
      // ...and asking for YEARLY explicitly still works from that state: lengthening can shorten nothing.
      await ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', interval: 'year' } as never);
      expect(stripe.priceForTier).toHaveBeenCalledWith('professional', 'year');
    });
  });

  it('upgrade 400 with no live subscription (canceled or absent) — checkout is the right door', async () => {
    const { ctrl } = mk({ sub: null });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional' } as never)).rejects.toMatchObject({ status: 400 });
    const canceled = mk({ sub: { planTier: 'standard', status: 'canceled', stripeSubscriptionId: 'sub_1' } });
    await expect(canceled.ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional' } as never)).rejects.toMatchObject({ status: 400 });
  });

  it('checkout 409 while a live subscription exists (a second Checkout would double-subscribe)', async () => {
    const { ctrl, stripe } = mk();
    await expect(ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'professional' } as never)).rejects.toMatchObject({ status: 409 });
    expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('checkout passes for a Free org (no sub) with the chosen interval', async () => {
    const { ctrl, stripe } = mk({ sub: null });
    const res = await ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'standard', interval: 'year' } as never);
    expect(res).toEqual({ url: 'https://checkout.stripe.com/x' });
    expect(stripe.createCheckoutSession).toHaveBeenCalledWith('oRoot', 'standard', expect.any(String), expect.any(String), 'year', 'cs-tok1'); // idempotency key = replayable create (codex R4)
  });

  it('prices exposes the Stripe-sourced catalog', async () => {
    const { ctrl } = mk();
    expect(await ctrl.prices()).toEqual({ prices: { standard: { month: { amount: 1900, currency: 'usd' } } }, testMode: true });
  });
});

describe('BillingController — codex R1 hardening (preview binding · compensation · status matrix)', () => {
  const mk2 = (over: { sub?: unknown; stripe?: Record<string, jest.Mock> } = {}) => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue(
        over.sub === undefined ? { planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month' } : over.sub,
      ),
      recordPendingDowngrade: jest.fn().mockResolvedValue(undefined),
      recordBillingInterval: jest.fn().mockResolvedValue(undefined),
      reserveCheckout: jest.fn().mockResolvedValue({ token: 'tok1', supersededSessionId: null, supersededIntent: null }),
      recordCheckoutIntent: jest.fn().mockResolvedValue(true),
      releaseCheckoutReservation: jest.fn().mockResolvedValue(undefined),
      attachCheckoutSession: jest.fn().mockResolvedValue(true),
    };
    const stripe = {
      priceForTier: jest.fn().mockReturnValue('price_x'),
      upgradeSubscription: jest.fn().mockResolvedValue(undefined),
      previewUpgrade: jest.fn().mockResolvedValue({ amountDue: 100, currency: 'usd', prorationDate: 1234 }),
      cancelAtPeriodEnd: jest.fn().mockResolvedValue({ effectiveAt: new Date('2026-08-19T00:00:00Z') }),
      scheduleDowngrade: jest.fn().mockResolvedValue({ effectiveAt: new Date('2026-08-19T00:00:00Z') }),
      createCheckoutSession: jest.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/x', sessionId: 'cs_1' }),
      neutralizeCheckoutSession: jest.fn().mockResolvedValue(undefined),
      ...over.stripe,
    };
    const entitlement = { countServers: jest.fn().mockResolvedValue(1), countMembers: jest.fn().mockResolvedValue(1) };
    return { ctrl: new BillingController(billing as never, stripe as never, entitlement as never), billing, stripe };
  };

  it('an EXPIRED preview prorationDate → 400, no Stripe call (the shown amount must be the charged amount)', async () => {
    const { ctrl, stripe } = mk2();
    const stale = Math.floor(Date.now() / 1000) - 7200; // 2h old
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', prorationDate: stale } as never)).rejects.toMatchObject({ status: 400 });
    expect(stripe.upgradeSubscription).not.toHaveBeenCalled();
  });

  it('a FRESH prorationDate is passed through to the Stripe update (preview↔charge binding)', async () => {
    const { ctrl, stripe } = mk2();
    const fresh = Math.floor(Date.now() / 1000) - 30;
    await ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'professional', prorationDate: fresh } as never);
    expect(stripe.upgradeSubscription).toHaveBeenCalledWith('sub_1', 'price_x', fresh);
  });

  it('TRUTHFUL MARKER: a failed upgrade that destroyed a pending downgrade CLEARS the marker and SAYS so (409)', async () => {
    const { ctrl, billing, stripe } = mk2({
      sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', pendingDowngradeTier: 'standard' },
      stripe: { upgradeSubscription: jest.fn().mockRejectedValue(Object.assign(new Error('card declined'), { pendingChangeDestroyed: true })) },
    });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'enterprise' } as never)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/downgrade to standard was cleared.*card declined/),
    });
    expect(billing.recordPendingDowngrade).toHaveBeenCalledWith('oRoot', null); // the marker now tells the truth
    expect(stripe.scheduleDowngrade).not.toHaveBeenCalled(); // no unreliable silent restore
  });

  it('a failed upgrade with NO pending downgrade rethrows the original error unchanged', async () => {
    const { ctrl, billing } = mk2({ stripe: { upgradeSubscription: jest.fn().mockRejectedValue(new Error('card declined')) } });
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'enterprise' } as never)).rejects.toThrow('card declined');
    expect(billing.recordPendingDowngrade).not.toHaveBeenCalled();
  });

  it('a downgrade failing AFTER the destructive step (pendingChangeDestroyed) resets the marker + 409', async () => {
    const destroyed = Object.assign(new Error('stripe hiccup'), { pendingChangeDestroyed: true });
    const { ctrl, billing } = mk2({
      sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', pendingDowngradeTier: 'free' },
      stripe: { scheduleDowngrade: jest.fn().mockRejectedValue(destroyed) },
    });
    await expect(ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 409 });
    expect(billing.recordPendingDowngrade).toHaveBeenCalledWith('oRoot', null);
  });

  it('checkout expires a superseded (taken-over) session and re-checks the sub after reserving (TOCTOU)', async () => {
    const { ctrl, billing, stripe } = mk2({ sub: null });
    (billing.reserveCheckout as jest.Mock).mockResolvedValue({ token: 'tok2', supersededSessionId: 'cs_old', supersededIntent: null });
    (billing.getSubscription as jest.Mock)
      .mockResolvedValueOnce(null) // the pre-reserve guard read
      .mockResolvedValueOnce({ planTier: 'standard', status: 'active', stripeSubscriptionId: 'sub_9' }); // a webhook landed meanwhile
    await expect(ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 409 });
    expect(stripe.neutralizeCheckoutSession).toHaveBeenCalledWith('cs_old');
    expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
    expect(billing.releaseCheckoutReservation).toHaveBeenCalledWith('oRoot', 'tok2');
  });

  it('STATUS MATRIX: past_due cannot upgrade or paid-downgrade, but CAN still cancel to free', async () => {
    const pastDue = { planTier: 'professional', status: 'past_due', stripeSubscriptionId: 'sub_1' };
    const a = mk2({ sub: pastDue });
    await expect(a.ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'enterprise' } as never)).rejects.toMatchObject({ status: 400 });
    const b = mk2({ sub: pastDue });
    await expect(b.ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 400 });
    const c = mk2({ sub: pastDue });
    const res = await c.ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'free' } as never);
    expect(res.scheduled).toBe(true);
    expect(c.stripe.cancelAtPeriodEnd).toHaveBeenCalled();
  });

  it('downgrade effectiveAt comes from STRIPE truth, not the webhook mirror', async () => {
    const { ctrl } = mk2({ sub: { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', currentPeriodEnd: new Date('2001-01-01') } });
    const res = await ctrl.downgrade({ orgId: 'oRoot' } as never, { tier: 'free' } as never);
    expect(res.effectiveAt).toBe('2026-08-19T00:00:00.000Z'); // the retrieve-time value, not the stale mirror
  });

  it('checkout reserves the root first and PRESERVES the reservation on a failed create (intent = replay pointer, codex R5)', async () => {
    const { ctrl, billing } = mk2({
      sub: null,
      stripe: { createCheckoutSession: jest.fn().mockRejectedValue(new Error('stripe down')) },
    });
    await expect(ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toThrow('stripe down');
    expect(billing.reserveCheckout).toHaveBeenCalledWith('oRoot');
    // SUPERSEDED semantics (codex R5): an ambiguous create failure keeps the doc + intent for idempotent replay
    expect(billing.releaseCheckoutReservation).not.toHaveBeenCalled();
  });
});

describe('StripeWebhookController — same-second reconciliation (codex R2)', () => {
  const evt = subEvent({ metadata: { rootOrgId: 'oRoot' } });
  const mkHook = (applyResult: Record<string, unknown>, needsReconcile = true) => {
    const billing = {
      applyStripeSubscription: jest.fn().mockResolvedValue(applyResult),
      applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
      getSubscription: jest.fn().mockResolvedValue({ needsReconcile, stripeSubscriptionId: 'sub_1', planTier: 'professional', status: 'active' }),
    };
    const stripe = Object.assign(fakeStripe({ price_pro: 'professional' }, evt), {
      retrieveSubscription: jest.fn().mockResolvedValue({
        id: 'sub_1', status: 'active', customer: 'cus_1', cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_pro' }, current_period_end: 1_800_000_000 }] },
      }),
    });
    return { ctrl: new StripeWebhookController(stripe as never, billing as never, WEBHOOK_MONGO), billing, stripe };
  };

  it('an EQUAL-second collision triggers a reconcile from Stripe truth', async () => {
    const { ctrl, billing, stripe } = mkHook({ applied: true, equalTs: true });
    await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    expect(stripe.retrieveSubscription).toHaveBeenCalledWith('sub_1');
    expect(billing.applyReconciled).toHaveBeenCalledWith('oRoot', expect.objectContaining({ planTier: 'professional', status: 'active' }), null);
  });

  it('a stale-skip also reconciles (a mis-ordered burst converges on reality)', async () => {
    const { ctrl, billing } = mkHook({ applied: false, reason: 'stale-event' });
    await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    expect(billing.applyReconciled).toHaveBeenCalled();
  });

  it('a normal apply does NOT hit Stripe (no reconcile chatter)', async () => {
    const { ctrl, billing, stripe } = mkHook({ applied: true, equalTs: false }, false); // flag not set
    await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    expect(stripe.retrieveSubscription).not.toHaveBeenCalled();
    expect(billing.applyReconciled).not.toHaveBeenCalled();
  });
});

describe('BillingController — codex R4 hardening', () => {
  it('an UNFLAGGED upgrade failure with a pending downgrade keeps the marker (nothing was destroyed)', async () => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue({ planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', billingInterval: 'month', pendingDowngradeTier: 'standard' }),
      recordPendingDowngrade: jest.fn(),
    };
    const stripe = { priceForTier: jest.fn().mockReturnValue('price_x'), upgradeSubscription: jest.fn().mockRejectedValue(new Error('release itself failed')) };
    const ctrl = new BillingController(billing as never, stripe as never, {} as never);
    await expect(ctrl.upgrade({ orgId: 'oRoot' } as never, { tier: 'enterprise' } as never)).rejects.toThrow('release itself failed');
    expect(billing.recordPendingDowngrade).not.toHaveBeenCalled(); // the schedule still exists — the marker stays true
  });

  it('losing reservation ownership mid-checkout neutralizes the just-created session and 409s', async () => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue(null),
      reserveCheckout: jest.fn().mockResolvedValue({ token: 'tokA', supersededSessionId: null, supersededIntent: null }),
      recordCheckoutIntent: jest.fn().mockResolvedValue(true),
      attachCheckoutSession: jest.fn().mockResolvedValue(false), // a takeover stole the slot mid-flight
      releaseCheckoutReservation: jest.fn().mockResolvedValue(undefined),
    };
    const stripe = {
      createCheckoutSession: jest.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/x', sessionId: 'cs_new' }),
      neutralizeCheckoutSession: jest.fn().mockResolvedValue(undefined),
    };
    const ctrl = new BillingController(billing as never, stripe as never, {} as never);
    await expect(ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 409 });
    expect(stripe.neutralizeCheckoutSession).toHaveBeenCalledWith('cs_new'); // never two completable sessions
  });
});

describe('BillingController.cancelDowngrade — the "keep my current plan" undo', () => {
  const mk3 = (sub: unknown) => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue(sub),
      recordPendingDowngrade: jest.fn().mockResolvedValue(undefined),
    };
    const stripe = { revertPendingChange: jest.fn().mockResolvedValue(undefined) };
    return { ctrl: new BillingController(billing as never, stripe as never, {} as never), billing, stripe };
  };

  it('reverts the Stripe pending change and clears the marker', async () => {
    const { ctrl, billing, stripe } = mk3({ planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', pendingDowngradeTier: 'free' });
    expect(await ctrl.cancelDowngrade({ orgId: 'oRoot' } as never)).toEqual({ reverted: true });
    expect(stripe.revertPendingChange).toHaveBeenCalledWith('sub_1');
    expect(billing.recordPendingDowngrade).toHaveBeenCalledWith('oRoot', null);
  });

  it('400 when nothing is scheduled — no Stripe call', async () => {
    const { ctrl, stripe } = mk3({ planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', pendingDowngradeTier: null });
    await expect(ctrl.cancelDowngrade({ orgId: 'oRoot' } as never)).rejects.toMatchObject({ status: 400 });
    expect(stripe.revertPendingChange).not.toHaveBeenCalled();
  });

  it('a Stripe failure propagates and the marker is NOT cleared (still truthful)', async () => {
    const { ctrl, billing } = mk3({ planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_1', pendingDowngradeTier: 'standard' });
    (ctrl as never as { stripe: { revertPendingChange: jest.Mock } }).stripe.revertPendingChange.mockRejectedValue(new Error('stripe down'));
    await expect(ctrl.cancelDowngrade({ orgId: 'oRoot' } as never)).rejects.toThrow('stripe down');
    expect(billing.recordPendingDowngrade).not.toHaveBeenCalled();
  });
});


describe('BillingController — billing is ROOT-org-scoped (codex High)', () => {
  it('a SUB-org admin cannot mutate the shared root subscription (403, no side effect)', async () => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'), // the caller's active org resolves to a DIFFERENT root
      getSubscription: jest.fn(),
      recordPendingDowngrade: jest.fn(),
    };
    const stripe = { cancelAtPeriodEnd: jest.fn(), scheduleDowngrade: jest.fn(), upgradeSubscription: jest.fn(), revertPendingChange: jest.fn(), createCheckoutSession: jest.fn() };
    const ctrl = new BillingController(billing as never, stripe as never, {} as never);
    for (const call of [
      () => ctrl.downgrade({ orgId: 'oChild' } as never, { tier: 'free' } as never),
      () => ctrl.upgrade({ orgId: 'oChild' } as never, { tier: 'enterprise' } as never),
      () => ctrl.checkout({ orgId: 'oChild' } as never, { tier: 'standard' } as never),
      () => ctrl.cancelDowngrade({ orgId: 'oChild' } as never),
      () => ctrl.upgradePreview({ orgId: 'oChild' } as never, 'enterprise', 'month'),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
    expect(stripe.cancelAtPeriodEnd).not.toHaveBeenCalled();
    expect(stripe.upgradeSubscription).not.toHaveBeenCalled();
    expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
    expect(stripe.revertPendingChange).not.toHaveBeenCalled();
  });
});

describe('BillingController — checkout intent hardening (codex R5)', () => {
  const mk5 = (over: Record<string, jest.Mock> = {}) => {
    const billing = {
      billingRootId: jest.fn().mockResolvedValue('oRoot'),
      getSubscription: jest.fn().mockResolvedValue(null),
      reserveCheckout: jest.fn().mockResolvedValue({ token: 'tokA', supersededSessionId: null, supersededIntent: null }),
      recordCheckoutIntent: jest.fn().mockResolvedValue(true),
      attachCheckoutSession: jest.fn().mockResolvedValue(true),
      releaseCheckoutReservation: jest.fn().mockResolvedValue(undefined),
      ...over,
    };
    const stripe = {
      createCheckoutSession: jest.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/x', sessionId: 'cs_new' }),
      neutralizeCheckoutSession: jest.fn().mockResolvedValue(undefined),
    };
    return { ctrl: new BillingController(billing as never, stripe as never, {} as never), billing, stripe };
  };

  it('an UNRECORDED intent (ownership lost) aborts BEFORE Stripe — no unpointered session can be created', async () => {
    const { ctrl, stripe } = mk5({ recordCheckoutIntent: jest.fn().mockResolvedValue(false) });
    await expect(ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toMatchObject({ status: 409 });
    expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('an ambiguous create failure PRESERVES the reservation (the intent is the replay pointer)', async () => {
    const { ctrl, billing, stripe } = mk5();
    (stripe.createCheckoutSession as jest.Mock).mockRejectedValue(new Error('socket hang up'));
    await expect(ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'standard' } as never)).rejects.toThrow('socket hang up');
    expect(billing.releaseCheckoutReservation).not.toHaveBeenCalled(); // the doc + intent survive for replay
  });

  it('a superseded INTENT is replayed with its stored idempotency key and neutralized before a new session', async () => {
    const { ctrl, billing, stripe } = mk5({
      reserveCheckout: jest.fn().mockResolvedValue({ token: 'tokB', supersededSessionId: null, supersededIntent: { tier: 'standard', interval: 'month', key: 'cs-old' } }),
    });
    (stripe.createCheckoutSession as jest.Mock)
      .mockResolvedValueOnce({ url: 'https://checkout.stripe.com/old', sessionId: 'cs_orphan' }) // the replay
      .mockResolvedValueOnce({ url: 'https://checkout.stripe.com/new', sessionId: 'cs_new' });
    const res = await ctrl.checkout({ orgId: 'oRoot' } as never, { tier: 'professional' } as never);
    expect(stripe.createCheckoutSession).toHaveBeenNthCalledWith(1, 'oRoot', 'standard', expect.any(String), expect.any(String), 'month', 'cs-old');
    expect(stripe.neutralizeCheckoutSession).toHaveBeenCalledWith('cs_orphan');
    expect(res.url).toBe('https://checkout.stripe.com/new');
    expect(billing.recordCheckoutIntent).toHaveBeenCalled();
  });
});

describe('StripeWebhookController — refund SETTLEMENT (codex R2: pending money is never reported as done)', () => {
  const refundEvent = (id: string, status: string, metadata: Record<string, string> = { spotctlSubscription: 'sub_1' }): Stripe.Event =>
    ({ id: 'evt_r', type: 'refund.updated', created: 1, data: { object: { id, status, metadata } } } as unknown as Stripe.Event);
  const mkMongo = (doc: Record<string, unknown>) => {
    const store = new Map([['sub_1', doc]]);
    return {
      mongo: {
        registryCollection: () => ({
          updateOne: async (f: Record<string, unknown>, u: Record<string, unknown>) => {
            const d = store.get(f._id as string);
            if (!d) return { matchedCount: 0 };
            /**
             * `executed: { $elemMatch: … }` with the positional `$` — the shape the B04 monotonicity filter uses.
             * Modelled faithfully INCLUDING its `status: { $nin: […] }` clause, because that clause IS the rule:
             * a double that matched on refundId alone would report the write applied when real Mongo refused it,
             * and the out-of-order test would pass on a database that had done the opposite.
             */
            const em = (f.executed as { $elemMatch?: Record<string, unknown> } | undefined)?.$elemMatch;
            if (em) {
              const list = (d.executed as Array<{ refundId: string; status: string }>) ?? [];
              const nin = (em.status as { $nin?: string[] } | undefined)?.$nin;
              const entry = list.find((e) => e.refundId === em.refundId && (!nin || !nin.includes(e.status)));
              if (!entry) return { matchedCount: 0 };
              entry.status = ((u.$set ?? {}) as Record<string, string>)['executed.$.status'] ?? entry.status;
              return { matchedCount: 1 };
            }
            if ('executed.refundId' in f) {
              const entry = (d.executed as Array<{ refundId: string; status: string }>).find((e) => e.refundId === f['executed.refundId']);
              if (!entry) return { matchedCount: 0 };
              entry.status = ((u.$set ?? {}) as Record<string, string>)['executed.$.status'] ?? entry.status;
              return { matchedCount: 1 };
            }
            if ('status' in f && typeof f.status === 'string' && d.status !== f.status) return { matchedCount: 0 };
            if ('status' in f && typeof f.status === 'object' && !(f.status as { $in: string[] }).$in.includes(d.status as string)) return { matchedCount: 0 };
            /**
             * A DOUBLE THAT SILENTLY IGNORES WHAT THE REAL DATABASE WOULD DO IS HOW F01 HID FOR WEEKS.
             *
             * The `$set` handler drops every dotted path, and the `$pull` handler understood exactly one shape.
             * Neither said so — they just did less than Mongo would, and the suite reported green. So both now
             * REFUSE what they cannot faithfully model: a dotted `$set` outside the positional branch above, and
             * any `$pull` shape other than the two real Mongo forms this code actually uses.
             */
            const setOps = (u.$set ?? {}) as Record<string, unknown>;
            const dotted = Object.keys(setOps).filter((k) => k.includes('.'));
            if (dotted.length) {
              throw new Error(`fake-db: refusing a dotted $set this double cannot model faithfully (${dotted.join(', ')}) — teach it, do not let it silently no-op`);
            }
            Object.assign(d, setOps);
            const pull = (u.$pull ?? {}) as { executed?: { refundId: string | { $in: string[] } } };
            if (pull.executed) {
              const sel = pull.executed.refundId;
              const doomed =
                typeof sel === 'string'
                  ? [sel]
                  : sel && Array.isArray((sel as { $in?: string[] }).$in)
                    ? (sel as { $in: string[] }).$in
                    : null;
              if (!doomed) throw new Error(`fake-db: unsupported $pull selector ${JSON.stringify(pull.executed)} — real Mongo would apply it; this double must not pretend otherwise`);
              d.executed = (d.executed as Array<{ refundId: string }>).filter((e) => !doomed.includes(e.refundId));
            }
            return { matchedCount: 1 };
          },
          findOne: async (f: { _id: string }) => store.get(f._id) ?? null,
        }),
      } as never,
      store,
    };
  };
  const billing = { applyStripeSubscription: jest.fn(), getSubscription: jest.fn().mockResolvedValue(null) };

  it.each([
    ['the old label name', { spotctlSubscription: 'sub_1' }, 'succeeded'],
    ['the new label name', { idlezeroSubscription: 'sub_1' }, 'succeeded'],
    ['both, equal', { spotctlSubscription: 'sub_1', idlezeroSubscription: 'sub_1' }, 'succeeded'],
    ['both, different', { spotctlSubscription: 'sub_1', idlezeroSubscription: 'sub_2' }, 'submitted'],
  ])('a notification with %s is acknowledged and leaves the record %s (W4a-7)', async (_label, metadata, status) => {
    const { mongo, store } = mkMongo({ status: 'submitted', plan: { allocations: [{ paymentIntent: 'pi_1' }] }, executed: [{ refundId: 're_1', status: 'pending', paymentIntent: 'pi_1', amount: 5 }] });
    const ctrl = new StripeWebhookController({ constructWebhookEvent: () => refundEvent('re_1', 'succeeded', metadata as Record<string, string>) } as never, billing as never, mongo);
    await expect(ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig')).resolves.toEqual({ received: true });
    expect(store.get('sub_1')).toMatchObject({ status });
  });

  it('all allocations settled succeeded → the submitted record is promoted to succeeded', async () => {
    const { mongo, store } = mkMongo({ status: 'submitted', plan: { allocations: [{ paymentIntent: 'pi_1' }] }, executed: [{ refundId: 're_1', status: 'pending', paymentIntent: 'pi_1', amount: 5 }] });
    const ctrl = new StripeWebhookController(fakeStripe({}, refundEvent('re_1', 'succeeded')), billing as never, mongo);
    await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    expect(store.get('sub_1')).toMatchObject({ status: 'succeeded', error: null });
  });

  it('a refund FAILURE demotes to failed and drops ONLY the failed checkpoint (retry re-attempts just that allocation)', async () => {
    const { mongo, store } = mkMongo({
      status: 'submitted',
      plan: { allocations: [{ paymentIntent: 'pi_1' }, { paymentIntent: 'pi_2' }] },
      executed: [{ refundId: 're_1', status: 'succeeded', paymentIntent: 'pi_1', amount: 5 }, { refundId: 're_2', status: 'pending', paymentIntent: 'pi_2', amount: 7 }],
    });
    const ctrl = new StripeWebhookController(fakeStripe({}, refundEvent('re_2', 'failed')), billing as never, mongo);
    await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    const doc = store.get('sub_1') as { status: string; error: string; executed: Array<{ refundId: string }> };
    expect(doc.status).toBe('failed');
    expect(doc.error).toMatch(/re_2 failed/);
    expect(doc.executed.map((e) => e.refundId)).toEqual(['re_1']); // the succeeded checkpoint survives
  });

  it('F14: TWO dead checkpoints are BOTH dropped, and the error names both', async () => {
    // The defect: the writer took the FIRST dead entry and pulled only that one, while judging completion with
    // every() over a list that still held the second. A later retry whose every result succeeded then landed a
    // record still reading `failed`, blaming a refund the operator had already retried.
    const { mongo, store } = mkMongo({
      status: 'submitted',
      plan: { allocations: [{ paymentIntent: 'pi_1' }, { paymentIntent: 'pi_2' }] },
      executed: [
        { refundId: 're_a', status: 'failed', paymentIntent: 'pi_1', amount: 5 },
        { refundId: 're_b', status: 'succeeded', paymentIntent: 'pi_2', amount: 7 },
        { refundId: 're_c', status: 'pending', paymentIntent: 'pi_2', amount: 7 },
      ],
    });
    const ctrl = new StripeWebhookController(fakeStripe({}, refundEvent('re_c', 'canceled')), billing as never, mongo);
    await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    const doc = store.get('sub_1') as { status: string; error: string; executed: Array<{ refundId: string }> };
    expect(doc.status).toBe('failed');
    expect(doc.executed.map((e) => e.refundId)).toEqual(['re_b']); // BOTH dead entries gone, the settled one kept
    expect(doc.error).toMatch(/re_a failed/);
    expect(doc.error).toMatch(/re_c canceled/);
  });

  it('a refund not in any record is ignored; an executing record is left to its lease-holder', async () => {
    const { mongo, store } = mkMongo({ status: 'executing', plan: { allocations: [{ paymentIntent: 'pi_1' }] }, executed: [{ refundId: 're_1', status: 'pending', paymentIntent: 'pi_1', amount: 5 }] });
    const ctrl = new StripeWebhookController(fakeStripe({}, refundEvent('re_1', 'succeeded')), billing as never, mongo);
    await ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig');
    expect((store.get('sub_1') as { status: string }).status).toBe('executing'); // no terminal write past the lease
    const unknown = new StripeWebhookController(fakeStripe({}, refundEvent('re_nope', 'succeeded')), billing as never, mkMongo({ status: 'submitted', plan: { allocations: [] }, executed: [] }).mongo);
    await expect(unknown.webhook({ rawBody: Buffer.from('{}') } as never, 'sig')).resolves.toEqual({ received: true });
  });

  it('B02: the promotion is VERSION-GUARDED — the widened state set must not become a lost update', () => {
    /**
     * Widening the promotion beyond `submitted` opened a race the old filter had been blocking by accident: a
     * handler that read all-succeeded could resume after another had marked the record `failed` and pulled the
     * dead checkpoint, and stamp `succeeded` over a real failure. The filter must therefore carry the version the
     * verdict was computed from. Asserted on the FILTER because the interleaving itself has no seam to pause on.
     */
    const filters: Array<Record<string, unknown>> = [];
    const store = new Map<string, Record<string, unknown>>();
    const version = new Date('2026-09-10T09:00:00Z');
    store.set('sub_v', {
      _id: 'sub_v', rootOrgId: 'oRoot', status: 'submitted', updatedAt: version, checkpointsRev: 7,
      plan: { total: 100, currency: 'usd', allocations: [{ paymentIntent: 'pi_v', amount: 100, invoiceId: 'in_v' }] },
      executed: [{ paymentIntent: 'pi_v', amount: 100, refundId: 're_v', status: 'succeeded' }],
    });
    const col = {
      updateOne: async (f: Record<string, unknown>) => { filters.push(f); return { matchedCount: 1 }; },
      findOne: async () => store.get('sub_v'),
    };
    // (stripe, billing, mongo) — the order the class actually declares.
    const ctrl = new StripeWebhookController(
      { constructWebhookEvent: () => ({ id: 'evt_v', type: 'refund.updated', created: 1, data: { object: { id: 're_v', status: 'succeeded', metadata: { spotctlSubscription: 'sub_v' } } } }) } as never,
      {} as never,
      { registryCollection: () => col } as never,
    );
    return ctrl.webhook({ rawBody: Buffer.from('{}') } as never, 'sig').then(() => {
      const promotion = filters.find((f) => JSON.stringify(f).includes('submitted'));
      expect(promotion).toBeDefined();
      // A COUNTER, not a timestamp: two writes inside one millisecond share a `Date`, and a controlled
      // same-millisecond test walked straight through an `updatedAt` guard (B08).
      expect(promotion).toHaveProperty('checkpointsRev', 7);
    });
  });
});