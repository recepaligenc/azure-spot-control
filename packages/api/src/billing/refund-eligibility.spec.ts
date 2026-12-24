import { periodStartFrom, refundEligibility, REFUND_WINDOW_DAYS } from './refund-eligibility';

/**
 * §2 core 2 (commercial integrity): the invariant test for owner decision D17 — a refund is possible only for a
 * workspace that never used the service, and only inside the window from the current period's start.
 *
 * The whole table is enumerated, including the cells that must FAIL CLOSED, because this decides whether money
 * leaves and an unenumerated cell is exactly how the last billing defect got in.
 */
const NOW = new Date('2026-09-24T12:00:00Z');
const daysBefore = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

describe('refundEligibility — never used AND inside the window', () => {
  it('a workspace that never used it, one day in → refundable', () => {
    expect(refundEligibility({ everUsed: false, periodStartedAt: daysBefore(1), now: NOW }).ok).toBe(true);
  });

  it('USED is refused whatever the date — and the refusal names what happens instead', () => {
    for (const started of [daysBefore(0), daysBefore(1), daysBefore(400)]) {
      const d = refundEligibility({ everUsed: true, periodStartedAt: started, now: NOW });
      expect(d.ok).toBe(false);
      expect(d.ok === false && d.reason).toMatch(/end of the period/);
      expect(d.ok === false && d.reason).toMatch(/Cancel at period end/);
    }
  });

  it('the window boundary: exactly 14 days in is still refundable, a hair past it is not', () => {
    expect(refundEligibility({ everUsed: false, periodStartedAt: daysBefore(REFUND_WINDOW_DAYS), now: NOW }).ok).toBe(true);
    expect(refundEligibility({ everUsed: false, periodStartedAt: new Date(daysBefore(REFUND_WINDOW_DAYS).getTime() - 1000), now: NOW }).ok).toBe(false);
  });

  it('the eleven-month case the window exists for: never used, but long past the window → refused', () => {
    const d = refundEligibility({ everUsed: false, periodStartedAt: daysBefore(330), now: NOW });
    expect(d.ok).toBe(false);
    expect(d.ok === false && d.reason).toMatch(/330/); // the refusal says how long, not just "too late"
  });

  it('FAILS CLOSED on an unknowable period rather than guessing at a refund', () => {
    for (const bad of [null, undefined, new Date('nonsense'), 0, 'yesterday'] as unknown as Array<Date | null>) {
      const d = refundEligibility({ everUsed: false, periodStartedAt: bad, now: NOW });
      expect(d.ok).toBe(false);
      expect(d.ok === false && d.reason).toMatch(/could not be established/);
    }
    expect(refundEligibility({ everUsed: false, periodStartedAt: daysBefore(1), now: new Date('nonsense') }).ok).toBe(false);
  });

  it('a period that has not begun yet (clock skew) is INSIDE the window, never outside it', () => {
    expect(refundEligibility({ everUsed: false, periodStartedAt: new Date(NOW.getTime() + 86_400_000), now: NOW }).ok).toBe(true);
  });
});

describe('periodStartFrom — the period start we derive instead of asking Stripe again', () => {
  it('monthly and yearly step back by their own length', () => {
    expect(periodStartFrom(new Date('2026-08-19T00:00:00Z'), 'month')).toEqual(new Date('2026-07-19T00:00:00Z'));
    expect(periodStartFrom(new Date('2026-08-19T00:00:00Z'), 'year')).toEqual(new Date('2025-08-19T00:00:00Z'));
  });

  it('month arithmetic does not overflow a short month (31 Mar − 1 month = 28 Feb, not 3 Mar)', () => {
    expect(periodStartFrom(new Date('2026-03-31T00:00:00Z'), 'month')).toEqual(new Date('2026-02-28T00:00:00Z'));
  });

  it('a leap day steps back to 28 Feb rather than an invalid date', () => {
    expect(periodStartFrom(new Date('2025-02-28T00:00:00Z'), 'year')).toEqual(new Date('2024-02-28T00:00:00Z'));
  });

  it('an unknown interval or an unusable end is null — not a guessed month', () => {
    for (const bad of [null, undefined, 'week', 'MONTH', ''] as unknown as Array<'month' | 'year'>) {
      expect(periodStartFrom(new Date('2026-08-19T00:00:00Z'), bad)).toBeNull();
    }
    for (const bad of [null, undefined, new Date('nonsense'), 1755561600000] as unknown as Array<Date>) {
      expect(periodStartFrom(bad, 'month')).toBeNull();
    }
  });
});

/**
 * FINDING 9 (cross-model review, 2026-09-25). The tests above pin the derivation and were right about it; what
 * neither they nor the comment beside the function caught is that the derivation is the FALLBACK and its error is
 * bigger than the comment claimed. These pin the preference and the real bound.
 */
describe('periodStartFrom — Stripe\'s own start wins, and the fallback\'s error is bounded and one-directional', () => {
  it('uses the RECORDED start when Stripe gave us one, deriving nothing', () => {
    const recorded = new Date('2026-01-31T00:00:00Z');
    // the end and interval would derive 28 Jan; the recorded value must win outright
    expect(periodStartFrom(new Date('2026-02-28T00:00:00Z'), 'month', recorded)).toEqual(recorded);
  });

  it('ignores an unusable recorded start and falls back rather than returning garbage', () => {
    for (const bad of [null, undefined, new Date('nonsense'), 0 as unknown as Date, '2026-01-31' as unknown as Date]) {
      expect(periodStartFrom(new Date('2026-08-19T00:00:00Z'), 'month', bad as Date | null))
        .toEqual(new Date('2026-07-19T00:00:00Z'));
    }
  });

  it('the month-end clamp the old comment called "one day": 31 Jan → 28 Feb derives 28 Jan, THREE days early', () => {
    // This is the case that refused an eligible refund: true start 31 Jan, cancellation 13 Feb = day 13, but the
    // derived start makes it day 16 and the 14-day window rejects it.
    const derived = periodStartFrom(new Date('2026-02-28T00:00:00Z'), 'month');
    expect(derived).toEqual(new Date('2026-01-28T00:00:00Z'));
    const trueStart = new Date('2026-01-31T00:00:00Z');
    const daysEarly = ((trueStart.getTime() - (derived as Date).getTime()) / 86_400_000);
    expect(daysEarly).toBe(3);
  });

  it('the clamp is ONE-DIRECTIONAL — the derived start is never LATER than the true one, so it never over-refunds', () => {
    // Every month end in a year, stepped back one month: the derived start may be early, never late. That is what
    // makes the fallback safe to keep — it can only ever refuse a refund, never pay one it should not.
    for (let m = 0; m < 12; m += 1) {
      const end = new Date(Date.UTC(2026, m + 1, 0)); // last day of month m
      const derived = periodStartFrom(end, 'month') as Date;
      const naive = new Date(Date.UTC(2026, m, end.getUTCDate()));
      expect(derived.getTime()).toBeLessThanOrEqual(naive.getTime());
    }
  });

  it('a recorded start rescues exactly the case the derivation gets wrong', () => {
    const recorded = new Date('2026-01-31T00:00:00Z');
    const now = new Date('2026-02-13T00:00:00Z'); // day 13 — inside the window
    expect(refundEligibility({ everUsed: false, periodStartedAt: periodStartFrom(new Date('2026-02-28T00:00:00Z'), 'month'), now }).ok)
      .toBe(false); // derived: judged day 16, refused — the defect
    expect(refundEligibility({ everUsed: false, periodStartedAt: periodStartFrom(new Date('2026-02-28T00:00:00Z'), 'month', recorded), now }).ok)
      .toBe(true); // recorded: day 13, granted
  });
});

describe('a knowingly stale record cannot produce a confident wrong window', () => {
  it('a monthly end read as a YEARLY period is the 340-day miscalculation — which is why the end is withheld', () => {
    // The state recordBillingInterval briefly creates: interval already 'year', end still the monthly one.
    const monthlyEnd = new Date('2026-10-20T00:00:00Z');
    const now = new Date('2026-09-25T00:00:00Z'); // 5 days into a period that really began 20 Sept
    const wrong = periodStartFrom(monthlyEnd, 'year');
    expect(refundEligibility({ everUsed: false, periodStartedAt: wrong, now }).ok).toBe(false); // ~340 days "elapsed"
    // Withholding the end instead: no derivation, and the documented fail-closed answer rather than a wrong number.
    const withheld = periodStartFrom(null, 'year');
    expect(withheld).toBeNull();
    const out = refundEligibility({ everUsed: false, periodStartedAt: withheld, now });
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.reason).toMatch(/could not be established/);
  });
});
