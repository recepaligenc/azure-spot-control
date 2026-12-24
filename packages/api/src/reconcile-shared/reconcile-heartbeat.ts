// Pure heartbeat assessment for the reconcile loop (S6 / §3.7). "lastRunOk" alone is misleading: it only
// describes the LAST completed pass, not whether the loop is still ADVANCING. A loop that hung, died, or
// stopped firing keeps a stale "ok" forever. assessStall answers "should a pass have completed by now, but
// hasn't?" purely from timestamps so it is trivially testable. Separately, the caller surfaces lastSuccessAt
// (last error-free pass) so "alive but failing every tick" is distinguishable from "alive and converging".

const MIN_THRESHOLD_MS = 180_000; // never flag stalled in under 3 min, even for a fast interval

/**
 * True ⇒ the loop has NOT completed a pass in ~3 intervals → it is hung / stopped / not firing. Before the
 * FIRST completed pass it falls back to `bootedAtMs`, so a loop that hangs on its very first pass is still
 * caught once it's been up past the window (codex). With neither timestamp it's boot grace → not stalled.
 */
export function assessStall(
  nowMs: number,
  lastRunAtMs: number | null,
  intervalMs: number,
  bootedAtMs: number | null = null,
): boolean {
  const threshold = Math.max(intervalMs * 3, MIN_THRESHOLD_MS);
  const anchor = lastRunAtMs ?? bootedAtMs;
  if (anchor == null) return false; // nothing to measure from yet → boot grace
  return nowMs - anchor > threshold;
}
