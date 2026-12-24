import { assessStall } from './reconcile-heartbeat';

describe('assessStall', () => {
  const INTERVAL = 60_000;

  it('is NOT stalled before the first pass with no boot anchor (boot grace)', () => {
    expect(assessStall(Date.now(), null, INTERVAL)).toBe(false);
  });

  it('catches a FIRST-PASS hang via the boot anchor (codex) — stalled if up past the window with no completion', () => {
    const now = 10_000_000;
    expect(assessStall(now, null, INTERVAL, now - 120_000)).toBe(false); // booted 2m ago, still in grace
    expect(assessStall(now, null, INTERVAL, now - 240_000)).toBe(true); // booted 4m ago, never completed → stalled
  });

  it('is NOT stalled while passes complete within ~3 intervals', () => {
    const now = 10_000_000;
    expect(assessStall(now, now - 60_000, INTERVAL)).toBe(false); // 1 interval ago
    expect(assessStall(now, now - 170_000, INTERVAL)).toBe(false); // <3 min
  });

  it('IS stalled once a pass has not completed in >3 intervals (hung/stopped loop)', () => {
    const now = 10_000_000;
    expect(assessStall(now, now - 200_000, INTERVAL)).toBe(true); // >180s
    expect(assessStall(now, now - 3_600_000, INTERVAL)).toBe(true); // an hour stale
  });

  it('floors the threshold at 3 min even for a very fast interval (no false stalls)', () => {
    const now = 10_000_000;
    expect(assessStall(now, now - 120_000, 1_000)).toBe(false); // 2 min < 3 min floor despite a 1s interval
    expect(assessStall(now, now - 200_000, 1_000)).toBe(true); // 200s > 3 min floor
  });
});
