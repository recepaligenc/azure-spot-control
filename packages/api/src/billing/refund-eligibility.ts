import { DateTime } from 'luxon';
import type { BillingInterval } from './stripe.service';

/**
 * WHEN A CANCELLATION MAY REFUND MONEY (owner decision D17, 2026-09-24).
 *
 * The owner's words: "kullanıcı servisi hiç kullanmamış ise iade yapılabilir. ancak kullanmış ise ay veya yıl
 * sonuna kadar paketi korunmalı" — a customer who never used the service may be refunded; one who used it keeps
 * the plan to the end of the month or year and is not refunded.
 *
 * TWO CONDITIONS, decided from the owner's three answers on the same day:
 *  1. NEVER USED — "used" means the workspace has ever had a managed box. That is the product's unit of value;
 *     signing in and looking at screens is not using it. Measured over the WHOLE subscription, because "hiç
 *     kullanmamış" means never at all, not "not in this period".
 *  2. INSIDE THE WINDOW — 14 days from the start of the period being paid for. Without a window, a yearly
 *     customer could create nothing for eleven months and still be, literally, someone who never used it; the
 *     owner accepted the window for exactly that reason. The window is anchored to the CURRENT PERIOD rather
 *     than to the subscription's birth so that it means the same thing for a renewal as for a first purchase —
 *     each payment gets the same grace. Stated because it is a real choice, not an implementation detail.
 *
 * FAIL CLOSED. Anything that leaves the period unknowable refuses the refund rather than guessing at one: this
 * decides whether money leaves, and a guess in that direction cannot be taken back.
 *
 * PURE (§3.6): no I/O, no clock of its own. The caller supplies `now`, which is also what makes the window
 * testable without waiting fourteen days.
 */
export const REFUND_WINDOW_DAYS = 14;

export type RefundEligibility =
  | { readonly ok: true; readonly periodStartedAt: Date }
  | { readonly ok: false; readonly reason: string };

/**
 * The start of the period a subscription is currently being billed for.
 *
 * PREFER STRIPE'S OWN VALUE. `recordedStart` is `current_period_start` as mirrored from the subscription; when it
 * is present it IS the answer and nothing is derived.
 *
 * THE FALLBACK IS end-minus-one-interval, and its error is bounded and one-directional — stated precisely because
 * the previous version of this comment claimed "approximate by one day" and was wrong (cross-model review,
 * 2026-09-25, finding 9). Calendar arithmetic CLAMPS at a month end: a period running 31 Jan → 28 Feb derives a
 * start of 28 Jan, three days early, so a cancellation on day 13 is judged day 16 and an eligible refund is
 * refused. The clamp can only ever move the derived start EARLIER than the true one, never later, so the fallback
 * is strictly conservative: it has never paid a refund it should not have — it refused ones it should have
 * granted. The real bound is up to three days around a month-end anchor, not one day anywhere.
 */
export function periodStartFrom(
  currentPeriodEnd: Date | null | undefined,
  interval: BillingInterval | null | undefined,
  recordedStart?: Date | null,
): Date | null {
  if (recordedStart instanceof Date && Number.isFinite(recordedStart.getTime())) return recordedStart;
  if (!(currentPeriodEnd instanceof Date) || !Number.isFinite(currentPeriodEnd.getTime())) return null;
  if (interval !== 'month' && interval !== 'year') return null; // unknown period length ⇒ unknowable start
  const end = DateTime.fromJSDate(currentPeriodEnd, { zone: 'utc' });
  return (interval === 'year' ? end.minus({ years: 1 }) : end.minus({ months: 1 })).toJSDate();
}

export function refundEligibility(input: {
  everUsed: boolean;
  periodStartedAt: Date | null;
  now: Date;
  windowDays?: number;
}): RefundEligibility {
  const { everUsed, periodStartedAt, now } = input;
  const windowDays = input.windowDays ?? REFUND_WINDOW_DAYS;
  if (everUsed) {
    return {
      ok: false,
      reason: 'this workspace has used the service — the plan runs to the end of the period it was paid for and nothing is refunded. Cancel at period end instead.',
    };
  }
  if (!(periodStartedAt instanceof Date) || !Number.isFinite(periodStartedAt.getTime())
      || !(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return { ok: false, reason: 'the period this payment covers could not be established, so no refund is applied automatically — resolve it by hand.' };
  }
  const elapsedDays = (now.getTime() - periodStartedAt.getTime()) / 86_400_000;
  if (elapsedDays > windowDays) {
    return {
      ok: false,
      reason: `more than ${windowDays} days have passed since this billing period began (${Math.floor(elapsedDays)}) — the plan runs to the end of the period it was paid for.`,
    };
  }
  // A start in the FUTURE (clock skew, or a period that has not begun) is inside the window, never outside it.
  return { ok: true, periodStartedAt };
}
