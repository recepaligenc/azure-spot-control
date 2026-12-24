/** The period a subscription is billed on. Declared here because the api, the web app and the mock layer must
 * all mean exactly the same thing by it — three copies is how one gets corrected and the others do not. */
export type BillingInterval = 'month' | 'year';

/**
 * THE ONE RULE ABOUT THE BILLING PERIOD: it may lengthen, never shorten (owner decision, 2026-09-24).
 *
 * The owner's words: "yıllık abonelik varsa ve kullanmaya başlamış ise iadesi olmamalı. aylıktan yıllığa
 * geçebilir ancak yıllıktan aylığa geçememeli." — a yearly subscription already in use is not refunded; monthly
 * may become yearly; yearly may NOT become monthly.
 *
 * WHAT WAS WRONG (finding `annual-to-monthly-upgrade-accepted`, 2026-09-19). Both paid-plan change routes decided
 * the period with `dto.interval ?? 'month'` and compared only the plan TIER, so a yearly customer moving to a
 * higher tier silently landed on a MONTHLY price: the period shortened, Stripe credited the unused year as a
 * negative proration, and a change nobody asked for was invoiced as an upgrade. Comparing tiers cannot see that,
 * because the tier genuinely did go up — the period is a second dimension the old check had no opinion about.
 *
 * WHY THIS IS A FILE AND NOT AN `if` IN THE CONTROLLER (§1.6 rule 2): three call sites (upgrade, upgrade-preview,
 * downgrade-to-a-paid-tier) must answer it the SAME way, and the preview must predict exactly what the upgrade
 * will do — a copy that drifts turns the preview into a lie about money.
 *
 * NOT IN SCOPE HERE: a NEW subscription (checkout) has no current period, so nothing can shorten — it keeps its
 * plain `?? 'month'` default. Cancelling to Free is not a period change either: it ends at period end, unrefunded,
 * which is the owner's refund rule already holding.
 */
export type IntervalDecision =
  | { readonly ok: true; readonly interval: BillingInterval }
  | { readonly ok: false; readonly reason: string };

/**
 * The period a plan change must use, or why it is refused.
 *
 * @param current   the period the subscription is billed on now — `null`/`undefined` when we never recorded it.
 * @param requested what the caller asked for; `undefined` means "unspecified", which is NOT the same as "monthly".
 *
 * FAIL CLOSED ON AN UNKNOWN CURRENT PERIOD. Unknown means we cannot prove the customer is not mid-year, and the
 * old code's answer to unknown was to assume monthly — the exact assumption that shortened a paid year. A refusal
 * costs a support message; the assumption costs the customer money and us a negative proration. Asking for `year`
 * explicitly still works from any state, because lengthening can shorten nothing.
 */
export function resolveBillingInterval(
  current: BillingInterval | null | undefined,
  requested: BillingInterval | undefined,
): IntervalDecision {
  if (requested === 'year') return { ok: true, interval: 'year' }; // year→year is a no-op, month→year lengthens
  if (current === 'month') return { ok: true, interval: requested ?? 'month' };
  if (current === 'year') {
    if (requested === undefined) return { ok: true, interval: 'year' }; // stay on the year the customer paid for
    return { ok: false, reason: 'a yearly plan cannot move to monthly billing — the yearly period runs to its end' };
  }
  return {
    ok: false,
    reason: 'your current billing period could not be confirmed, so this change is not applied automatically — '
      + 'choose yearly billing or contact support',
  };
}
