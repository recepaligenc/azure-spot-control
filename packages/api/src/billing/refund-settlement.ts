/**
 * ONE verdict about a refund record's terminal state, computed from the WHOLE checkpoint set.
 *
 * WHY THIS FILE EXISTS (F14, plan/code review 2026-09-08). Two writers decided terminal status independently and
 * both decided it the same wrong way: the executor in `platform-billing.controller.ts` and the settlement webhook
 * in `billing.controller.ts`. Each did `entries.find(e => failed || canceled)` — the FIRST dead checkpoint only —
 * and each `$pull`ed just that one, while judging completion with `entries.every(e => e.status === 'succeeded')`
 * over a list that still contained the dead entries it had not removed. So two refund-failure webhooks arriving
 * during one execution left a survivor: a later retry whose every result succeeded still landed a record reading
 * `failed`, and the operator's view said `settled: false` with a stale error. Reproduced in
 * `process/review-logs/2026-09-08-refund-durability/settlement-convergence-repro.log`.
 *
 * WHAT THIS IS NOT. It does not delete the `$pull`. An earlier design round proposed exactly that and was refuted:
 * the pull performs a SECOND, undocumented job — it is what lets the executor's resume rule
 * (`stripe.service.ts` filters `e.status !== 'failed' && e.status !== 'canceled'`) re-attempt precisely the dead
 * allocation without re-refunding a covered one. Removing it would have moved money. So the fix is narrower and
 * duller than "restructure the checkpoints": pull ALL the dead entries instead of the first, and judge completion
 * on the LIVE ones.
 *
 * NO CENTS MOVE. Amounts come from the frozen plan and duplicate suppression is unchanged; this decides only what
 * the record SAYS about work already done. The round-one candidates claimed that too and were refuted for it —
 * this one earns the claim by leaving the pull and the resume filter alone.
 *
 * PURE (§3.6): no I/O, no clock, no randomness. Same inputs ⇒ same verdict, which is what lets both writers share
 * it and what makes the interleavings testable without a database.
 */

/** The Stripe statuses that mean this checkpoint will never settle as money moved. */
const DEAD_STATUSES = new Set(['failed', 'canceled']);

/**
 * Stripe refund statuses that are FINAL: the money has moved, or definitively has not.
 *
 * Exported because the SAME set has to be readable by a Mongo filter and by a plain check, and two copies of
 * "which statuses are final" is how one of them gets corrected and the other does not (§1.6 rule 2).
 */
export const TERMINAL_REFUND_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'canceled']);

export function isTerminalRefundStatus(status: string | undefined | null): boolean {
  return typeof status === 'string' && TERMINAL_REFUND_STATUSES.has(status);
}

/**
 * May an arriving status REPLACE the one a checkpoint already holds? (finding B04, 2026-09-10)
 *
 * Stripe does not guarantee webhook delivery order, and the checkpoint used to be overwritten by whatever
 * arrived last. A `pending` delivered after its own `succeeded` therefore moved a settled refund backwards: the
 * record said succeeded while its checkpoint said pending, and the two disagreed permanently.
 *
 * The rule is one sentence: A NON-TERMINAL STATUS NEVER OVERWRITES A TERMINAL ONE.
 *
 * What it deliberately does NOT do is freeze a terminal status. A refund really can be reported succeeded and
 * then fail — a bank rejection days later — and refusing that would replace a stale-pending bug with a
 * suppressed-failure one, which is worse: the first disagrees with itself visibly, the second is silently wrong
 * about money. So terminal→terminal is allowed and only the backwards step is refused.
 */
export function acceptsRefundStatus(current: string | undefined | null, incoming: string): boolean {
  if (!isTerminalRefundStatus(current)) return true; // nothing final to protect
  return isTerminalRefundStatus(incoming);
}

/** A checkpoint as persisted on the record (a structural subset of `RefundExecution`). */
export interface SettlementCheckpoint {
  refundId: string;
  status: string;
}

export interface SettlementVerdict {
  /** The terminal status to persist. */
  status: 'failed' | 'succeeded' | 'submitted';
  /** EVERY dead checkpoint's refundId — the set to `$pull`, not just the first one found. */
  dead: string[];
  /** Is every allocation covered by a settled checkpoint? Judged on the LIVE entries only. */
  settled: boolean;
  /** The operator-facing reason, naming every dead refund rather than whichever one was found first. */
  error: string | null;
}

/**
 * Decide the terminal state of a refund record.
 *
 * @param entries         the checkpoints currently on the record (a re-read, never in-memory results)
 * @param allocationCount how many allocations the FROZEN plan has — the number that must be covered
 */
export function settlementVerdict(
  entries: readonly SettlementCheckpoint[] | null | undefined,
  allocationCount: number,
): SettlementVerdict {
  const all = entries ?? [];
  const dead = all.filter((e) => DEAD_STATUSES.has(e.status));
  const live = all.filter((e) => !DEAD_STATUSES.has(e.status));

  /**
   * Completion is judged on the LIVE entries — and this line is DEFENCE IN DEPTH, not the correction.
   *
   * I first wrote that judging on `live` "is the whole correction". It is not, and a mutation test proved it: on
   * the reachable path `live` and `all` are identical, because the dead branch below returns `settled: false`
   * before this value is ever used. Swapping one for the other changes nothing, and no test caught the swap —
   * correctly, since the mutation is semantically inert.
   *
   * The load-bearing change is in the dead branch: pulling EVERY dead id rather than the first, so that the NEXT
   * read has no dead entry left to vote against completion. That is what the old code got wrong, and that is what
   * the tests pin. The filter stays because it keeps the completion rule correct on its own terms if the early
   * return is ever removed — but it is not what fixes F14, and saying so would be a comment claiming a mechanism
   * it does not have (§1.1).
   *
   * A plan with no allocations is complete by definition; nothing was owed.
   */
  const settled = allocationCount === 0 || (live.length >= allocationCount && live.every((e) => e.status === 'succeeded'));

  if (dead.length > 0) {
    return {
      status: 'failed',
      dead: dead.map((e) => e.refundId),
      settled: false,
      // Every dead refund is named. Reporting only the first is what let a second failure stay invisible while the
      // record blamed a refund the operator had already retried.
      error:
        dead.length === 1
          ? `refund ${dead[0].refundId} ${dead[0].status} at Stripe — retry to re-attempt it`
          : `${dead.length} refunds did not settle at Stripe (${dead.map((e) => `${e.refundId} ${e.status}`).join(', ')}) — retry to re-attempt them`,
    };
  }

  return { status: settled ? 'succeeded' : 'submitted', dead: [], settled, error: null };
}

/**
 * Match a refund record ONLY while its checkpoints are the ones a verdict was computed from.
 *
 * Two writers judge the same record — the executor after its Stripe calls, and the settlement webhook — and a
 * verdict is only valid against the checkpoint set it read. `null` matches a missing field as well as an explicit
 * null, so a row written before `checkpointsRev` existed fences correctly at 0 rather than matching nothing.
 *
 * It is a COUNTER rather than a timestamp on purpose: two writes inside one millisecond carry the same `Date`,
 * and a controlled same-millisecond test walked straight through an `updatedAt` guard.
 */
export function atCheckpointRev(rev: number): Record<string, unknown> {
  return { checkpointsRev: rev === 0 ? { $in: [0, null] } : rev };
}

/**
 * ONE outcome for an operator who pressed ONE button, over however many records that button had to run.
 *
 * B05 exists because `refund-retry` used to execute a single SELECTED record. An organisation can hold several
 * records that still need action — one per subscription it has cancelled — so selecting one meant the others
 * were never executed by anybody, while the caller was told the operation had succeeded. The selection is gone;
 * this is what makes the plural result reportable through a response shape that carries one.
 *
 * The rules, each defending a specific way a plural result lies when it is flattened:
 *  - a SINGLE outcome is returned untouched. Every existing one-record behaviour — its exact `reason` string
 *    included — is then byte-identical to before, so this cannot regress the common case.
 *  - the FIRST error wins and is never dropped. A failure hidden behind a later success is precisely the
 *    shadowing this fix removes; the UI keeps its retry affordance only while an error is present.
 *  - `amount` sums only outcomes that did NOT error. An errored outcome reports its PLAN total — money owed,
 *    not money started — and adding that to the total would tell the operator a refund began that did not.
 *  - `reason` is carried only when the total is zero, which is the only case a caller reads it in: a reason
 *    printed beside a non-zero amount would describe one record as though it described the request.
 *  - MIXED currencies cannot be one number, so they are not made into one. The refunds have really started, so
 *    this is not a failure to refund — it is a refusal to summarise, and it says so, because a silent pick of
 *    one currency's total would misstate money.
 *  - a HELD record is never summarised away (refund review 2026-09-22, M6). A held outcome has amount 0 and no
 *    error, so it used to vanish behind a sibling's "nothing refundable" — the one reason a held refund must never
 *    carry. The first hold travels in `held`, the count in `heldCount`, and the zero-total reason says holds wait.
 */
export interface AggregatableRefundOutcome<T, H = unknown> {
  amount: number;
  currency: string | null;
  refunds: T[];
  settled: boolean;
  reason?: string;
  held?: H;
  heldCount?: number;
  error: string | null;
}

export function aggregateRefundOutcomes<T, H = unknown>(
  outcomes: AggregatableRefundOutcome<T, H>[],
): AggregatableRefundOutcome<T, H> {
  if (outcomes.length === 1) return outcomes[0];
  if (outcomes.length === 0) {
    return { amount: 0, currency: null, refunds: [], settled: true, reason: 'nothing to retry', error: null };
  }
  const started = outcomes.filter((o) => o.error === null);
  const currencies = [...new Set(started.map((o) => o.currency).filter((c): c is string => c !== null))];
  const firstError = outcomes.find((o) => o.error !== null)?.error ?? null;
  const mixed = currencies.length > 1
    ? `refunds started in more than one currency (${currencies.join(', ')}) — they cannot be reported as one amount; see the audit row for each subscription`
    : null;
  const amount = mixed ? 0 : started.reduce((sum, o) => sum + o.amount, 0);
  const holds = outcomes.filter((o) => o.held !== undefined);
  const zeroReason = holds.length > 0
    ? `${holds.length === 1 ? 'a refund is' : `${holds.length} refunds are`} held for a decision`
    : outcomes.find((o) => o.reason)?.reason ?? 'nothing refundable';
  return {
    amount,
    currency: currencies.length === 1 ? currencies[0] : null,
    refunds: outcomes.flatMap((o) => o.refunds),
    settled: outcomes.every((o) => o.settled),
    ...(amount === 0 && !firstError && !mixed ? { reason: zeroReason } : {}),
    ...(holds.length > 0 ? { held: holds[0].held as H, heldCount: holds.length } : {}),
    error: firstError ?? mixed,
  };
}
