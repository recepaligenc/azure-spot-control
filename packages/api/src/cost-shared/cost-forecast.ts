// Pure FinOps domain logic (§3.6 — no I/O, trivially unit-testable). The cost service feeds real
// spend/trend numbers into these; the mock layer mirrors the same rules so design ↔ real stay consistent.
import { DateTime } from 'luxon';
import { TAG, parseOverride, parseSchedule, type Schedule } from '../azure/vm-tags';

/**
 * Hours in [fromMs, toMs) during which the WORKER'S OWN INTENT for a box is "running" — the rule `effectiveDesired`
 * applies (reconcile-shared/desired-state.ts): an active manual override, else the schedule window in the box's zone
 * (holidays closed), else stopped. It is INTENT, not a promise: capacity, eviction, idle sleep and an admin who
 * switched power off can all keep a box down for hours it was meant to run.
 *
 * COUNTED, NOT SAMPLED (falsification F6, 2026-09-22). The first version asked `effectiveDesired` every 15 minutes —
 * about 3,000 zone conversions per box per month, ~30ms each box, synchronously in the worker's process — and was off
 * by up to a step at every window edge. This walks the box's LOCAL DAYS instead: one window per scheduled day, cut at
 * the override's expiry, intersected with the range. Exact to the minute, and the sampled rule is kept in the tests as
 * the oracle it must agree with. One known edge, stated: an opening time that falls inside a spring-forward gap (the
 * clock skips it) opens up to an hour late here, where the worker opens at the jump.
 */
export function intendedRunningHours(
  tags: Record<string, string>,
  tz: string,
  holidays: ReadonlySet<string>,
  fromMs: number,
  toMs: number,
): number {
  if (!(toMs > fromMs)) return 0;
  const override = parseOverride(tags);
  let scheduleFrom = fromMs;
  let ms = 0;
  if (override !== 'none') {
    const until = tags[TAG.manualOverrideUntil];
    const expiry = until ? Date.parse(until) : Number.POSITIVE_INFINITY; // absent/empty = sticky (effectiveDesired)
    if (Number.isFinite(expiry) || expiry === Number.POSITIVE_INFINITY) {
      const overrideTo = Math.min(toMs, expiry);
      if (overrideTo > fromMs && override === 'run') ms += overrideTo - fromMs;
      scheduleFrom = Math.max(fromMs, overrideTo); // after expiry the schedule decides again
    } // an unparseable expiry = an inactive override (effectiveDesired): the schedule decides throughout
  }
  if (scheduleFrom < toMs) ms += scheduledRunningMs(parseSchedule(tags), tz, holidays, scheduleFrom, toMs);
  return ms / 3_600_000;
}

function scheduledRunningMs(schedule: Schedule, tz: string, holidays: ReadonlySet<string>, fromMs: number, toMs: number): number {
  if (!schedule.enabled) return 0; // no schedule → the scale-to-zero default: stopped
  let day = DateTime.fromMillis(fromMs, { zone: tz }).startOf('day');
  if (!day.isValid) return 0;
  const at = (minutes: number) => day.set({ hour: Math.floor(minutes / 60), minute: minutes % 60, second: 0, millisecond: 0 }).toMillis();
  let ms = 0;
  for (let guard = 0; day.toMillis() < toMs && guard < 400; guard++) {
    if (schedule.days.includes(day.weekday) && !holidays.has(day.toISODate() ?? '')) {
      const open = at(schedule.openMin);
      const close = at(schedule.closeMin);
      ms += Math.max(0, Math.min(close, toMs) - Math.max(open, fromMs));
    }
    day = day.plus({ days: 1 });
  }
  return ms;
}

/**
 * Month-end projection (a PROJECTION, not a bill).
 *
 * WHAT WAS WRONG, and why it matters (domain adversarial pass DA1, 2026-09-22). The previous version discounted the
 * compute share of the observed daily rate by the schedule's weekly duty cycle. But month-to-date spend is already
 * rate × the hours the boxes ACTUALLY ran — the schedule is already in it — so the schedule was counted twice. Worked
 * example, September 2026, one box on 08:00–20:00 Mon–Fri at $1/h, measured on the 15th: it has run 120h; the rest
 * of the month holds 144 scheduled hours, so the month ends at $264. The old formula said $169 and labelled the
 * correct pace figure "without the schedule" — a saving that did not exist, and a budget set from it would overrun.
 *
 * NOW: the part of spend that is not compute (disk and public IP bill every hour; on a billed basis also whatever the
 * estimate never measured) continues at the observed pace, and compute is counted FORWARD — each box's rate × the
 * hours its intent keeps it running from `fromMs` to month end (`intendedRunningHours`). `computeAhead` arrives in the
 * BASIS currency — billed is only a basis when it is in the estimate's currency, so no conversion is needed. (A
 * "billed ÷ estimate" scale stood here and multiplied future running hours by money the estimate never measures —
 * snapshots, egress — $356 where ~$169 was true: falsification F1.) `naiveProjection` is the plain pace.
 */
export function scheduleAwareForecast(input: {
  spentSoFar: number;
  elapsedDays: number;
  daysInMonth: number;
  /**
   * Compute inside the basis window, in the basis currency. What is NOT compute — disk, public IP and, on a billed
   * basis, everything the estimate never measures (snapshots, egress) — is `spentSoFar − computeSoFar`, and it
   * continues at its own pace. (A compute SHARE taken from the estimate stood here: with storage unsynced it read 100%
   * compute, and a bill that was mostly snapshots projected none of them forward — found with falsification F1.)
   */
  computeSoFar: number;
  /** Compute for the rest of the month (intent-counted, or a box's own pace), in the BASIS currency; null = unknown. */
  computeAhead: number | null;
}): { projectedTotal: number; naiveProjection: number } {
  // Elapsed is FRACTIONAL days (2026-09-22): counting today as a whole day under-projected every figure taken before
  // midnight. The floor is one hour, not one day — below that there is too little spend to extrapolate from.
  const elapsed = Math.max(1 / 24, input.elapsedDays);
  const remaining = Math.max(0, input.daysInMonth - elapsed);
  const dailyRate = input.spentSoFar / elapsed;
  const naive = round2(input.spentSoFar + dailyRate * remaining);
  if (input.computeAhead === null || !Number.isFinite(input.computeAhead) || input.computeAhead < 0) {
    return { projectedTotal: naive, naiveProjection: naive }; // nothing to count forward with — the pace is all there is
  }
  const nonCompute = Math.max(0, input.spentSoFar - Math.max(0, Number.isFinite(input.computeSoFar) ? input.computeSoFar : 0));
  const rest = (nonCompute / elapsed) * remaining;
  return { projectedTotal: round2(input.spentSoFar + rest + input.computeAhead), naiveProjection: naive };
}

/**
 * Per-day INCREMENTAL spend from a series of CUMULATIVE month-to-date estimates (ascending by date). The stored
 * `liveEstimate` is the compute cost for the hours run SO FAR THIS MONTH, so it GROWS monotonically through a month
 * (10, 20, 30, …) — anomaly detection MUST run on the day-over-day INCREMENT, not the cumulative total, or a normal
 * accumulating month makes every late day look like a "spike" (the pre-codex trend bug). Within a month the increment
 * is the day-over-day difference; the first day of each month (a cumulative RESET) uses that day's own cumulative as
 * the increment. Clamped ≥0 (a billed/estimate correction can't make a day's spend negative). The very first point of
 * a mid-month window keeps its cumulative — it only ever seeds the baseline (never flagged), so this stays conservative
 * (it suppresses false positives, never manufactures one).
 */
export function dailyDeltas(series: { date: string; value: number }[]): number[] {
  return series.map((p, i) => {
    if (i === 0) return Math.max(0, p.value);
    const sameMonth = p.date.slice(0, 7) === series[i - 1].date.slice(0, 7);
    return sameMonth ? Math.max(0, p.value - series[i - 1].value) : Math.max(0, p.value); // month reset → new month's day-so-far
  });
}

/**
 * Flag days whose spend spikes vs the trailing baseline (a spot box churning on eviction can spike). A
 * FLAG to investigate, not a verdict — could be a legit ramp. A point is anomalous when its value
 * exceeds `factor` × the trailing `window`-day average (and that average is positive). Feed it per-day
 * INCREMENTS (see `dailyDeltas`), never the cumulative MTD series.
 */
export function detectAnomalies(
  values: number[],
  window = 3,
  factor = 1.5,
): boolean[] {
  return values.map((v, i) => {
    if (i < window) return false;
    const slice = values.slice(i - window, i);
    const avg = slice.reduce((s, x) => s + x, 0) / window;
    return avg > 0 && v > avg * factor;
  });
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
