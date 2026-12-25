import { createHash } from 'node:crypto';
import { RefundPlanDriftError, StripeService } from './stripe.service';

/**
 * Money-critical I/O behaviors of the refund compute/execute layer (codex R3): the tax basis, attempt-numbered
 * idempotency keys after a failed refund, checkpoint resume, and frozen-plan validation — and, since the refund review
 * of 2026-09-22, how an invoice is READ (discounts, inclusive tax, signed tax, balance credit, credit notes, the
 * self-checks that hold instead of guessing) and the re-check that refuses to pay out a plan the customer's history no
 * longer matches. §2 core 2: every rule here is an invariant test.
 * The Stripe client is faked via the private `stripe` field — pure unit tests, no network.
 */
const paging = <T>(items: T[]) => ({ autoPagingToArray: async () => items });

function svcWithClient(client: Record<string, unknown>): StripeService {
  process.env.STRIPE_SECRET_KEY = 'sk_test_x';
  const svc = new StripeService();
  (svc as unknown as { stripe: unknown }).stripe = client;
  delete process.env.STRIPE_SECRET_KEY;
  return svc;
}

const NOW = new Date('2026-07-16T00:00:00.000Z'); // halfway through the July invoice period below
const JUL_1 = 1_782_864_000;
const JUL_16 = 1_784_160_000;
const AUG_1 = 1_785_542_400;

/**
 * A line as Stripe actually returns one for subscription service — with the `parent` shape the planner classifies on
 * (F02). A fixture without it is not a simplification, it is a different fact: an unclassified line HOLDS the refund,
 * which is asserted in its own test below.
 */
const SUB_LINE = (amount: number, start = JUL_1, end = AUG_1, extra: Record<string, unknown> = {}) => ({
  amount, period: { start, end },
  parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } },
  ...extra,
});

/**
 * A PAID invoice carrying every field the reading needs, as a finalised Stripe invoice always does. Defaults describe
 * an untaxed invoice paid in full with no balance movement and no credit notes; a test overrides exactly the fact it is
 * about. `total_excluding_tax` defaults to the sum of the line amounts — the self-check a real invoice satisfies.
 */
function PAID(o: { id?: string; amount_paid: number; lines: Array<{ amount: number }>; pi?: string; payments?: Array<{ pi: string; amount: number }> } & Record<string, unknown>) {
  const { id = 'in_1', amount_paid, lines, pi = 'pi_1', payments, ...rest } = o;
  return {
    id, created: JUL_1, status: 'paid', currency: 'usd', amount_paid,
    total: amount_paid, total_excluding_tax: lines.reduce((s, l) => s + l.amount, 0),
    starting_balance: 0, ending_balance: 0, pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
    lines: { data: lines, has_more: false },
    payments: { data: (payments ?? (amount_paid > 0 ? [{ pi, amount: amount_paid }] : [])).map((p) => ({ status: 'paid', amount_paid: p.amount, payment: { payment_intent: p.pi } })), has_more: false },
    ...rest,
  };
}

const client = (invoices: unknown[], refunds: unknown[] | ((pi: string) => unknown[]) = [], creditNotes: unknown[] = []) => ({
  invoices: { list: () => paging(invoices) },
  refunds: { list: ({ payment_intent }: { payment_intent: string }) => paging((typeof refunds === 'function' ? refunds(payment_intent) : refunds).map(r => ({ created: JUL_1, currency: 'usd', payment_intent, ...(r as object) }))) },
  creditNotes: { list: () => paging(creditNotes) },
});

describe('StripeService.computeRefundPlan — tax basis + refundable-balance caps', () => {
  it('cash basis EXCLUDES the invoice\'s own tax (total − total_excluding_tax): $100 service + $20 tax, half used → $51.61, never $71.61', async () => {
    const plan = await svcWithClient(client([PAID({ amount_paid: 12000, total: 12000, total_excluding_tax: 10000, lines: [SUB_LINE(10000)] })])).computeRefundPlan('sub_1', NOW);
    // Jul 1 → Aug 1 2026, now Jul 16: unused = floor(10000 × 16d/31d) = 5161 — service value only, tax excluded
    expect(plan.total).toBe(5161);
    expect(plan.allocations).toEqual([{ paymentIntent: 'pi_1', amount: plan.total, invoiceId: 'in_1' }]);
  });

  /**
   * A prior refund on the funding PI (codex R2 #8), under owner decision D1 = BYTYPE-HOLD (2026-09-19). The same 9000
   * earlier refund now means three different things depending on its label. Until D1 all three read as the first
   * (a cap only), which paid out again for time an earlier SERVICE refund had already returned.
   */
  const withPriorRefund = (metadata: Record<string, string>) =>
    client([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)] })], [{ id: 're_prior', amount: 9000, status: 'succeeded', metadata }]);

  it('an UNLABELLED earlier refund (made by hand) HOLDS the refund for a person, with both amounts it could ACTUALLY pay', async () => {
    const plan = await svcWithClient(withPriorRefund({})).computeRefundPlan('sub_1', NOW);
    expect(plan.total).toBe(0);
    expect(plan.allocations).toEqual([]);
    // Goodwill would owe the unused 5161, but only 1000 is still refundable on the payment — so 1000 is offered (M8).
    expect(plan.hold).toEqual({ reason: 'unlabelled-prior-refund', unlabelledAmount: 9000, unlabelledCount: 1, ifService: 0, ifGoodwill: 1000 });
  });

  it('a GOODWILL earlier refund is not subtracted — it still caps what is left on the payment (only 1000 remains)', async () => {
    const plan = await svcWithClient(withPriorRefund({ spotctlRefundType: 'goodwill' })).computeRefundPlan('sub_1', NOW);
    expect(plan.total).toBe(1000);
    expect(plan.reason).toMatch(/capped by refundable balance/);
    expect(plan.hold).toBeUndefined();
  });

  it('a SERVICE earlier refund is subtracted — here it already returned more than the unused time, so nothing more', async () => {
    const plan = await svcWithClient(withPriorRefund({ spotctlRefundType: ' Service ' })).computeRefundPlan('sub_1', NOW);
    expect(plan).toMatchObject({ total: 0, allocations: [], deductedServiceRefunds: 9000 });
  });

  it('a person\'s decision on a held refund is applied: treat the unlabelled one as goodwill → the capped 1000', async () => {
    const plan = await svcWithClient(withPriorRefund({})).computeRefundPlan('sub_1', NOW, { unlabelledTreatment: 'goodwill' });
    expect(plan.total).toBe(1000);
    expect(plan.hold).toBeUndefined();
  });

  it('a refund THIS cancellation already made (a resumed run) neither holds nor subtracts', async () => {
    const plan = await svcWithClient(withPriorRefund({ spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused' })).computeRefundPlan('sub_1', NOW);
    expect(plan.hold).toBeUndefined();
    expect(plan.deductedServiceRefunds).toBeUndefined();
    expect(plan.total).toBe(1000); // it still counts against what is left on the payment, as every live refund does
  });

  it.each([
    ['goodwill', { idlezeroRefundType: 'goodwill' }, { spotctlRefundType: 'goodwill' }],
    ['service', { idlezeroRefundType: 'service' }, { spotctlRefundType: 'service' }],
    ['this cancellation', { idlezeroSubscription: 'sub_1', kind: 'immediate-cancel-unused' }, { spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused' }],
  ])('an earlier %s refund gives the same plan under the new label name, the old one, and both when they agree (W4a-7)', async (_kind, renamed, old) => {
    const [a, b, both] = await Promise.all([old, renamed, { ...old, ...renamed }]
      .map(async (m) => {
        // The plan notes the moment it was read; the three reads can fall in different milliseconds.
        const { sourcesObservedAt, ...plan } = await svcWithClient(withPriorRefund(m as Record<string, string>)).computeRefundPlan('sub_1', NOW);
        expect(sourcesObservedAt).toEqual(expect.any(String));
        return plan;
      }));
    expect(b).toEqual(a);
    expect(both).toEqual(a);
  });

  it.each([
    ['purposes', { spotctlRefundType: 'service', idlezeroRefundType: 'goodwill' }],
    ['subscriptions', { spotctlSubscription: 'sub_1', idlezeroSubscription: 'sub_2', kind: 'immediate-cancel-unused' }],
  ])('an earlier refund naming two different %s holds the refund and offers no amount (W4a-7)', async (_what, metadata) => {
    const plan = await svcWithClient(withPriorRefund(metadata as Record<string, string>)).computeRefundPlan('sub_1', NOW);
    expect(plan).toMatchObject({ total: 0, allocations: [] });
    expect(plan.hold).toBeDefined();
    expect(plan.hold).not.toHaveProperty('ifGoodwill', expect.any(Number));
  });

  it('an invoice line Stripe does NOT present as subscription service holds the refund, naming it (F02)', async () => {
    const fee = { amount: 2000, description: 'Onboarding fee', period: { start: JUL_1, end: AUG_1 }, parent: { type: 'invoice_item_details', invoice_item_details: { proration: false, subscription: null } } };
    const plan = await svcWithClient(client([PAID({ amount_paid: 12000, lines: [SUB_LINE(10000), fee] })])).computeRefundPlan('sub_1', NOW);
    expect(plan.total).toBe(0);
    expect(plan.hold).toEqual({ reason: 'unclassified-invoice-line', lines: [{ invoiceId: 'in_1', amount: 2000, description: 'Onboarding fee' }] });
  });

  it('the plan records what it was computed FROM — every funding payment, refunds that are not this cancellation\'s, credit notes, paid invoices', async () => {
    const refunds = [
      { id: 're_manual', amount: 700, status: 'succeeded', metadata: {} },
      { id: 're_ours', amount: 300, status: 'succeeded', metadata: { spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused' } },
      { id: 're_dead', amount: 999, status: 'failed', metadata: {} },
    ];
    const plan = await svcWithClient(client([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], post_payment_credit_notes_amount: 0 })], refunds)).computeRefundPlan('sub_1', NOW);
    expect(plan.inputs).toMatchObject({ version: 2, refundSourcesDigest: expect.stringMatching(/^[a-f0-9]{64}$/), fundingPaymentIntents: ['pi_1'], foreignRefunded: 700, creditNotes: 0, paidInvoices: ['in_1'] });
  });
});

/**
 * Refund review 2026-09-22 — how an invoice is READ. Each test pins one reproduced defect, and the three guards pin the
 * rule that an invoice which does not satisfy its own totals is HELD for a person rather than guessed at.
 */
describe('StripeService.computeRefundPlan — reading an invoice at face value, or not at all', () => {
  const at = async (invoices: unknown[], creditNotes: unknown[] = []) => svcWithClient(client(invoices, [], creditNotes)).computeRefundPlan('sub_1', NOW);

  it('M4 — a DISCOUNT reported beside the line is subtracted from its value: 2580, not 161', async () => {
    // 10000 plan at 50% off, 5000 paid; half used. The customer paid for 5000 of service; 5000 × 16/31 is unused.
    const plan = await at([PAID({ amount_paid: 5000, total_excluding_tax: 5000, lines: [SUB_LINE(10000, JUL_1, AUG_1, { discount_amounts: [{ amount: 5000 }] })] })]);
    expect(plan.total).toBe(2580);
  });

  it('M4 — pretax_credit_amounts (discounts and credit grants) is preferred when Stripe reports it', async () => {
    const plan = await at([PAID({ amount_paid: 5000, total_excluding_tax: 5000, lines: [SUB_LINE(10000, JUL_1, AUG_1, { pretax_credit_amounts: [{ amount: 5000, type: 'discount' }], discount_amounts: [{ amount: 5000 }] })] })]);
    expect(plan.total).toBe(2580); // counted ONCE — pretax credits already include the discount
  });

  it('M5 — tax INCLUDED in a line is taken out of its value, as it is out of the cash: 5161, not 4193', async () => {
    const plan = await at([PAID({ amount_paid: 12000, total: 12000, total_excluding_tax: 10000, lines: [SUB_LINE(12000, JUL_1, AUG_1, { taxes: [{ amount: 2000, tax_behavior: 'inclusive' }] })] })]);
    expect(plan.total).toBe(5161);
  });

  it('D-b — tax is SIGNED: an upgrade that credits back the old plan\'s tax keeps that credit in the cash basis: 1016, not 966', async () => {
    const plan = await at([
      PAID({ id: 'in_0', amount_paid: 1100, total: 1100, total_excluding_tax: 1000, lines: [SUB_LINE(1000)], pi: 'pi_0' }),
      // Upgrade on Jul 16: +1000 new plan, −500 old plan with −50 of its exclusive tax credited back → 450 collected.
      PAID({ id: 'in_1', created: JUL_16, amount_paid: 450, total: 450, total_excluding_tax: 500, pi: 'pi_1',
        lines: [SUB_LINE(1000, JUL_16, AUG_1), SUB_LINE(-500, JUL_16, AUG_1, { taxes: [{ amount: -50, tax_behavior: 'exclusive' }] })] }),
    ]);
    // cash (1100 − 100) + (450 + 50) = 1500; delivered 1000 × 15/31 ≈ 483.87 → 1016
    expect(plan.total).toBe(1016);
  });

  it('D7 — a credit invoice that put money INTO the balance: that credit stays credit, the cash refund is the unused 5161', async () => {
    const plan = await at([
      PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)] }),
      // A 4000 service credit for Jul 1-15, put on the customer's balance: nothing collected, balance 0 → −4000.
      PAID({ id: 'in_2', amount_paid: 0, total: -4000, total_excluding_tax: -4000, starting_balance: 0, ending_balance: -4000, lines: [SUB_LINE(-4000, JUL_1, JUL_16 - 86_400)] }),
    ]);
    expect(plan.total).toBe(5161); // without WITHHOLD the 4000 would be paid again as cash: 9161
  });

  it('M2 — a POST-PAYMENT credit note to the balance is withheld too: the invoice\'s own balance fields never show it', async () => {
    const note = { id: 'cn_1', status: 'issued', post_payment_amount: 4000, total: 4000, total_excluding_tax: 4000, out_of_band_amount: 0, refunds: [] };
    const plan = await at([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], post_payment_credit_notes_amount: 4000 })], [note]);
    expect(plan.total).toBe(1161); // unused 5161 − 4000 the customer already holds as credit; the old reading paid 5161
    expect(plan.inputs?.creditNotes).toBe(4000);
  });

  it('M2 — the part of a credit note that was refunded in CASH is not balance credit (D1 reads it as a refund)', async () => {
    const note = { id: 'cn_1', status: 'issued', post_payment_amount: 4000, total: 4000, total_excluding_tax: 4000, out_of_band_amount: 0, refunds: [{ amount_refunded: 4000, refund: 're_cn' }] };
    const plan = await at([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], post_payment_credit_notes_amount: 4000 })], [note]);
    expect(plan.total).toBe(5161); // no balance credit here; the refund itself is on the payment's refund list
  });

  const expectHeld = (plan: { total: number; hold?: unknown }, why: RegExp) => {
    expect(plan.total).toBe(0);
    expect(plan.hold).toMatchObject({ reason: 'unclassified-invoice-line', lines: [{ invoiceId: 'in_1', description: expect.stringMatching(why) }] });
  };

  it('GUARD — lines that do not add up to the invoice\'s own total before tax HOLD (a wrong reading of Stripe\'s fields cannot move money)', async () => {
    expectHeld(await at([PAID({ amount_paid: 9000, total: 9000, total_excluding_tax: 9000, lines: [SUB_LINE(10000)] })]), /add up to 10000, not the invoice's own 9000/);
  });

  it('GUARD — a payment that does not match the total and the balance change HOLDS', async () => {
    expectHeld(await at([PAID({ amount_paid: 10000, total: 9000, total_excluding_tax: 10000, lines: [SUB_LINE(10000)] })]), /does not match the invoice total/);
  });

  it('GUARD — a PRE-payment credit note HOLDS: it changed what was due, and the lines do not say how', async () => {
    expectHeld(await at([PAID({ amount_paid: 8000, total: 10000, lines: [SUB_LINE(10000)], pre_payment_credit_notes_amount: 2000 })]), /before it was paid/);
  });

  it('GUARD — a credit note that carries tax, or was settled outside Stripe, HOLDS', async () => {
    const taxed = { id: 'cn_t', status: 'issued', post_payment_amount: 1100, total: 1100, total_excluding_tax: 1000, out_of_band_amount: 0, refunds: [] };
    expectHeld(await at([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], post_payment_credit_notes_amount: 1100 })], [taxed]), /carries tax/);
    const outside = { id: 'cn_o', status: 'issued', post_payment_amount: 1000, total: 1000, total_excluding_tax: 1000, out_of_band_amount: 1000, refunds: [] };
    expectHeld(await at([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], post_payment_credit_notes_amount: 1000 })], [outside]), /outside Stripe/);
  });

  it('GUARD — credit notes that do not add up to what the invoice reports HOLD; a VOID note is not counted', async () => {
    const voided = { id: 'cn_v', status: 'void', post_payment_amount: 1000, total: 1000, total_excluding_tax: 1000, out_of_band_amount: 0, refunds: [] };
    expectHeld(await at([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], post_payment_credit_notes_amount: 1000 })], [voided]), /could not be read in full/);
  });

  it('GUARD — a missing total or balance HOLDS rather than defaulting to zero', async () => {
    expectHeld(await at([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], total_excluding_tax: null })]), /did not report/);
    expectHeld(await at([PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)], ending_balance: null })]), /did not report/);
  });
});

describe('StripeService.executeRefundPlan — attempt keys, resume, validation', () => {
  const INPUTS = { version: 2 as const, refundSourcesDigest: createHash('sha256').update('[]').digest('hex'), fundingPaymentIntents: ['pi_1'], foreignRefunded: 0, creditNotes: 0, paidInvoices: ['in_1'] };
  const PLAN = { total: 5000, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 5000, invoiceId: 'in_1' }], inputs: INPUTS };
  const INVOICES = [PAID({ amount_paid: 10000, lines: [SUB_LINE(10000)] })];

  it('after a FAILED prior refund the idempotency key advances (-a1) — Stripe must not replay the cached failure (codex R3 #3)', async () => {
    const create = jest.fn().mockResolvedValue({ id: 're_2', amount: 5000, status: 'pending' });
    const c = { ...client(INVOICES, [{ id: 're_1', amount: 5000, status: 'failed', metadata: { spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused' } }]) };
    (c.refunds as Record<string, unknown>).create = create;
    const results = await svcWithClient(c).executeRefundPlan('sub_1', PLAN);
    expect(create).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: 'refund-sub_1-pi_1-a1' });
    expect(results[0]).toMatchObject({ refundId: 're_2', status: 'pending' });
  });

  const failed = (id: string, metadata: Record<string, string>) => ({ id, amount: 5000, status: 'failed', metadata });
  const OLD = { spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused' };
  const NEW = { idlezeroSubscription: 'sub_1', kind: 'immediate-cancel-unused' };
  it.each([
    ['one with the new label name', [failed('re_1', NEW)], 'a1'],
    ['one with each label name', [failed('re_1', OLD), failed('re_2', NEW)], 'a2'],
  ])('the attempt number counts failed refunds of both label names: %s (W4a-7)', async (_label, earlier, attempt) => {
    const create = jest.fn().mockResolvedValue({ id: 're_9', amount: 5000, status: 'pending' });
    const c = client(INVOICES, earlier);
    (c.refunds as Record<string, unknown>).create = create;
    await svcWithClient(c).executeRefundPlan('sub_1', PLAN);
    expect(create).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: `refund-sub_1-pi_1-${attempt}` });
  });

  it.each([
    ['no stored label generation', {}, { ...OLD, spotctlRefundType: 'service' }],
    ['generation 1', { metadataGeneration: 1 as const }, { ...OLD, spotctlRefundType: 'service' }],
    ['generation 2', { metadataGeneration: 2 as const }, { ...NEW, idlezeroRefundType: 'service' }],
  ])('a plan with %s sends the same labels and key on every try, so Stripe sees one request (W4a-7)', async (_label, stored, metadata) => {
    const create = jest.fn().mockResolvedValue({ id: 're_9', amount: 5000, status: 'pending' });
    const c = client(INVOICES);
    (c.refunds as Record<string, unknown>).create = create;
    const svc = svcWithClient(c);
    await svc.executeRefundPlan('sub_1', { ...PLAN, ...stored });
    await svc.executeRefundPlan('sub_1', { ...PLAN, ...stored });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][0].metadata).toEqual(metadata);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  });

  it('a refund with two different labels on the payment stops the payout for a person, even when that refund failed (W4a-7)', async () => {
    const create = jest.fn();
    const c = client(INVOICES, [failed('re_1', { ...OLD, idlezeroSubscription: 'sub_2' })]);
    (c.refunds as Record<string, unknown>).create = create;
    await expect(svcWithClient(c).executeRefundPlan('sub_1', PLAN)).rejects.toMatchObject({ moneyMoved: true, message: expect.stringMatching(/two different labels/) });
    expect(create).not.toHaveBeenCalled();
  });

  it('a live matching refund at Stripe is REUSED (no create); a checkpointed allocation is skipped entirely (resume)', async () => {
    const create = jest.fn();
    const c = client(INVOICES, [{ id: 're_1', amount: 5000, status: 'pending', metadata: { spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused' } }]);
    (c.refunds as Record<string, unknown>).create = create;
    const svc = svcWithClient(c);
    const reused = await svc.executeRefundPlan('sub_1', PLAN);
    expect(create).not.toHaveBeenCalled();
    expect(reused[0]).toMatchObject({ refundId: 're_1' });
    const checkpoint = [{ paymentIntent: 'pi_1', amount: 5000, refundId: 're_1', status: 'pending' }];
    const resumed = await svc.executeRefundPlan('sub_1', PLAN, checkpoint);
    expect(resumed).toEqual(checkpoint); // no Stripe traffic at all for checkpointed allocations
  });

  it('a corrupted frozen plan is refused BEFORE touching money (codex R2 #11)', async () => {
    const svc = svcWithClient({ refunds: { list: () => paging([]), create: jest.fn() } });
    await expect(svc.executeRefundPlan('sub_1', { total: 5000, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 3000, invoiceId: 'i' }] }))
      .rejects.toThrow(/allocations sum 3000 ≠ total 5000/);
    await expect(svc.executeRefundPlan('sub_1', { total: 2, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 1, invoiceId: 'i' }, { paymentIntent: 'pi_1', amount: 1, invoiceId: 'i' }] }))
      .rejects.toThrow(/duplicate allocation/);
    await expect(svc.executeRefundPlan('sub_1', { total: 1, currency: null, allocations: [{ paymentIntent: 'pi_1', amount: 1, invoiceId: 'i' }] }))
      .rejects.toThrow(/missing currency/);
  });
});

/**
 * Refund review 2026-09-22, M1 / R-f (§2 core 2). A plan can wait hours before it is paid. The executor re-derives what
 * the plan was computed from before EVERY refund it creates, and refuses a plan the customer's history no longer matches.
 */
describe('StripeService.executeRefundPlan — refuses a plan the customer history no longer matches', () => {
  const two = [PAID({ amount_paid: 2000, lines: [SUB_LINE(2000)], payments: [{ pi: 'pi_A', amount: 1000 }, { pi: 'pi_B', amount: 1000 }] })];
  const INPUTS = { version: 2 as const, refundSourcesDigest: createHash('sha256').update('[]').digest('hex'), fundingPaymentIntents: ['pi_A', 'pi_B'], foreignRefunded: 0, creditNotes: 0, paidInvoices: ['in_1'] };

  it('a refund made by hand on a SIBLING payment — one this plan does not refund from — stops it before any money moves', async () => {
    const create = jest.fn();
    const c = client(two, (pi) => (pi === 'pi_A' ? [{ id: 're_hand', amount: 300, status: 'succeeded', metadata: { spotctlRefundType: 'service' } }] : []));
    (c.refunds as Record<string, unknown>).create = create;
    const plan = { total: 500, currency: 'usd', allocations: [{ paymentIntent: 'pi_B', amount: 500, invoiceId: 'in_1' }], inputs: INPUTS };
    const err = await svcWithClient(c).executeRefundPlan('sub_1', plan).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RefundPlanDriftError);
    expect(err).toMatchObject({ moneyMoved: false });
    expect((err as Error).message).toMatch(/from 0 to 300/);
    expect(create).not.toHaveBeenCalled();
  });

  it('a credit note issued after planning stops it too — the refund list alone would not show it', async () => {
    const create = jest.fn();
    const c = client([{ ...two[0], post_payment_credit_notes_amount: 400 }]);
    (c.refunds as Record<string, unknown>).create = create;
    const plan = { total: 500, currency: 'usd', allocations: [{ paymentIntent: 'pi_B', amount: 500, invoiceId: 'in_1' }], inputs: INPUTS };
    await expect(svcWithClient(c).executeRefundPlan('sub_1', plan)).rejects.toMatchObject({ moneyMoved: false, message: expect.stringMatching(/credit notes went from 0 to 400/) });
    expect(create).not.toHaveBeenCalled();
  });

  it('a change noticed AFTER this plan already refunded something says so — the remedy is a person, not a re-plan', async () => {
    let createdA = false;
    const create = jest.fn(async ({ payment_intent, amount }: { payment_intent: string; amount: number }) => { createdA = true; return { id: `re_${payment_intent}`, amount, status: 'pending' }; });
    const c = client(two, (pi) => (pi === 'pi_A' && createdA
      ? [{ id: 're_pi_A', amount: 300, status: 'pending', metadata: { spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused' } }, { id: 're_hand', amount: 50, status: 'succeeded', metadata: {} }]
      : []));
    (c.refunds as Record<string, unknown>).create = create;
    const plan = { total: 800, currency: 'usd', allocations: [{ paymentIntent: 'pi_A', amount: 300, invoiceId: 'in_1' }, { paymentIntent: 'pi_B', amount: 500, invoiceId: 'in_1' }], inputs: INPUTS };
    await expect(svcWithClient(c).executeRefundPlan('sub_1', plan, [], async () => undefined)).rejects.toMatchObject({ moneyMoved: true });
    expect(create).toHaveBeenCalledTimes(1); // pi_A only — our own 300 is not "foreign", the hand-made 50 is
  });

  it('a legacy plan without source identities refuses payment and requests safe recovery', async () => {
    // Re-planning it was withdrawn: on old records `executed` may be null, which says "unknown", not "nothing refunded".
    const create = jest.fn().mockResolvedValue({ id: 're_B', amount: 500, status: 'pending' });
    const c = client(two, pi => pi === 'pi_A' ? [{ id: 're_hand', amount: 300, status: 'succeeded', metadata: {} }] : []);
    (c.refunds as Record<string, unknown>).create = create;
    const legacy = { total: 500, currency: 'usd', allocations: [{ paymentIntent: 'pi_B', amount: 500, invoiceId: 'in_1' }] };
    await expect(svcWithClient(c).executeRefundPlan('sub_1', legacy)).rejects.toMatchObject({ moneyMoved: false });
    expect(create).not.toHaveBeenCalled();
  });

  it('an unchanged history pays out normally', async () => {
    const create = jest.fn().mockResolvedValue({ id: 're_B', amount: 500, status: 'pending' });
    const c = client(two);
    (c.refunds as Record<string, unknown>).create = create;
    const plan = { total: 500, currency: 'usd', allocations: [{ paymentIntent: 'pi_B', amount: 500, invoiceId: 'in_1' }], inputs: INPUTS };
    await expect(svcWithClient(c).executeRefundPlan('sub_1', plan)).resolves.toEqual([{ paymentIntent: 'pi_B', amount: 500, refundId: 're_B', status: 'pending' }]);
  });
});
