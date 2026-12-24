import { drainVerdict, DRAIN_STALL_INTERVALS, type DrainLoopState } from './drain-health';

const NOW = Date.parse('2026-09-19T12:00:00Z');
const MIN = 60_000;
const state = (over: Partial<DrainLoopState> = {}): DrainLoopState => ({
  armedAt: new Date(NOW - 30 * MIN).toISOString(), notArmedReason: null, intervalMs: MIN, lastRunAt: new Date(NOW - 30_000).toISOString(), lastRunOk: true, ...over,
});

describe('drainVerdict — four distinct answers, none folded into another', () => {
  it('a loop that was never armed says WHY: on purpose (tests) or because the database was down at boot', () => {
    expect(drainVerdict(state({ armedAt: null, notArmedReason: 'test-mode', lastRunAt: null }), NOW)).toBe('not-started');
    expect(drainVerdict(state({ armedAt: null, notArmedReason: 'no-database', lastRunAt: null }), NOW)).toBe('idle-no-database');
  });

  it('armed with a recent completed pass is running — even with nothing drained (silence is not a fault)', () => {
    expect(drainVerdict(state(), NOW)).toBe('running');
  });

  it(`no completed pass for more than ${DRAIN_STALL_INTERVALS} intervals is stalled; exactly at the edge is not`, () => {
    expect(drainVerdict(state({ lastRunAt: new Date(NOW - DRAIN_STALL_INTERVALS * MIN).toISOString() }), NOW)).toBe('running');
    expect(drainVerdict(state({ lastRunAt: new Date(NOW - DRAIN_STALL_INTERVALS * MIN - 1).toISOString() }), NOW)).toBe('stalled');
  });

  it('a worker hanging on its FIRST pass is judged from when it was armed — not reported healthy for lack of a stamp', () => {
    expect(drainVerdict(state({ lastRunAt: null, armedAt: new Date(NOW - 10 * MIN).toISOString() }), NOW)).toBe('stalled');
    expect(drainVerdict(state({ lastRunAt: null, armedAt: new Date(NOW - MIN).toISOString() }), NOW)).toBe('running');
  });
});
