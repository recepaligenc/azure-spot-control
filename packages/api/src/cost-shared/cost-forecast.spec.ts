import { scheduleAwareForecast, detectAnomalies, dailyDeltas, intendedRunningHours } from './cost-forecast';
import { effectiveDesired } from '../reconcile-shared/desired-state';
import { nowAt } from '../reconcile-shared/now';

/**
 * THE ORACLE: the worker's own rule asked minute by minute. `intendedRunningHours` counts windows per local day for
 * speed (falsification F6); this is what it must agree with, by definition.
 */
function oracleHours(tags: Record<string, string>, tz: string, holidays: ReadonlySet<string>, fromMs: number, toMs: number): number {
  let running = 0;
  for (let t = fromMs; t < toMs; t += 60_000) {
    if (effectiveDesired(tags, nowAt(t, tz, holidays)).desired === 'running') running += Math.min(60_000, toMs - t);
  }
  return running / 3_600_000;
}

const H = 3_600_000;
const utc = (iso: string) => Date.parse(iso);
const WEEKDAYS_8_20 = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5' };
const none = new Set<string>();

describe('intendedRunningHours — the worker\'s own intent, counted forward', () => {
  it('Sep 15–30 2026 (UTC) on 08:00–20:00 Mon–Fri holds twelve weekdays: 144 hours', () => {
    expect(intendedRunningHours(WEEKDAYS_8_20, 'UTC', none, utc('2026-09-15T00:00:00Z'), utc('2026-10-01T00:00:00Z'))).toBe(144);
  });
  it('reads the window in the box\'s zone: Monday 00:00–12:00 UTC holds 4 open hours in UTC but none in New York (EDT)', () => {
    const from = utc('2026-09-21T00:00:00Z');
    const to = utc('2026-09-21T12:00:00Z');
    expect(intendedRunningHours(WEEKDAYS_8_20, 'UTC', none, from, to)).toBe(4); // 08:00–12:00
    expect(intendedRunningHours(WEEKDAYS_8_20, 'America/New_York', none, from, to)).toBe(0); // opens 12:00 UTC
  });
  it('a holiday is closed, exactly as the worker keeps it', () => {
    expect(intendedRunningHours(WEEKDAYS_8_20, 'UTC', new Set(['2026-09-15']), utc('2026-09-15T00:00:00Z'), utc('2026-09-16T00:00:00Z'))).toBe(0);
  });
  it('an active manual override wins over the schedule; an expired one does not', () => {
    const run = { ...WEEKDAYS_8_20, manualOverride: 'run', manualOverrideUntil: '2026-09-15T12:00:00.000Z' };
    // 00:00–12:00 forced running (12h) — then the schedule: 12:00–20:00 (8h)
    expect(intendedRunningHours(run, 'UTC', none, utc('2026-09-15T00:00:00Z'), utc('2026-09-16T00:00:00Z'))).toBe(20);
  });
  it('no schedule and no override → the scale-to-zero default: nothing', () => {
    expect(intendedRunningHours({}, 'UTC', none, utc('2026-09-15T00:00:00Z'), utc('2026-09-16T00:00:00Z'))).toBe(0);
  });
  it('an empty or reversed range is zero hours', () => {
    expect(intendedRunningHours(WEEKDAYS_8_20, 'UTC', none, 10 * H, 10 * H)).toBe(0);
    expect(intendedRunningHours(WEEKDAYS_8_20, 'UTC', none, 10 * H, 5 * H)).toBe(0);
  });
});

describe('intendedRunningHours agrees with the worker\'s rule asked minute by minute (F6)', () => {
  const cases: Array<[string, Record<string, string>, string, string, string]> = [
    ['weekday window, mid-window cut', WEEKDAYS_8_20, 'UTC', '2026-09-15T13:37:00Z', '2026-09-19T00:00:00Z'],
    ['New York zone', WEEKDAYS_8_20, 'America/New_York', '2026-09-14T00:00:00Z', '2026-09-21T00:00:00Z'],
    ['spring forward (London, 29 Mar 2026), every day 00:30–05:00', { scheduleEnabled: 'true', openUk: '00:30', closeUk: '05:00', days: '1,2,3,4,5,6,7' }, 'Europe/London', '2026-03-28T00:00:00Z', '2026-03-31T00:00:00Z'],
    ['fall back (London, 25 Oct 2026), every day 00:30–05:00', { scheduleEnabled: 'true', openUk: '00:30', closeUk: '05:00', days: '1,2,3,4,5,6,7' }, 'Europe/London', '2026-10-24T00:00:00Z', '2026-10-27T00:00:00Z'],
    ['run override expiring mid-window', { ...WEEKDAYS_8_20, manualOverride: 'run', manualOverrideUntil: '2026-09-16T10:30:00.000Z' }, 'UTC', '2026-09-15T00:00:00Z', '2026-09-18T00:00:00Z'],
    ['stop override expiring mid-window', { ...WEEKDAYS_8_20, manualOverride: 'stop', manualOverrideUntil: '2026-09-16T14:00:00.000Z' }, 'UTC', '2026-09-15T00:00:00Z', '2026-09-18T00:00:00Z'],
    ['sticky run override', { manualOverride: 'run' }, 'UTC', '2026-09-15T05:00:00Z', '2026-09-16T00:00:00Z'],
    ['unparseable override expiry = inactive', { ...WEEKDAYS_8_20, manualOverride: 'run', manualOverrideUntil: 'not-a-date' }, 'UTC', '2026-09-15T00:00:00Z', '2026-09-17T00:00:00Z'],
    ['override already expired', { ...WEEKDAYS_8_20, manualOverride: 'run', manualOverrideUntil: '2026-09-01T00:00:00.000Z' }, 'UTC', '2026-09-15T00:00:00Z', '2026-09-17T00:00:00Z'],
  ];
  it.each(cases)('%s', (_label, tags, tz, from, to) => {
    const holidays = new Set(['2026-09-17']);
    expect(intendedRunningHours(tags, tz, holidays, utc(from), utc(to))).toBeCloseTo(oracleHours(tags, tz, holidays, utc(from), utc(to)), 6);
  });

  /**
   * Speed is asserted as a RATIO measured back to back, not as milliseconds. An absolute budget failed a loaded full run
   * (695ms against 500 with parallel workers) while passing alone — wall-clock under load measures the machine. Both
   * sides of a ratio see the same load. The per-day count must beat asking the rule minute by minute by at least 10×
   * per box-month (measured ~80×); the version F6 replaced sampled every 15 minutes and would not clear it by much.
   */
  it('counting a month per local day is far cheaper than asking the rule minute by minute (a ratio, not a budget)', () => {
    const time = (fn: () => void) => { const t0 = performance.now(); fn(); return performance.now() - t0; };
    const perBoxMonth = time(() => {
      for (let i = 0; i < 20; i++) intendedRunningHours(WEEKDAYS_8_20, 'Europe/London', none, utc('2026-09-01T00:00:00Z'), utc('2026-10-01T00:00:00Z'));
    }) / 20;
    const oraclePerBoxMonth = time(() => oracleHours(WEEKDAYS_8_20, 'Europe/London', none, utc('2026-09-01T00:00:00Z'), utc('2026-09-08T00:00:00Z'))) * (30 / 7);
    expect(perBoxMonth * 10).toBeLessThan(oraclePerBoxMonth);
  });
});

/**
 * Domain adversarial pass DA1 (2026-09-22). Spend so far is rate × the hours boxes ACTUALLY ran, so the schedule is
 * already in it. The old formula discounted compute by the duty cycle AGAIN: $169 for a month that ends at $264.
 */
describe('scheduleAwareForecast — compute counted forward, the rest at the observed pace', () => {
  it('the worked example: one box, $1/h, ran 120h by the 15th, 144 scheduled hours left → $264 (the old formula: $169)', () => {
    const f = scheduleAwareForecast({ spentSoFar: 120, elapsedDays: 14, daysInMonth: 30, computeSoFar: 120, computeAhead: 144 });
    expect(f.projectedTotal).toBe(264);
    expect(f.naiveProjection).toBeCloseTo(257.14, 2); // the pace figure — close, and legitimately different
  });
  it('disk + public IP continue at the observed pace; compute adds what is scheduled', () => {
    // $100 so far over 10 days, $60 of it compute: $40 storage ($4/day for 20 more days = $80) + $50 of scheduled compute ahead
    expect(scheduleAwareForecast({ spentSoFar: 100, elapsedDays: 10, daysInMonth: 30, computeSoFar: 60, computeAhead: 50 }).projectedTotal).toBe(230);
  });
  it('unknown forward compute → the pace, never an invented saving', () => {
    const f = scheduleAwareForecast({ spentSoFar: 100, elapsedDays: 10, daysInMonth: 30, computeSoFar: 60, computeAhead: null });
    expect(f.projectedTotal).toBe(f.naiveProjection);
    expect(scheduleAwareForecast({ spentSoFar: 100, elapsedDays: 10, daysInMonth: 30, computeSoFar: 60, computeAhead: Number.NaN }).projectedTotal).toBe(300);
  });
  it('no remaining days → the projection is what was spent', () => {
    expect(scheduleAwareForecast({ spentSoFar: 50, elapsedDays: 30, daysInMonth: 30, computeSoFar: 25, computeAhead: 0 }).projectedTotal).toBe(50);
  });
  it('compute above what was spent (a billed month below the estimate) leaves no negative remainder', () => {
    expect(scheduleAwareForecast({ spentSoFar: 100, elapsedDays: 5, daysInMonth: 30, computeSoFar: 900, computeAhead: 10 }).projectedTotal).toBe(110);
    expect(scheduleAwareForecast({ spentSoFar: 100, elapsedDays: 5, daysInMonth: 30, computeSoFar: Number.NaN, computeAhead: 10 }).projectedTotal).toBe(610);
  });
  it('unmeasured spend on a bill continues at its own pace (F1): snapshots are not lost because storage was unsynced', () => {
    // $260 billed over 13 days, only $1 of it compute → $259 unmeasured at ~$19.92/day for 17 more days, + $100 compute ahead
    expect(scheduleAwareForecast({ spentSoFar: 260, elapsedDays: 13, daysInMonth: 30, computeSoFar: 1, computeAhead: 100 }).projectedTotal).toBeCloseTo(698.69, 2);
  });
});

describe('detectAnomalies', () => {
  it('flags a spike that exceeds 1.5× the trailing-3 average', () => {
    const flags = detectAnomalies([10, 10, 10, 30]); // 30 > 1.5×10
    expect(flags).toEqual([false, false, false, true]);
  });
  it('does NOT flag a gentle ramp', () => {
    const flags = detectAnomalies([10, 11, 12, 13, 14]);
    expect(flags.every((f) => !f)).toBe(true);
  });
  it('never flags the first `window` points (no baseline)', () => {
    const flags = detectAnomalies([100, 1, 1], 3);
    expect(flags).toEqual([false, false, false]);
  });
  it('ignores a zero baseline (no divide-by-zero false positive)', () => {
    const flags = detectAnomalies([0, 0, 0, 5]);
    expect(flags[3]).toBe(false);
  });
});

describe('dailyDeltas (cumulative MTD → per-day increment — the anomaly input)', () => {
  const d = (date: string, value: number) => ({ date, value });
  it('turns a monotonically-growing MTD series into a FLAT daily-increment series (no false spike)', () => {
    // a normal accumulating month: 10,20,30,40 cumulative = a steady 10/day — must NOT read as a day-4 spike
    const deltas = dailyDeltas([d('2026-07-01', 10), d('2026-07-02', 20), d('2026-07-03', 30), d('2026-07-04', 40)]);
    expect(deltas).toEqual([10, 10, 10, 10]);
    expect(detectAnomalies(deltas).every((f) => !f)).toBe(true); // the pre-codex bug: this used to flag day 4
  });
  it('surfaces a GENUINE daily spike (a day that cost far more than its neighbours)', () => {
    // 10,20,30,90 cumulative = 10,10,10,60/day — day 4 IS a real spike
    const deltas = dailyDeltas([d('2026-07-01', 10), d('2026-07-02', 20), d('2026-07-03', 30), d('2026-07-04', 90)]);
    expect(deltas).toEqual([10, 10, 10, 60]);
    expect(detectAnomalies(deltas)[3]).toBe(true);
  });
  it('handles a MONTH RESET without a negative/garbage delta (the new month starts fresh)', () => {
    // June ends at 300 cumulative; July day-1 resets to 12 → delta is 12 (the new month day-so-far), never -288
    const deltas = dailyDeltas([d('2026-06-29', 290), d('2026-06-30', 300), d('2026-07-01', 12), d('2026-07-02', 24)]);
    expect(deltas).toEqual([290, 10, 12, 12]);
    expect(deltas.every((x) => x >= 0)).toBe(true);
  });
});
