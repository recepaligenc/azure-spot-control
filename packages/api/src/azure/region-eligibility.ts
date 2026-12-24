/**
 * Region eligibility — the one canonical rule for Microsoft's "this region is not accepting new resources for this
 * subscription" refusal (decision LIVE-F2-1: A1 + SUB, plan `process/review-logs/2026-10-23-policy-precheck/plan-v7.md`).
 *
 * WHAT THE SIGNAL MEANS. It is Microsoft's own eligibility decision for the SUBSCRIPTION in that region. It is NOT a
 * customer policy (nothing the customer's admin assigned produced it, so no policy edit can lift it) and it is NOT a
 * permission problem (the caller is authorised; the subscription as a whole is simply not admitted to that region).
 * Collapsing it into either of those would send the operator to fix the wrong thing.
 *
 * WHERE IT WAS OBSERVED. The live refusals of 2026-10-23: every network write in the refused region came back as
 * HTTP 403, code `RequestDisallowedByAzure`, with the message "...The selected region is currently not accepting new
 * customers: https://aka.ms/locationineligible." Evidence:
 * `process/review-logs/2026-10-23-policy-precheck/activity-log-failed-1620-1650.json`.
 *
 * FAILS CLOSED. The rule needs all three of: status 403 (or absent), the exact code `RequestDisallowedByAzure`, and
 * one of Microsoft's two location-ineligible markers in the message — the link OR the phrase (plan v7 §5.1). A reworded
 * message that keeps EITHER marker still yields the signal; only when NEITHER remains does this return null, so no
 * region mark is written on a guess (review round 2, R2-01; the either-marker rule is the approved plan's). A missed refusal costs another
 * failed attempt; a wrongly marked region would show a needless advisory warning (the region always stays
 * selectable, plan v7 §5.3).
 *
 * PURE. No I/O, no logging, and no part of the message is returned or stored (messages can carry resource names).
 * The field VALUES are `unknown` and are only ever compared with `===` or tested with `typeof`; `toString` is never
 * called on a non-string, so a hostile value is never coerced. A throwing getter on the input object itself is the
 * caller's bug and propagates, deliberately (it is not swallowed).
 */

/** The only signal this module produces. */
export type RegionRefusalSignal = 'region-not-accepting';

/** The exact Azure error code, compared case-sensitively. */
const REGION_REFUSAL_CODE = 'RequestDisallowedByAzure';

/** Microsoft's location-ineligible markers: the documentation link, or the phrase. Matched case-insensitively. */
const LOCATION_INELIGIBLE_MARKERS: readonly string[] = ['aka.ms/locationineligible', 'currently not accepting new customers'];

export function regionRefusalSignal(input: { status?: unknown; code?: unknown; message?: unknown }): RegionRefusalSignal | null {
  const { status, code, message } = input;
  if (status !== undefined && status !== 403) return null;
  if (code !== REGION_REFUSAL_CODE) return null;
  if (typeof message !== 'string') return null;
  const lowered = message.toLowerCase();
  return LOCATION_INELIGIBLE_MARKERS.some((marker) => lowered.includes(marker)) ? 'region-not-accepting' : null;
}
