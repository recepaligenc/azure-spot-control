import { tierForPriceId, mapStripeStatus, subscriptionUpdateFromStripe } from './stripe-mapping';
import { NEW_PLAN_LABEL_GENERATION, decodeStripeLabel, hasConflictingLabels, isRefundOfCancellation, refundMetadata } from './stripe-mapping';
import { refundPlanFromInvoices, classifyInvoiceLine, classifyPriorRefund, unusedAmountForRefund, refundStatusForPlan } from './stripe-mapping';

const PRICE_MAP = { price_std: 'standard' as const, price_pro: 'professional' as const, price_ent: 'enterprise' as const };

describe('billing/stripe-mapping (pure)', () => {
  it('maps a known price id → tier; unknown/blank → null', () => {
    expect(tierForPriceId('price_pro', PRICE_MAP)).toBe('professional');
    expect(tierForPriceId('price_unknown', PRICE_MAP)).toBeNull();
    expect(tierForPriceId(null, PRICE_MAP)).toBeNull();
  });

  it('maps Stripe statuses → our SubStatus (unpaid/paused→past_due, incomplete_expired→incomplete)', () => {
    expect(mapStripeStatus('active')).toBe('active');
    expect(mapStripeStatus('trialing')).toBe('trialing');
    expect(mapStripeStatus('past_due')).toBe('past_due');
    expect(mapStripeStatus('unpaid')).toBe('past_due');
    expect(mapStripeStatus('paused')).toBe('past_due');
    expect(mapStripeStatus('canceled')).toBe('canceled');
    expect(mapStripeStatus('incomplete')).toBe('incomplete');
    expect(mapStripeStatus('something_new')).toBe('incomplete');
  });

  it('builds a normalized update from a Stripe subscription object', () => {
    const sub = { status: 'active', current_period_end: 1_800_000_000, customer: 'cus_1', id: 'sub_1', items: { data: [{ price: { id: 'price_pro' } }] } };
    expect(subscriptionUpdateFromStripe(sub, PRICE_MAP)).toEqual({
      planTier: 'professional',
      status: 'active',
      stripeCustomerId: 'cus_1',
      stripeSubscriptionId: 'sub_1',
      currentPeriodEnd: new Date(1_800_000_000 * 1000),
      // null because this fixture carries no start — a whole-object assertion is what makes a NEW field visible
      // here rather than slipping in unnoticed, which is the reason it is written this way.
      currentPeriodStart: null,
      cancelAtPeriodEnd: null,
      billingInterval: null,
      endedAt: null,
    });
  });

  it('returns null when no known price is present (never guess a tier)', () => {
    expect(subscriptionUpdateFromStripe({ status: 'active', items: { data: [{ price: { id: 'price_???' } }] } }, PRICE_MAP)).toBeNull();
    expect(subscriptionUpdateFromStripe({ status: 'active', items: { data: [] } }, PRICE_MAP)).toBeNull();
  });
});

describe('subscriptionUpdateFromStripe — cancel_at_period_end passthrough (§4b pending-downgrade signal)', () => {
  const priceMap = { price_pro: 'professional' as const };
  const sub = (over: Record<string, unknown>) =>
    ({ status: 'active', items: { data: [{ price: { id: 'price_pro' } }] }, ...over }) as never;

  it('true/false pass through; a missing field maps to null (no signal — preserve downstream)', () => {
    expect(subscriptionUpdateFromStripe(sub({ cancel_at_period_end: true }), priceMap)?.cancelAtPeriodEnd).toBe(true);
    expect(subscriptionUpdateFromStripe(sub({ cancel_at_period_end: false }), priceMap)?.cancelAtPeriodEnd).toBe(false);
    expect(subscriptionUpdateFromStripe(sub({}), priceMap)?.cancelAtPeriodEnd).toBeNull();
  });
});

describe('subscriptionUpdateFromStripe — ended_at passthrough (immediate cancels end NOW)', () => {
  it('maps ended_at to a Date; absent → null', () => {
    const priceMap = { price_pro: 'professional' as const };
    const base = { status: 'canceled', items: { data: [{ price: { id: 'price_pro' } }] } };
    expect(subscriptionUpdateFromStripe({ ...base, ended_at: 1_800_000_000 } as never, priceMap)?.endedAt).toEqual(new Date(1_800_000_000 * 1000));
    expect(subscriptionUpdateFromStripe(base as never, priceMap)?.endedAt).toBeNull();
  });
});

describe('unusedAmountForRefund — PURE immediate-cancel proration (owner rule 2026-07-19)', () => {
  const start = new Date('2026-07-01T00:00:00Z');
  const end = new Date('2026-07-31T00:00:00Z'); // a 30-day window
  const args = (now: string, amountPaid = 3000) => ({ periodStart: start, periodEnd: end, now: new Date(now), amountPaid });

  it('half the period used → half back (second-linear, floored)', () => {
    expect(unusedAmountForRefund(args('2026-07-16T00:00:00Z'))).toBe(1500);
  });
  it('nothing used yet → the full amount; period over → zero', () => {
    expect(unusedAmountForRefund(args('2026-06-30T00:00:00Z'))).toBe(3000);
    expect(unusedAmountForRefund(args('2026-07-31T00:00:01Z'))).toBe(0);
  });
  it('never more than paid, never negative, zero-amount and inverted windows are safe', () => {
    expect(unusedAmountForRefund(args('2026-07-16T00:00:00Z', 0))).toBe(0);
    expect(unusedAmountForRefund({ periodStart: end, periodEnd: start, now: new Date('2026-07-16'), amountPaid: 3000 })).toBe(0);
  });
  it('floors to integer minor units (no fractional-cent refunds)', () => {
    const v = unusedAmountForRefund({ periodStart: start, periodEnd: end, now: new Date('2026-07-11T11:11:11Z'), amountPaid: 997 });
    expect(Number.isInteger(v)).toBe(true);
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThan(997);
  });
});

describe('refundPlanFromInvoices — the PURE money model (codex adversarial cases)', () => {
  const d = (s: string) => new Date(s);
  const NOW = d('2026-07-16T00:00:00Z'); // exactly half of a 30-day July window
  const P = { periodStart: d('2026-07-01T00:00:00Z'), periodEnd: d('2026-07-31T00:00:00Z') };
  const H = { periodStart: d('2026-07-16T00:00:00Z'), periodEnd: d('2026-07-31T00:00:00Z') }; // the upgrade half

  it('codex upgrade case: $10 paid, mid-period upgrade pays $5 cash (net of $5 credit) → refund $10, allocated across BOTH payments', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in1', created: 1, amountPaid: 1000, currency: 'usd', lines: [{ amount: 1000, ...P, kind: 'service' as const }], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
      { id: 'in2', created: 2, amountPaid: 500, currency: 'usd', lines: [{ amount: -500, ...H, kind: 'service' as const }, { amount: 2000, ...H, kind: 'service' as const }], payments: [{ paymentIntent: 'pi_2', amount: 500 }] },
    ], NOW);
    expect(plan.total).toBe(1000); // $15 cash − $5 delivered (half of the old plan)
    expect(plan.allocations).toEqual([
      { paymentIntent: 'pi_2', amount: 500, invoiceId: 'in2' }, // newest first, capped by its own charge
      { paymentIntent: 'pi_1', amount: 500, invoiceId: 'in1' },
    ]);
  });

  it('credit-settled ($0-cash) upgrade invoice: refund only the remaining unused CASH — never overcompensate', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in1', created: 1, amountPaid: 1000, currency: 'usd', lines: [{ amount: 1000, ...P, kind: 'service' as const }], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
      { id: 'in2', created: 2, amountPaid: 0, currency: 'usd', lines: [{ amount: -500, ...H, kind: 'service' as const }, { amount: 500, ...H, kind: 'service' as const }], payments: [] },
    ], NOW);
    expect(plan.total).toBe(500); // $10 cash − $5 delivered; the credit-funded new charge is not double-counted
    expect(plan.allocations).toEqual([{ paymentIntent: 'pi_1', amount: 500, invoiceId: 'in1' }]);
  });

  it('fully used period → $0 (delivered value clamps the refund, never negative)', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in1', created: 1, amountPaid: 1000, currency: 'usd', lines: [{ amount: 1000, ...P, kind: 'service' as const }], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
      { id: 'in2', created: 2, amountPaid: 0, currency: 'usd', lines: [{ amount: -500, ...H, kind: 'service' as const }, { amount: 500, ...H, kind: 'service' as const }], payments: [] },
    ], d('2026-08-01T00:00:00Z'));
    expect(plan.total).toBe(0);
    expect(plan.reason).toBe('period value fully delivered');
  });

  it('no cash at all → explicit zero with reason (never a silent no-op)', () => {
    expect(refundPlanFromInvoices([], NOW)).toEqual({ total: 0, currency: null, allocations: [], reason: 'no cash paid' });
  });

  it('an allocation can never exceed its own funding payment', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in1', created: 1, amountPaid: 300, currency: 'usd', lines: [{ amount: 300, ...P, kind: 'service' as const }], payments: [{ paymentIntent: 'pi_1', amount: 300 }] },
    ], d('2026-07-01T00:00:00Z')); // nothing used
    expect(plan.total).toBe(300);
    expect(plan.allocations[0].amount).toBeLessThanOrEqual(300);
  });
});

/**
 * Owner decision D1 = BYTYPE-HOLD (2026-09-19) — §2 core 2, commercial integrity. The decision page's own example:
 * paid $100 for a month, used half ($50 of value), an earlier $20 refund, then an immediate cancel.
 */
describe('refundPlanFromInvoices — earlier refunds by type (D1 = BYTYPE-HOLD)', () => {
  const d = (s: string) => new Date(s);
  const HALF = d('2026-07-16T00:00:00Z');
  const P = { periodStart: d('2026-07-01T00:00:00Z'), periodEnd: d('2026-07-31T00:00:00Z') };
  const month = (prior: Array<{ amount: number; kind: 'service' | 'goodwill' | 'unlabelled' }>) => [
    { id: 'in1', created: 1, amountPaid: 10000, currency: 'usd', lines: [{ amount: 10000, ...P, kind: 'service' as const }],
      payments: [{ paymentIntent: 'pi_1', amount: 10000, alreadyRefunded: prior.reduce((a, r) => a + r.amount, 0), priorRefunds: prior }] },
  ];

  it('no earlier refund → $50 back (the unused half)', () => {
    expect(refundPlanFromInvoices(month([]), HALF)).toMatchObject({ total: 5000 });
  });
  it('an earlier SERVICE refund of $20 is subtracted → $30 back; $50 returned in total for $50 used', () => {
    expect(refundPlanFromInvoices(month([{ amount: 2000, kind: 'service' }]), HALF)).toMatchObject({ total: 3000, deductedServiceRefunds: 2000 });
  });
  it('an earlier GOODWILL refund of $20 is not → $50 back; the gesture is not taken back', () => {
    const plan = refundPlanFromInvoices(month([{ amount: 2000, kind: 'goodwill' }]), HALF);
    expect(plan.total).toBe(5000);
    expect(plan.deductedServiceRefunds).toBeUndefined();
  });
  it('an UNLABELLED earlier refund → held: nothing is refunded, and both outcomes are offered to a person', () => {
    expect(refundPlanFromInvoices(month([{ amount: 2000, kind: 'unlabelled' }]), HALF)).toEqual({
      total: 0, currency: 'usd', allocations: [],
      reason: 'held — an earlier refund has no service/goodwill label; a person decides whether it is subtracted',
      hold: { reason: 'unlabelled-prior-refund', unlabelledAmount: 2000, unlabelledCount: 1, ifService: 3000, ifGoodwill: 5000 },
    });
  });
  it('the person decides: service → $30, goodwill → $50 — exactly the amounts the hold offered', () => {
    const held = refundPlanFromInvoices(month([{ amount: 2000, kind: 'unlabelled' }]), HALF).hold!;
    if (held.reason !== 'unlabelled-prior-refund') throw new Error('the hold must be the service/goodwill question');
    expect(refundPlanFromInvoices(month([{ amount: 2000, kind: 'unlabelled' }]), HALF, { unlabelledTreatment: 'service' }).total).toBe(held.ifService);
    expect(refundPlanFromInvoices(month([{ amount: 2000, kind: 'unlabelled' }]), HALF, { unlabelledTreatment: 'goodwill' }).total).toBe(held.ifGoodwill);
  });
  it('nothing owed → nothing held: an earlier refund can only reduce, so a person would decide nothing', () => {
    const plan = refundPlanFromInvoices(month([{ amount: 2000, kind: 'unlabelled' }]), d('2026-08-01T00:00:00Z'));
    expect(plan.hold).toBeUndefined();
    expect(plan.reason).toBe('period value fully delivered');
  });
  it('a service refund larger than the unused time → nothing more, never negative', () => {
    expect(refundPlanFromInvoices(month([{ amount: 8000, kind: 'service' }]), HALF)).toMatchObject({ total: 0, allocations: [] });
  });
  it('a payment funding two invoices has its earlier refunds counted ONCE', () => {
    const prior = [{ amount: 2000, kind: 'service' as const }];
    const plan = refundPlanFromInvoices([
      { id: 'in1', created: 1, amountPaid: 5000, currency: 'usd', lines: [{ amount: 5000, ...P, kind: 'service' as const }], payments: [{ paymentIntent: 'pi_1', amount: 5000, alreadyRefunded: 2000, priorRefunds: prior }] },
      { id: 'in2', created: 2, amountPaid: 5000, currency: 'usd', lines: [{ amount: 5000, ...P, kind: 'service' as const }], payments: [{ paymentIntent: 'pi_1', amount: 5000, alreadyRefunded: 2000, priorRefunds: prior }] },
    ], HALF);
    expect(plan.deductedServiceRefunds).toBe(2000); // not 4000
    expect(plan.total).toBe(3000);
  });
});

describe('classifyPriorRefund — what an earlier refund was for (D1)', () => {
  const c = (metadata: Record<string, string> | null, status = 'succeeded') => classifyPriorRefund({ status, metadata }, 'sub_1');
  it('reads the label case- and space-insensitively; anything else is unlabelled (holds)', () => {
    expect(c({ spotctlRefundType: 'service' })).toBe('service');
    expect(c({ spotctlRefundType: '  GOODWILL ' })).toBe('goodwill');
    for (const v of ['', 'refund', 'service-ish', 'good will']) expect(c({ spotctlRefundType: v })).toBe('unlabelled');
    expect(c({})).toBe('unlabelled');
    expect(c(null)).toBe('unlabelled');
  });
  it('a failed or canceled refund returned nothing and is ignored', () => {
    expect(c({ spotctlRefundType: 'service' }, 'failed')).toBe('not-live');
    expect(c({}, 'canceled')).toBe('not-live');
  });
  it('THIS cancellation\'s own refund is the operation, not an earlier refund; another cancellation\'s is service', () => {
    expect(c({ kind: 'immediate-cancel-unused', spotctlSubscription: 'sub_1' })).toBe('this-cancel');
    expect(c({ kind: 'immediate-cancel-unused', spotctlSubscription: 'sub_other' })).toBe('service');
  });
});

/**
 * F02 + owner decision D7 = WITHHOLD (2026-09-19) — §2 core 2, commercial integrity.
 *
 * The case matrix and its expected figures are the ones the 8 September rounds derived and verified against exact
 * rational arithmetic (`process/review-logs/2026-09-08-billing-corrections/baseline-f02-matrix.log`). Six of these rows
 * were WRONG in the shipped planner because it dropped negative service lines; they are pinned here so the fix cannot
 * be lost, and the four that were already right are pinned so it cannot be "fixed" into a new direction.
 */
describe('refundPlanFromInvoices — service credits count pro rata (F02, the recorded matrix)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  const line = (amount: number, start = 0, end = 28) => ({ amount, periodStart: day(start), periodEnd: day(end), kind: 'service' as const });
  const invoice = (id: string, paid: number, lines: Array<ReturnType<typeof line>>) => ({
    id, created: Number(id), amountPaid: paid, currency: 'usd', lines,
    payments: paid ? [{ paymentIntent: `pi_${id}`, amount: paid }] : [],
  });
  const upgrade = [invoice('1', 1000, [line(1000)]), invoice('2', 500, [line(-500, 14), line(1000, 14)])];
  const successive = [invoice('1', 1000, [line(1000)]), invoice('2', 750, [line(-750, 7), line(1500, 7)]), invoice('3', 1000, [line(-1000, 14), line(2000, 14)])];
  const single = [invoice('1', 1000, [line(1000)])];

  it.each`
    name                        | at    | expected | wasWrongBefore
    ${'10->20@14'}              | ${14} | ${1000}  | ${false}
    ${'10->20@14'}              | ${15} | ${928}   | ${true}
    ${'10->20@14'}              | ${21} | ${500}   | ${true}
    ${'10->20@14'}              | ${27} | ${71}    | ${true}
    ${'10->20@14'}              | ${28} | ${0}     | ${false}
    ${'10->20@7->40@14'}        | ${14} | ${2000}  | ${true}
    ${'10->20@7->40@14'}        | ${17} | ${1571}  | ${true}
    ${'10->20@7->40@14'}        | ${21} | ${1000}  | ${true}
    ${'10->20@7->40@14'}        | ${28} | ${0}     | ${false}
    ${'single-1000-cent-plan'}  | ${1}  | ${964}   | ${false}
    ${'single-1000-cent-plan'}  | ${27} | ${35}    | ${false}
  `('$name cancelled on day $at refunds $expected', ({ name, at, expected }: { name: string; at: number; expected: number }) => {
    const invoices = name === '10->20@14' ? upgrade : name === '10->20@7->40@14' ? successive : single;
    expect(refundPlanFromInvoices(invoices, day(at)).total).toBe(expected);
  });

  it('rounds ONCE, at the end: three prorated lines do not each lose a cent', () => {
    // 3 lines over a 3-day period, cancelled after 1 day: each line's served share is a third of an odd amount.
    const odd = [ { id: 'i', created: 1, amountPaid: 301, currency: 'usd', payments: [{ paymentIntent: 'pi', amount: 301 }],
      lines: [line(100, 0, 3), line(100, 0, 3), line(101, 0, 3)] } ];
    // delivered = (100+100+101)/3 = 100.333… → owed = 301 − 100.333… = 200.666… → floored once = 200 (never 198).
    expect(refundPlanFromInvoices(odd, day(1)).total).toBe(200);
  });
});

describe('refundPlanFromInvoices — WITHHOLD: credit already returned to the balance is not paid again (D7)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  const line = (amount: number, start = 0, end = 28) => ({ amount, periodStart: day(start), periodEnd: day(end), kind: 'service' as const });

  /**
   * 1000 paid for 28 days; on day 14 the customer moves to a cheaper plan, so Stripe credits the unused half (−500)
   * and charges the new plan (+100). The invoice nets −400, which Stripe puts into the customer's credit balance —
   * no cash moves. Cancelled on day 21, the customer has consumed 500 + 50 = 550 of service and already holds 400.
   */
  const downgradeToBalance = (balanceMovement: number) => [
    { id: '1', created: 1, amountPaid: 1000, currency: 'usd', lines: [line(1000)], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
    { id: '2', created: 2, amountPaid: 0, currency: 'usd', balanceMovement, lines: [line(-500, 14), line(100, 14)], payments: [] },
  ];

  it('the 400 that went to the customer\'s balance is NOT refunded as cash as well: 50, not 450', () => {
    const plan = refundPlanFromInvoices(downgradeToBalance(400), day(21));
    expect(plan.total).toBe(50); // 1000 cash − 550 consumed − 400 already held as credit
    expect(plan.reason).toBeUndefined();
  });

  it('the same history WITHOUT the rule would pay the 400 twice — the exposure the D7 page named', () => {
    // `balanceMovement: 0` is exactly the old behaviour: the balance movement invisible to the planner.
    expect(refundPlanFromInvoices(downgradeToBalance(0), day(21)).total).toBe(450);
  });

  it('when the credit covers everything owed, the refund is zero and says why', () => {
    expect(refundPlanFromInvoices(downgradeToBalance(600), day(21))).toMatchObject({
      total: 0, reason: 'the unused value was already returned as account credit',
    });
  });

  it('an upgrade settled in CASH moves nothing to the balance, so the rule costs the ordinary case nothing', () => {
    const upgrade = [
      { id: '1', created: 1, amountPaid: 1000, currency: 'usd', lines: [line(1000)], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
      { id: '2', created: 2, amountPaid: 500, currency: 'usd', lines: [line(-500, 14), line(1000, 14)], payments: [{ paymentIntent: 'pi_2', amount: 500 }] },
    ];
    expect(refundPlanFromInvoices(upgrade, day(21)).total).toBe(500); // the recorded matrix's own figure
  });

  /**
   * Refund review 2026-09-22, C1 — found while grading the review, not by it. Credit put on the balance and then
   * CONSUMED by a later invoice of the same subscription is no longer held by the customer, so it must not be
   * subtracted again. Clamping each invoice's movement separately did exactly that.
   *
   * $20 for 28 days (2000 paid); on day 14 a downgrade to $10 credits 1000 − 500 = 500 to the balance; the day-28
   * renewal of 1000 is paid 500 from the balance + 500 cash; cancelled on day 35. Delivered: 1000 (days 0-14 at $20) +
   * 500 (days 14-28 at $10) + 250 (7 of 28 days at $10) = 1750. Cash 2500. The customer holds NO credit: 750 is owed.
   */
  it('credit put on the balance and later CONSUMED by the same subscription is not subtracted again: 750, not 250', () => {
    const history = [
      { id: '1', created: 1, amountPaid: 2000, currency: 'usd', lines: [line(2000)], payments: [{ paymentIntent: 'pi_1', amount: 2000 }] },
      { id: '2', created: 2, amountPaid: 0, currency: 'usd', balanceMovement: 500, lines: [line(-1000, 14), line(500, 14)], payments: [] },
      { id: '3', created: 3, amountPaid: 500, currency: 'usd', balanceMovement: -500, lines: [line(1000, 28, 56)], payments: [{ paymentIntent: 'pi_3', amount: 500 }] },
    ];
    expect(refundPlanFromInvoices(history, day(35)).total).toBe(750);
  });

  it('credit from OUTSIDE this history that it consumed is not turned into cash (the sum clamps at zero, once)', () => {
    // A 1000 invoice paid 500 cash + 500 of credit this subscription never created; half used. Only cash comes back as
    // cash, and only what the cash paid for beyond what was used — the movement sums to −500 and clamps to 0.
    const history = [
      { id: '1', created: 1, amountPaid: 500, currency: 'usd', balanceMovement: -500, lines: [line(1000)], payments: [{ paymentIntent: 'pi_1', amount: 500 }] },
    ];
    expect(refundPlanFromInvoices(history, day(14)).total).toBe(0);
  });

});

describe('refundPlanFromInvoices — an invoice that cannot be read at face value holds the refund (refund review 2026-09-22)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  const svc = { amount: 1000, periodStart: day(0), periodEnd: day(28), kind: 'service' as const };

  it('holds, naming the invoice and why — and does not trust the derived cash figure to say "nothing paid"', () => {
    const plan = refundPlanFromInvoices([
      // The derived net cash is 0 here, which on its own would read as "no cash paid" — the payment says otherwise.
      { id: 'in_1', created: 1, amountPaid: 0, currency: 'usd', unreadable: { reason: 'the invoice lines add up to 900, not the invoice\'s own 1000 before tax', amount: 1000 },
        lines: [svc], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
    ], day(14));
    expect(plan).toMatchObject({ total: 0, allocations: [], hold: { reason: 'unclassified-invoice-line', lines: [{ invoiceId: 'in_1', amount: 1000, description: expect.stringMatching(/add up to 900/) }] } });
  });

  it('with no payment at all there is nothing a person could refund, so it is not held', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in_1', created: 1, amountPaid: 0, currency: 'usd', unreadable: { reason: 'x', amount: 0 }, lines: [svc], payments: [] },
    ], day(14));
    expect(plan).toMatchObject({ total: 0, reason: 'no cash paid' });
    expect(plan.hold).toBeUndefined();
  });
});

/**
 * Refund review 2026-09-22, M8 (§2 core 2). A held refund offers a person two amounts. They must be what would ACTUALLY
 * be paid: offering the uncapped entitlement put "refund 5,000" on a button that then paid 1,000.
 */
describe('refundPlanFromInvoices — the amounts a held refund offers are the amounts that would be paid (M8)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  it('10000 paid, half used, an unlabelled 9000 already refunded on the payment: goodwill offers 1000, not 5000', () => {
    const plan = refundPlanFromInvoices([{
      id: 'in_1', created: 1, amountPaid: 10000, currency: 'usd',
      lines: [{ amount: 10000, periodStart: day(0), periodEnd: day(28), kind: 'service' as const }],
      payments: [{ paymentIntent: 'pi_1', amount: 10000, alreadyRefunded: 9000, priorRefunds: [{ amount: 9000, kind: 'unlabelled' as const }] }],
    }], day(14));
    expect(plan.hold).toEqual({ reason: 'unlabelled-prior-refund', unlabelledAmount: 9000, unlabelledCount: 1, ifService: 0, ifGoodwill: 1000 });
    // …and choosing goodwill really pays exactly what was offered.
    const decided = refundPlanFromInvoices([{
      id: 'in_1', created: 1, amountPaid: 10000, currency: 'usd',
      lines: [{ amount: 10000, periodStart: day(0), periodEnd: day(28), kind: 'service' as const }],
      payments: [{ paymentIntent: 'pi_1', amount: 10000, alreadyRefunded: 9000, priorRefunds: [{ amount: 9000, kind: 'unlabelled' as const }] }],
    }], day(14), { unlabelledTreatment: 'goodwill' });
    expect(decided.total).toBe(1000);
  });
});

describe('refundStatusForPlan — one status rule for every writer that promotes a plan (M3)', () => {
  it('held before anything else, because a held plan has total 0 by construction', () => {
    expect(refundStatusForPlan({ total: 0, hold: { reason: 'unclassified-invoice-line', lines: [] } })).toBe('held');
    expect(refundStatusForPlan({ total: 0 })).toBe('none');
    expect(refundStatusForPlan({ total: 1 })).toBe('pending');
  });
});

describe('refundPlanFromInvoices — an unclassifiable line holds the refund (F02)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  const svc = { amount: 1000, periodStart: day(0), periodEnd: day(28), kind: 'service' as const };
  const odd = { amount: 500, periodStart: day(0), periodEnd: day(28), kind: 'unclassified' as const, description: 'One-off setup fee' };

  it('nothing is refunded, the offending line is named, and no amount is invented', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in_1', created: 1, amountPaid: 1500, currency: 'usd', lines: [svc, odd], payments: [{ paymentIntent: 'pi_1', amount: 1500 }] },
    ], day(14));
    expect(plan).toEqual({
      total: 0, currency: 'usd', allocations: [],
      reason: 'held — an invoice line could not be read as subscription service; a person decides what it was',
      hold: { reason: 'unclassified-invoice-line', lines: [{ invoiceId: 'in_1', amount: 500, description: 'One-off setup fee' }] },
    });
  });

  it('the hold comes BEFORE any arithmetic: a plan that would otherwise pay is still held', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in_1', created: 1, amountPaid: 1000, currency: 'usd', lines: [svc], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
      { id: 'in_2', created: 2, amountPaid: 0, currency: 'usd', lines: [odd], payments: [] },
    ], day(1));
    expect(plan.total).toBe(0);
    expect(plan.hold?.reason).toBe('unclassified-invoice-line');
  });
});

describe('classifyInvoiceLine — what a line IS, before any arithmetic (F02)', () => {
  const period = { start: 1_767_225_600, end: 1_769_644_800 };
  const sub = { amount: 1000, period, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } };

  it('a subscription line is service, whatever its sign', () => {
    expect(classifyInvoiceLine(sub)).toBe('service');
    expect(classifyInvoiceLine({ ...sub, amount: -500, parent: { type: 'subscription_item_details', subscription_item_details: { proration: true } } })).toBe('service');
  });

  it('an invoice item is service ONLY when Stripe calls it a proration of a subscription', () => {
    expect(classifyInvoiceLine({ ...sub, parent: { type: 'invoice_item_details', invoice_item_details: { proration: true, subscription: 'sub_1' } } })).toBe('service');
    expect(classifyInvoiceLine({ ...sub, parent: { type: 'invoice_item_details', invoice_item_details: { proration: false, subscription: 'sub_1' } } })).toBe('unclassified');
    expect(classifyInvoiceLine({ ...sub, parent: { type: 'invoice_item_details', invoice_item_details: { proration: true, subscription: null } } })).toBe('unclassified');
  });

  it('anything unreadable is unclassified rather than assumed', () => {
    expect(classifyInvoiceLine({ ...sub, period: null })).toBe('unclassified');
    expect(classifyInvoiceLine({ ...sub, period: { start: period.end, end: period.start } })).toBe('unclassified');
    expect(classifyInvoiceLine({ ...sub, period: { start: period.start, end: period.start } })).toBe('unclassified');
    expect(classifyInvoiceLine({ ...sub, amount: 10.5 })).toBe('unclassified');
    expect(classifyInvoiceLine({ ...sub, amount: undefined })).toBe('unclassified');
    expect(classifyInvoiceLine({ ...sub, parent: null })).toBe('unclassified');
    expect(classifyInvoiceLine({ ...sub, parent: { type: 'something_new' } })).toBe('unclassified');
    expect(classifyInvoiceLine({})).toBe('unclassified');
  });
});

describe('refundPlanFromInvoices — mixed currencies HOLD (same-model falsification R7)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  it('invoices in two currencies are held with each invoice named — never a terminal "nothing refundable"', () => {
    const plan = refundPlanFromInvoices([
      { id: 'in_usd', created: 1, amountPaid: 1000, currency: 'usd', lines: [{ amount: 1000, periodStart: day(0), periodEnd: day(28), kind: 'service' as const }], payments: [{ paymentIntent: 'pi_1', amount: 1000 }] },
      { id: 'in_eur', created: 2, amountPaid: 900, currency: 'eur', lines: [{ amount: 900, periodStart: day(0), periodEnd: day(28), kind: 'service' as const }], payments: [{ paymentIntent: 'pi_2', amount: 900 }] },
    ], day(14));
    expect(plan.total).toBe(0);
    expect(plan.hold).toMatchObject({ reason: 'unclassified-invoice-line', lines: [{ invoiceId: 'in_usd' }, { invoiceId: 'in_eur' }] });
    expect(refundStatusForPlan(plan)).toBe('held');
  });
});

/**
 * FINDING 9 (cross-model review, 2026-09-25): the refund window is measured from the period START, and we were
 * deriving it from the end because we never mirrored it. Both Stripe shapes are accepted, exactly as the end is.
 */
describe('the period START is mirrored, in both shapes Stripe uses', () => {
  const base = { id: 'sub_1', customer: 'cus_1', status: 'active' };
  const prices = { price_std_month: 'standard' as const };
  const intervals = { price_std_month: 'month' as const };

  it('takes current_period_start from the SUBSCRIPTION when it is there', () => {
    const out = subscriptionUpdateFromStripe(
      { ...base, current_period_start: 1_767_225_600, current_period_end: 1_769_904_000, items: { data: [{ price: { id: 'price_std_month' } }] } } as never,
      prices as never, intervals as never,
    );
    expect(out?.currentPeriodStart).toEqual(new Date(1_767_225_600 * 1000));
  });

  it('takes it from the ITEM on the newer API shape', () => {
    const out = subscriptionUpdateFromStripe(
      { ...base, items: { data: [{ price: { id: 'price_std_month' }, current_period_start: 1_767_225_600, current_period_end: 1_769_904_000 }] } } as never,
      prices as never, intervals as never,
    );
    expect(out?.currentPeriodStart).toEqual(new Date(1_767_225_600 * 1000));
  });

  it('is null when the event carried none — never a value derived here, which is the caller\'s documented fallback', () => {
    const out = subscriptionUpdateFromStripe(
      { ...base, current_period_end: 1_769_904_000, items: { data: [{ price: { id: 'price_std_month' } }] } } as never,
      prices as never, intervals as never,
    );
    expect(out?.currentPeriodStart).toBeNull();
    expect(out?.currentPeriodEnd).toEqual(new Date(1_769_904_000 * 1000)); // the end still lands
  });
});

it('per-refund preview choices never mutate caller facts reused by another preview', () => {
  const invoices = [{ id: 'in_repeat', created: 1, amountPaid: 10000, currency: 'usd', lines: [{ amount: 10000, periodStart: new Date('2026-07-01'), periodEnd: new Date('2026-07-29'), kind: 'service' as const }], payments: [{ paymentIntent: 'pi_repeat', amount: 10000, alreadyRefunded: 2000, priorRefunds: [{ refundId: 're_repeat', amount: 2000, kind: 'unlabelled' as const }] }] }];
  const before = structuredClone(invoices); const now = new Date('2026-07-15');
  expect(refundPlanFromInvoices(invoices, now, { decisions: [{ refundId: 're_repeat', treatAs: 'service' }] }).total).toBe(3000);
  expect(invoices).toEqual(before);
  expect(refundPlanFromInvoices(invoices, now, { decisions: [{ refundId: 're_repeat', treatAs: 'goodwill' }] }).total).toBe(5000);
  expect(refundPlanFromInvoices(invoices, now).hold?.reason).toBe('unlabelled-prior-refund');
});

describe('our labels on Stripe objects are read under the old and the new name (OSS-P2-005 wave 4a, W4a-7)', () => {
  it.each([
    ['only the old name', { spotctlSubscription: 'sub_1' }, { state: 'value', value: 'sub_1' }],
    ['only the new name', { idlezeroSubscription: 'sub_1' }, { state: 'value', value: 'sub_1' }],
    ['both, equal', { spotctlSubscription: 'sub_1', idlezeroSubscription: 'sub_1' }, { state: 'value', value: 'sub_1' }],
    ['both, different', { spotctlSubscription: 'sub_1', idlezeroSubscription: 'sub_2' }, { state: 'conflict' }],
    ['one blank', { spotctlSubscription: ' ', idlezeroSubscription: 'sub_1' }, { state: 'value', value: 'sub_1' }],
    ['neither', {}, { state: 'none' }],
  ])('%s', (_label, metadata, expected) => {
    expect(decodeStripeLabel(metadata as Record<string, string>, 'subscription')).toEqual(expected);
  });

  it('the purpose a person typed is compared without case and spaces, so " Service " and "service" agree', () => {
    expect(decodeStripeLabel({ spotctlRefundType: ' Service ', idlezeroRefundType: 'service' }, 'refundType')).toEqual({ state: 'value', value: 'service' });
    expect(hasConflictingLabels({ spotctlRefundType: 'service', idlezeroRefundType: 'goodwill' })).toBe(true);
  });

  it.each([1, 2] as const)('a refund written with generation %s labels is recognised as this cancellation and no other', (generation) => {
    const metadata = refundMetadata(generation, 'sub_1');
    expect(isRefundOfCancellation(metadata, 'sub_1')).toBe(true);
    expect(isRefundOfCancellation(metadata, 'sub_2')).toBe(false);
    expect(classifyPriorRefund({ status: 'succeeded', metadata }, 'sub_1')).toBe('this-cancel');
    expect(classifyPriorRefund({ status: 'succeeded', metadata }, 'sub_2')).toBe('service');
    expect(classifyPriorRefund({ status: 'failed', metadata }, 'sub_1')).toBe('not-live');
  });

  it('two different answers are a conflict, never one of the two', () => {
    const metadata = { ...refundMetadata(1, 'sub_1'), ...refundMetadata(2, 'sub_2') };
    expect(isRefundOfCancellation(metadata, 'sub_1')).toBe(false);
    expect(isRefundOfCancellation(metadata, 'sub_2')).toBe(false);
    expect(classifyPriorRefund({ status: 'succeeded', metadata }, 'sub_1')).toBe('conflict');
  });

  it('this release still writes the first generation, with exactly the names it always wrote', () => {
    expect(NEW_PLAN_LABEL_GENERATION).toBe(1);
    expect(refundMetadata(1, 'sub_1')).toEqual({ spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused', spotctlRefundType: 'service' });
  });
});
