import { describe, expect, it } from 'vitest';
import { currentMtdRange, describeMtdRange } from './mtdRange';

/**
 * The server accepts ONLY the current month-to-date window for a cost export and refuses anything else, because
 * the figures behind it are month-to-date and any other label would be a silent cost lie (DOMAIN §3). These
 * assertions mirror `isCurrentMtdRange` in observability.service.ts, so the client cannot drift out of step
 * without a red test.
 */
describe('currentMtdRange', () => {
  const mtdOk = (from: Date, to: Date, now: Date) => {
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0);
    const nextMonthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0);
    return from.getTime() === monthStart && to.getTime() >= todayStart && to.getTime() < nextMonthStart;
  };

  it('produces a range the server accepts, mid-month', () => {
    const now = new Date('2026-09-19T22:30:00Z');
    const r = currentMtdRange(now);
    expect(mtdOk(new Date(r.from), new Date(r.to), now)).toBe(true);
  });

  it('holds on the FIRST instant of a month, where from and to nearly coincide', () => {
    const now = new Date('2026-10-01T00:00:00Z');
    const r = currentMtdRange(now);
    expect(r.from).toBe('2026-10-01T00:00:00.000Z');
    expect(mtdOk(new Date(r.from), new Date(r.to), now)).toBe(true);
  });

  it('holds on the LAST instant of a month — `to` must stay strictly inside it', () => {
    const now = new Date('2026-12-31T23:59:59Z');
    const r = currentMtdRange(now);
    expect(mtdOk(new Date(r.from), new Date(r.to), now)).toBe(true);
    expect(new Date(r.to).getTime()).toBeLessThan(Date.UTC(2027, 0, 1));
  });

  it('is UTC, not local — the server compares against UTC month boundaries', () => {
    // A local-midnight `from` would be refused for everyone east or west of UTC: the failure that only appears
    // in another timezone. Asserting the exact instant is what stops a "helpful" local-time change later.
    expect(currentMtdRange(new Date('2026-09-19T22:30:00Z')).from).toBe('2026-09-01T00:00:00.000Z');
  });

  it('never asks for a window that has not happened yet', () => {
    const now = new Date('2026-09-19T10:00:00Z');
    expect(new Date(currentMtdRange(now).to).getTime()).toBeLessThanOrEqual(now.getTime());
  });

  it('describes the window in words that match it', () => {
    expect(describeMtdRange(new Date('2026-09-19T22:30:00Z'))).toBe('1–19 September (UTC)');
  });
});
