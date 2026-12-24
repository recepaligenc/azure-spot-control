import { runningHours, runningMs, monthWindow } from './running-hours';

const H = 3_600_000;
const monthStart = Date.UTC(2026, 5, 1); // 2026-06-01
const day = (n: number, h = 0) => Date.UTC(2026, 5, n, h);

describe('runningMs', () => {
  it('integrates a single start→stop interval within the month', () => {
    const events = [
      { action: 'start', createdAt: new Date(day(2, 8)) },
      { action: 'stop', createdAt: new Date(day(2, 18)) },
    ];
    expect(runningMs(events, false, monthStart, day(3))).toBe(10 * H);
  });

  it('uses the live power state for the open final segment', () => {
    const events = [{ action: 'start', createdAt: new Date(day(2, 8)) }];
    // still running at day 2, 12:00 → 4h
    expect(runningMs(events, true, monthStart, day(2, 12))).toBe(4 * H);
  });

  it('a start before the month counts from month start', () => {
    const events = [{ action: 'start', createdAt: new Date(Date.UTC(2026, 4, 20)) }];
    // running since before June → counts from June 1 to June 1 12:00 = 12h
    expect(runningMs(events, true, monthStart, day(1, 12))).toBe(12 * H);
  });

  it('a stop before the month means stopped at month start', () => {
    const events = [
      { action: 'start', createdAt: new Date(Date.UTC(2026, 4, 20)) },
      { action: 'stop', createdAt: new Date(Date.UTC(2026, 4, 25)) },
    ];
    expect(runningMs(events, false, monthStart, day(3))).toBe(0);
  });

  it('sums multiple intervals', () => {
    const events = [
      { action: 'start', createdAt: new Date(day(1, 8)) },
      { action: 'stop', createdAt: new Date(day(1, 20)) }, // 12h
      { action: 'start', createdAt: new Date(day(2, 8)) },
      { action: 'stop', createdAt: new Date(day(2, 18)) }, // 10h
    ];
    expect(runningHours(events, false, monthStart, day(3))).toBe(22);
  });

  it('ignores non-power events and bad timestamps', () => {
    const events = [
      { action: 'schedule-change', createdAt: new Date(day(1, 8)) },
      { action: 'start', createdAt: 'not-a-date' },
      { action: 'start', createdAt: new Date(day(2, 8)) },
      { action: 'stop', createdAt: new Date(day(2, 10)) },
    ];
    expect(runningHours(events, false, monthStart, day(3))).toBe(2);
  });

  it('no events + currently running → counts whole month so far', () => {
    expect(runningMs([], true, monthStart, day(1, 5))).toBe(5 * H);
  });

  it('no events + stopped → zero', () => {
    expect(runningMs([], false, monthStart, day(3))).toBe(0);
  });

  it('last event STOP + live running → does NOT count the open gap (no overcount)', () => {
    const events = [
      { action: 'start', createdAt: new Date(day(1, 8)) },
      { action: 'stop', createdAt: new Date(day(1, 10)) }, // 2h
    ];
    // Azure says running but no start was audited → stay conservative, count only the 2h.
    expect(runningMs(events, true, monthStart, day(2))).toBe(2 * H);
  });

  it('last event START + live stopped → does NOT count the open segment (conservative)', () => {
    const events = [{ action: 'start', createdAt: new Date(day(1, 8)) }];
    expect(runningMs(events, false, monthStart, day(1, 12))).toBe(0);
  });

  it('ignores power-failed events (a failed start is not running time)', () => {
    const events = [
      { action: 'start', createdAt: new Date(day(1, 8)) },
      { action: 'power-failed', createdAt: new Date(day(1, 9)) },
      { action: 'stop', createdAt: new Date(day(1, 10)) },
    ];
    expect(runningHours(events, false, monthStart, day(2))).toBe(2);
  });

  it('handles out-of-order input events', () => {
    const events = [
      { action: 'stop', createdAt: new Date(day(1, 18)) },
      { action: 'start', createdAt: new Date(day(1, 8)) },
    ];
    expect(runningHours(events, false, monthStart, day(2))).toBe(10);
  });
});

describe('monthWindow', () => {
  it('returns the UTC month start', () => {
    const { monthStartMs, nowMs } = monthWindow(Date.UTC(2026, 5, 16, 13, 30));
    expect(new Date(monthStartMs).toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(nowMs).toBe(Date.UTC(2026, 5, 16, 13, 30));
  });
});
