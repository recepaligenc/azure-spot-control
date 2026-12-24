/**
 * The event drain worker's HEALTH, as a verdict an operator can act on (2026-09-19).
 *
 * The drain is the backstop that finishes every lifecycle event the inline path did not — evictions, recoveries,
 * stops. It kept per-pass counters (`MtEventDrainService.getStatus`) and nothing outside the process could read them,
 * so a drain that had stopped looked exactly like one with nothing to do. This turns its state into one of four
 * DISTINCT answers, because they need different actions and collapsing any two of them hides one:
 *
 *   - `not-started` — this process never armed the loop ON PURPOSE (a test run, which drives passes by hand).
 *   - `idle-no-database` — it could not arm: Mongo was not connected at boot. Nothing drains until a restart.
 *   - `stalled` — armed, but no pass has COMPLETED within three intervals. The backstop is not running.
 *   - `running` — armed, and a pass completed recently.
 *
 * Silence is never a fault here: an armed worker with an empty queue is `running` (its passes complete, draining
 * nothing), which is the healthy state — the counters, not the verdict, say whether there was work.
 *
 * PURE (§3.6): a function of the recorded state and a clock, so each verdict is a test rather than a stopwatch.
 */
export type DrainVerdict = 'not-started' | 'idle-no-database' | 'stalled' | 'running';

export interface DrainLoopState {
  armedAt: string | null;
  notArmedReason: 'test-mode' | 'no-database' | null;
  intervalMs: number;
  lastRunAt: string | null;
  lastRunOk: boolean;
}

/** How many missed intervals make a stall: one late pass is jitter; three is a worker that is not progressing. */
export const DRAIN_STALL_INTERVALS = 3;

export function drainVerdict(s: DrainLoopState, nowMs: number): DrainVerdict {
  if (s.armedAt === null) return s.notArmedReason === 'no-database' ? 'idle-no-database' : 'not-started';
  // Measured from the last COMPLETED pass — or, before the first one, from when the loop was armed, so a worker
  // that hangs on its very first pass is not reported healthy forever for lack of a timestamp.
  const since = Date.parse(s.lastRunAt ?? s.armedAt);
  return nowMs - since > DRAIN_STALL_INTERVALS * s.intervalMs ? 'stalled' : 'running';
}
