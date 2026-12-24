import type { ExpressProviderResultV1, ProviderRegistrationOutcomeV1 } from './m7-express-connect';

/**
 * PURE — GRANT-1 W3: how successive answers about one resource provider combine, and what the combination means for
 * the owner. Shared by the API (`express-provider-registration.ts`, the grant and the account re-check) and the mock
 * layer, so both answer from ONE copy of the rules (build review R6A1-B2: a hand-kept mock copy had drifted).
 */

const REFUSALS = new Set<ProviderRegistrationOutcomeV1>(['refused-unauthorized', 'refused-forbidden']);

type Refusal = 'refused-unauthorized' | 'refused-forbidden';
const NEG = Number.NEGATIVE_INFINITY;
/** A time as milliseconds; a missing or unreadable time is the oldest possible (it never outranks a known one). */
const ms = (iso: string | null | undefined): number => {
  const v = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(v) ? v : NEG;
};
/**
 * One spelling per instant (review R12A-B2): a valid time is stored as `toISOString()`, so the same instant written as
 * 'Z' or '+00:00', with or without milliseconds, compares and stores identically. An invalid string is kept as given.
 */
const canon = (iso: string | undefined): string | undefined => {
  if (iso === undefined) return undefined;
  const v = Date.parse(iso);
  return Number.isFinite(v) ? new Date(v).toISOString() : iso;
};
/** The later of two times; at the same instant (or both invalid) the larger string, so the choice never depends on order. */
const latest = (a: string | undefined, b: string | undefined): string | undefined => {
  if (a === undefined) return canon(b);
  if (b === undefined) return canon(a);
  const d = ms(a) - ms(b);
  if (d !== 0 && !Number.isNaN(d)) return canon(d > 0 ? a : b);
  const ca = canon(a)!; const cb = canon(b)!;
  return ca >= cb ? ca : cb;
};
/**
 * When a reading's answer was given. A COMBINED reading's is its stored `asOf` only (R15A-B1): its observation is
 * chosen independently, so falling back to the observation time would lend one candidate another's time.
 */
const atOf = (r: ExpressProviderResultV1): string | undefined => (r.combined ? r.asOf : r.asOf ?? r.observedAt);

/**
 * One reading's parts, each with its own time. Review R12A-B1: a COMBINED reading (`combined: true`, only ever made by
 * `combine`) gives its stored parts and nothing else — never parts re-derived from the outcome it shows, which would
 * resurrect a refusal it had already cleared. A FRESH reading derives its parts from its own answer (the only stored
 * parts it may carry are a journal step's `uncertainSince` / `settledAt`).
 */
function partsOf(r: ExpressProviderResultV1) {
  const at = atOf(r);
  if (r.combined) {
    const refusal: Refusal | null = r.unresolvedRefusal ?? null;
    return { at, refusal, refusedAt: refusal ? r.refusedAt : undefined, progressAt: r.progressAt,
      uncertainSince: r.uncertainSince, settledAt: r.settledAt };
  }
  const refusal: Refusal | null = REFUSALS.has(r.outcome) ? r.outcome as Refusal : null;
  return {
    at,
    refusal,
    refusedAt: refusal ? at : undefined,
    progressAt: r.outcome === 'registered' || r.outcome === 'registering' ? at : undefined,
    uncertainSince: r.uncertainSince ?? (r.dispatch === 'sent-outcome-unknown' ? at : undefined),
    settledAt: r.settledAt ?? (r.dispatch === 'sent' ? at : undefined),
  };
}

/**
 * Ties (review R10A-B2, R11A-B1): two candidates at the SAME instant are ordered by a fixed, conservative key built ONLY
 * from the fields that candidate contributes — never from a whole reading, whose other fields combining rewrites (a key
 * over rewritten content made the choice depend on grouping). Answers: the one claiming less wins (a refusal over "not
 * registered" over transient answers over progress), then the less certain dispatch. Observations: the one claiming
 * less, then by observer. Candidates equal on time and key contribute identical values, so either may be taken.
 */
const ANSWER_RANK: Record<string, number> = {
  'refused-forbidden': 10, 'refused-unauthorized': 9, 'not-registered': 8, unknown: 7, conflict: 6, malformed: 5,
  unavailable: 4, throttled: 3, deferred: 2, registering: 1, registered: 0,
};
const DISPATCH_RANK: Record<string, number> = { 'sent-outcome-unknown': 2, sent: 1, none: 0 };
const OBSERVATION_RANK: Record<string, number> = { NotRegistered: 3, Unregistering: 2, Registering: 1, Registered: 0, unreadable: -1 };
const OBSERVER_RANK: Record<string, number> = { administrator: 1, app: 0 };
/**
 * The later of two candidates by their time, then by `key` (element by element), then by the time's canonical
 * spelling (R13A-B1: two different invalid times are otherwise equal and the first would win). Order-independent:
 * candidates still equal contribute identical values.
 */
function pick<T>(a: T, b: T, time: (x: T) => string | undefined, key: (x: T) => readonly number[]): T {
  const dt = ms(time(a)) - ms(time(b));
  if (dt !== 0 && !Number.isNaN(dt)) return dt > 0 ? a : b;
  const ka = key(a); const kb = key(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const d = (ka[i] ?? 0) - (kb[i] ?? 0);
    if (d !== 0) return d > 0 ? a : b;
  }
  // A present time (even an unreadable one) outranks an absent one (R14A-N1); then the canonical spelling.
  const ta = time(a); const tb = time(b);
  if (ta === undefined || tb === undefined) return tb === undefined ? a : b;
  return canon(ta)! >= canon(tb)! ? a : b;
}
const answerKey = (r: ExpressProviderResultV1) => [ANSWER_RANK[r.outcome] ?? 0, DISPATCH_RANK[r.dispatch] ?? 0];
const observationKey = (r: ExpressProviderResultV1) => [OBSERVATION_RANK[r.observedState] ?? 0, OBSERVER_RANK[r.observedBy] ?? 0];

/**
 * Whether a register request MAY have been sent and nothing has settled it since (R8A-B1, R10A-B1): computed from the
 * reading's parts, never stored as a rewritten outcome. Settled by a record that settled a request at or after it
 * (its answer, or a `not-dispatched` record) or by a VALID reading strictly after it — a fenced step's own pre-request
 * reading never settles the request it precedes.
 */
/**
 * The refusal a reading carries (R15A-N1: ONE rule for the sentence and both predicates, and the same one `partsOf`
 * applies when combining — R16A-N2): a combined reading's is its `unresolvedRefusal` alone; a fresh reading's is its
 * own answer when that answer IS a 401/403, and nothing else (a fresh reading carries no history).
 */
export function refusalOf(r: Pick<ExpressProviderResultV1, 'outcome' | 'unresolvedRefusal'> & Partial<Pick<ExpressProviderResultV1, 'combined'>>):
  'refused-unauthorized' | 'refused-forbidden' | null {
  if (r.combined) return r.unresolvedRefusal ?? null;
  return REFUSALS.has(r.outcome) ? r.outcome as 'refused-unauthorized' | 'refused-forbidden' : null;
}

export function providerUncertain(r: Pick<ExpressProviderResultV1, 'observedState' | 'dispatch'>
  & Partial<Pick<ExpressProviderResultV1, 'observedAt' | 'asOf' | 'uncertainSince' | 'settledAt' | 'combined'>>): boolean {
  const at = r.asOf ?? r.observedAt;
  const since = r.combined ? r.uncertainSince : r.uncertainSince ?? (r.dispatch === 'sent-outcome-unknown' ? at : undefined);
  if (since === undefined) return false;
  const settledAt = r.combined ? r.settledAt : r.settledAt ?? (r.dispatch === 'sent' ? at : undefined);
  const validAt = r.observedState !== 'unreadable' ? r.observedAt : undefined;
  // An unreadable start (R12A-N1) is open until SOME valid settling evidence exists — never settled by default.
  if (ms(since) === NEG) return !(ms(settledAt) > NEG) && !(ms(validAt) > NEG);
  return !(ms(settledAt) >= ms(since)) && !(ms(validAt) > ms(since));
}

/**
 * Combine readings of one namespace (W3 precedence, AC5). Build review R9A/R10A: every part is decided by ITS OWN time,
 * with a fixed tie rule, and nothing shown is ever rewritten — so the result is the same whatever order or grouping the
 * readings are folded in, and combining a reading with itself changes nothing. For one subscription, over all readings:
 *  · shown outcome and dispatch: the newest answer's, as it was given;
 *  · observation: the newest VALID one (an unreadable answer never replaces a valid observation);
 *  · refusal: the newest 401/403 — fresh or carried — unless an answer showing progress (registered or registering)
 *    came STRICTLY after it; a newer transient answer never erases it;
 *  · deadline: the latest `retryNotBefore` ever recorded (never shortened; once registered it is simply not shown);
 *  · "may have been sent": kept as its own start time (`uncertainSince`, the newest ever) and judged by
 *    `providerUncertain` against the settling times kept beside it.
 * Combining is defined for ONE subscription and ONE namespace spelling (callers key by the lower-cased subscription
 * and the manifest's exact namespace — R16A-N1); a reading for a different subscription replaces the older whole.
 */
export function mergeProviderResult(prev: ExpressProviderResultV1 | undefined, next: ExpressProviderResultV1): ExpressProviderResultV1 {
  if (!prev) return combine([next]);
  if (prev.subscriptionId.toLowerCase() !== next.subscriptionId.toLowerCase()) {
    return combine([pick(prev, next, atOf, answerKey)]);
  }
  return combine([prev, next]);
}

function combine(readings: readonly ExpressProviderResultV1[]): ExpressProviderResultV1 {
  const newest = readings.reduce((a, b) => pick(a, b, atOf, answerKey));
  const parts = readings.map(partsOf);
  const progressAt = parts.map((p) => p.progressAt).reduce(latest, undefined);
  const refusals = parts.filter((p) => p.refusal);
  const lastRefusal = refusals.length
    ? refusals.reduce((a, b) => pick(a, b, (p) => p.refusedAt, (p) => [p.refusal === 'refused-forbidden' ? 1 : 0]))
    : undefined;
  const refusal = lastRefusal && !(ms(progressAt) > ms(lastRefusal.refusedAt)) ? lastRefusal : undefined;
  // The newest VALID observation; with none, the newest unreadable one. Chosen by its own time and fields only.
  const validReadings = readings.filter((r) => r.observedState !== 'unreadable');
  const observation = (validReadings.length ? validReadings : readings)
    .reduce((a, b) => pick(a, b, (r) => r.observedAt, observationKey));
  const settledAt = parts.map((p) => p.settledAt).reduce(latest, undefined);
  const uncertainSince = parts.map((p) => p.uncertainSince).reduce(latest, undefined);
  const deadline = readings.map((r) => r.retryNotBefore).reduce(latest, undefined);
  // Built from explicit fields only (R11A-B1): nothing a reading happens to carry besides these leaks into the result.
  // The uncertainty start is KEPT once seen (never dropped): `providerUncertain` judges it against the settling times.
  return {
    combined: true,
    namespace: newest.namespace,
    // Subscription ids are case-insensitive; one spelling for the result (R14A-B1), as the callers key them.
    subscriptionId: newest.subscriptionId.toLowerCase(),
    observedState: observation.observedState,
    observedAt: canon(observation.observedAt)!,
    observedBy: observation.observedBy,
    outcome: newest.outcome,
    dispatch: newest.dispatch,
    unresolvedRefusal: refusal?.refusal ?? null,
    ...(atOf(newest) !== undefined ? { asOf: canon(atOf(newest)) } : {}),
    // `!== undefined`, not truthiness (R13A-N1): a present but unreadable time (even '') is evidence and is kept.
    ...(deadline !== undefined ? { retryNotBefore: deadline } : {}),
    ...(progressAt !== undefined ? { progressAt } : {}),
    ...(refusal?.refusedAt !== undefined ? { refusedAt: canon(refusal.refusedAt) } : {}),
    ...(uncertainSince !== undefined ? { uncertainSince } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

/**
 * Confirmed only by a CURRENT `Registered` reading — the latest outcome says so — and no unresolved refusal.
 * `mergeProviderResult` keeps an earlier `Registered` as HISTORY behind a later unreadable reading; history is never
 * confirmation (build review R6A1-B2: a retained `Registered` behind a fresh 401 read as "nothing to do" while the
 * same record's sentence said "sign in again").
 */
export function providerConfirmed(r: ExpressProviderResultV1 | undefined): boolean {
  return !!r && !refusalOf(r) && r.outcome === 'registered';
}

/**
 * Whether someone must ACT (re-authorize, ask an administrator). In this order:
 *  · nothing recorded → yes (the setup never reached the step);
 *  · an unresolved 401/403 refusal → yes, whatever any observation, current or retained, says;
 *  · a current `Registered` → no;
 *  · `Registering`, now or at the last valid reading → no: Azure finishes it and a later status read sees it;
 *  · a retained `Registered` behind an unreadable reading → no: it is NOT confirmed (its sentence says "status
 *    unavailable (last seen registered)"), but nothing shows that anyone must act either;
 *  · anything else (not registered, being unregistered, deferred, throttled, a lost answer) → yes.
 */
export function providerNeedsAction(r: ExpressProviderResultV1 | undefined): boolean {
  if (!r) return true;
  if (refusalOf(r)) return true;
  if (providerConfirmed(r)) return false;
  if (providerUncertain(r)) return true; // a request may have been sent and nothing has settled it: someone should look
  return !(r.outcome === 'registering' || r.observedState === 'Registering' || r.observedState === 'Registered');
}
