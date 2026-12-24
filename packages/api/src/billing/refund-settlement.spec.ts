/**
 * The settlement verdict — held to the interleaving that produced F14.
 *
 * The reproduced defect (process/review-logs/2026-09-08-refund-durability/settlement-convergence-repro.log): two
 * refund-failure webhooks arrive during one execution; the writer removes only the FIRST dead checkpoint and then
 * judges completion with `every()` over a list that still holds the second. A later retry whose every result
 * succeeded therefore left the record reading `failed`, with `settled: false` and a stale error naming a refund
 * the operator had already retried.
 *
 * These are money-adjacent invariants (§2 core 2), so they assert the NUMBERS and the SETS, not the shape.
 */
import { settlementVerdict, acceptsRefundStatus, isTerminalRefundStatus, aggregateRefundOutcomes } from './refund-settlement';

const ok = (id: string) => ({ refundId: id, status: 'succeeded' });
const dead = (id: string, status = 'failed') => ({ refundId: id, status });
const pending = (id: string) => ({ refundId: id, status: 'pending' });

describe('settlementVerdict', () => {
  it('THE REGRESSION: with TWO dead checkpoints, both are pulled — not just the first', () => {
    const v = settlementVerdict([dead('re_a'), ok('re_b'), dead('re_c', 'canceled')], 2);
    expect(v.dead).toEqual(['re_a', 're_c']);
    expect(v.status).toBe('failed');
  });

  it('THE REGRESSION: a surviving dead entry no longer votes against completion', () => {
    // The old rule ran every() across the WHOLE list, so a dead entry the same write was about to remove still
    // forced settled:false — and a dead checkpoint can never become 'succeeded', so it forced it forever.
    const v = settlementVerdict([dead('re_old'), ok('re_1'), ok('re_2')], 2);
    expect(v.dead).toEqual(['re_old']);
    // this write is `failed` because something died, but the live entries DO cover the plan:
    expect(settlementVerdict([ok('re_1'), ok('re_2')], 2).settled).toBe(true);
    expect(settlementVerdict([ok('re_1'), ok('re_2')], 2).status).toBe('succeeded');
  });

  it('names EVERY dead refund, so a second failure is not hidden behind the first', () => {
    const one = settlementVerdict([dead('re_a')], 1);
    expect(one.error).toMatch(/re_a failed/);
    const two = settlementVerdict([dead('re_a'), dead('re_b', 'canceled')], 2);
    expect(two.error).toMatch(/2 refunds did not settle/);
    expect(two.error).toMatch(/re_a failed/);
    expect(two.error).toMatch(/re_b canceled/);
  });

  it('a plan with every allocation settled is succeeded', () => {
    expect(settlementVerdict([ok('a'), ok('b')], 2)).toEqual({ status: 'succeeded', dead: [], settled: true, error: null });
  });

  it('a pending checkpoint keeps the record submitted — only settled money is done', () => {
    const v = settlementVerdict([ok('a'), pending('b')], 2);
    expect(v.status).toBe('submitted');
    expect(v.settled).toBe(false);
    expect(v.error).toBeNull();
  });

  it('fewer live checkpoints than allocations is NOT settled, however healthy they look', () => {
    expect(settlementVerdict([ok('a')], 2).settled).toBe(false);
    expect(settlementVerdict([ok('a')], 2).status).toBe('submitted');
  });

  it('a plan with no allocations is complete by definition — nothing was owed', () => {
    expect(settlementVerdict([], 0)).toEqual({ status: 'succeeded', dead: [], settled: true, error: null });
  });

  it('an absent checkpoint list is not a crash and not a success', () => {
    expect(settlementVerdict(null, 1).status).toBe('submitted');
    expect(settlementVerdict(undefined, 1).settled).toBe(false);
  });

  it('canceled counts as dead exactly like failed — both mean the money did not move', () => {
    expect(settlementVerdict([dead('a', 'canceled')], 1).dead).toEqual(['a']);
    expect(settlementVerdict([dead('a', 'failed')], 1).dead).toEqual(['a']);
  });

  it('an UNKNOWN Stripe status is live, not dead — it may still settle, and guessing would move a verdict', () => {
    // 'requires_action' is a real Stripe refund status. Treating an unrecognised one as dead would pull a
    // checkpoint whose money may yet move, and the resume rule would then re-refund that allocation.
    const v = settlementVerdict([ok('a'), { refundId: 'b', status: 'requires_action' }], 2);
    expect(v.dead).toEqual([]);
    expect(v.status).toBe('submitted');
    expect(v.settled).toBe(false);
  });

  it('extra live checkpoints beyond the allocation count do not break completion', () => {
    // A retry can leave more settled checkpoints than allocations; that is coverage, not a fault.
    expect(settlementVerdict([ok('a'), ok('b'), ok('c')], 2).status).toBe('succeeded');
  });
});

/**
 * The monotonicity rule as its own contract (B04). The webhook enforces it in a Mongo filter, so these pin the
 * RULE rather than the query — including the half the filter shape makes unreachable from an e2e: whether a
 * terminal status may be replaced by another terminal one.
 */
describe('acceptsRefundStatus — a non-terminal status never overwrites a terminal one', () => {
  it('refuses the backwards step that reordered delivery produces', () => {
    expect(acceptsRefundStatus('succeeded', 'pending')).toBe(false);
    expect(acceptsRefundStatus('failed', 'pending')).toBe(false);
    expect(acceptsRefundStatus('canceled', 'requires_action')).toBe(false);
  });

  it('ALLOWS a terminal correction — a refund can succeed and then fail at the bank', () => {
    // Freezing terminal statuses would trade a visible disagreement for a silently suppressed failure.
    expect(acceptsRefundStatus('succeeded', 'failed')).toBe(true);
    expect(acceptsRefundStatus('failed', 'succeeded')).toBe(true);
  });

  it('has nothing to protect when the checkpoint is not yet final', () => {
    for (const current of ['pending', 'requires_action', undefined, null, '']) {
      expect(acceptsRefundStatus(current, 'pending')).toBe(true);
      expect(acceptsRefundStatus(current, 'succeeded')).toBe(true);
    }
  });

  it('an UNRECOGNISED status is not terminal — it protects nothing and is not protected', () => {
    // Guards the direction that would be silent: treating an unknown status as final would freeze a checkpoint
    // on a value Stripe never promised.
    expect(isTerminalRefundStatus('in_transit')).toBe(false);
    expect(acceptsRefundStatus('in_transit', 'pending')).toBe(true);
  });
});

/**
 * The plural-outcome summary (B05). Every case here is a way a flattened result could MISSTATE money, which is
 * why this is a table rather than a happy-path check: the caller renders one number and one error, and each rule
 * below decides which number and which error that is.
 */
describe('aggregateRefundOutcomes — one honest answer for however many records ran', () => {
  const ok = (amount: number, currency: string | null = 'usd') =>
    ({ amount, currency, refunds: [{ id: `re_${amount}` }], settled: true, error: null });
  const bad = (amount: number, error: string) =>
    ({ amount, currency: 'usd', refunds: [], settled: false, error });

  it('returns a SINGLE outcome untouched, so the one-record case cannot regress', () => {
    const one = { amount: 0, currency: 'usd', refunds: [], settled: true, reason: 'period fully used', error: null };
    expect(aggregateRefundOutcomes([one])).toBe(one);
  });

  it('sums what actually started across several records', () => {
    expect(aggregateRefundOutcomes([ok(500), ok(250)])).toMatchObject({ amount: 750, currency: 'usd', error: null });
  });

  it('surfaces the FIRST error rather than letting a later success hide it', () => {
    expect(aggregateRefundOutcomes([bad(900, 'stripe down'), ok(250)])).toMatchObject({ error: 'stripe down' });
    // ...and in the other order too: position must not decide whether a failure is reported.
    expect(aggregateRefundOutcomes([ok(250), bad(900, 'stripe down')])).toMatchObject({ error: 'stripe down' });
  });

  it("does NOT count an errored record's plan total as money that moved", () => {
    // 900 is what that record OWES. Adding it would tell the operator a refund began that did not.
    expect(aggregateRefundOutcomes([bad(900, 'stripe down'), ok(250)]).amount).toBe(250);
  });

  it('refuses to summarise MIXED currencies instead of inventing a single total', () => {
    const v = aggregateRefundOutcomes([ok(500, 'usd'), ok(400, 'eur')]);
    expect(v.amount).toBe(0);
    expect(v.currency).toBeNull();
    expect(v.error).toMatch(/more than one currency/);
    expect(v.error).toMatch(/usd/);
    expect(v.error).toMatch(/eur/);
  });

  it('carries a reason ONLY when the total is zero, which is the only case a caller reads it', () => {
    const zero = { amount: 0, currency: 'usd', refunds: [], settled: true, reason: 'period fully used', error: null };
    expect(aggregateRefundOutcomes([zero, { ...zero, reason: undefined }])).toMatchObject({ amount: 0, reason: 'period fully used' });
    expect(aggregateRefundOutcomes([zero, ok(500)]).reason).toBeUndefined();
  });

  it('is settled only when EVERY record settled, and concatenates their executions', () => {
    expect(aggregateRefundOutcomes([ok(500), { ...ok(250), settled: false }])).toMatchObject({ settled: false });
    expect(aggregateRefundOutcomes([ok(500), ok(250)]).refunds).toHaveLength(2);
  });

  it('answers an EMPTY list without pretending money was involved', () => {
    expect(aggregateRefundOutcomes([])).toMatchObject({ amount: 0, currency: null, error: null, settled: true });
  });

  it('ignores a null currency on a zero outcome rather than reading it as a second currency', () => {
    // A "no refund record" outcome carries currency null; treating that as a currency would fake a mixed-currency
    // refusal on a perfectly ordinary org.
    const none = { amount: 0, currency: null, refunds: [], settled: true, error: null };
    expect(aggregateRefundOutcomes([ok(500), none])).toMatchObject({ amount: 500, currency: 'usd', error: null });
  });

  /**
   * Refund review 2026-09-22, M6 (§2 core 2). A held outcome has amount 0 and no error, so it vanished behind a
   * sibling's "nothing refundable" — the one reason a held refund must never be reported with.
   */
  it('a HELD record is never summarised away: the hold and the count travel, and the reason says holds are waiting', () => {
    const settledZero = { amount: 0, currency: 'usd', refunds: [], settled: true, reason: 'nothing refundable', error: null };
    const held = { amount: 0, currency: 'usd', refunds: [], settled: false, reason: 'held — …', held: { reason: 'unlabelled-prior-refund' }, error: null };
    const out = aggregateRefundOutcomes([settledZero, held]);
    expect(out).toMatchObject({ amount: 0, settled: false, held: { reason: 'unlabelled-prior-refund' }, heldCount: 1, error: null });
    expect(out.reason).toBe('a refund is held for a decision');
    expect(out.reason).not.toMatch(/nothing refundable/);
    expect(aggregateRefundOutcomes([held, held, settledZero]).reason).toBe('2 refunds are held for a decision');
  });

  it('beside money that DID start, a hold is still carried even though no zero-total reason is printed', () => {
    const paid = { amount: 500, currency: 'usd', refunds: [], settled: false, error: null };
    const held = { amount: 0, currency: 'usd', refunds: [], settled: false, held: { reason: 'unclassified-invoice-line' }, error: null };
    expect(aggregateRefundOutcomes([paid, held])).toMatchObject({ amount: 500, heldCount: 1, held: { reason: 'unclassified-invoice-line' } });
  });
});
