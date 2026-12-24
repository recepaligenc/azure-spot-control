/**
 * Pure running-time reconstruction from the audit trail.
 *
 * The control plane records start/stop transitions; this integrates the time a
 * VM was running within [monthStart, now]. It's an ESTIMATE: it only sees
 * control-plane transitions, so the current Azure power state (`currentlyRunning`)
 * is used as the authority for the final open segment.
 */
export interface PowerEvent {
  action: string; // 'start' | 'stop' | others (ignored)
  createdAt: Date | string;
}

export function runningMs(
  events: PowerEvent[],
  currentlyRunning: boolean,
  monthStartMs: number,
  nowMs: number,
): number {
  const evs = events
    .filter((e) => e.action === 'start' || e.action === 'stop')
    .map((e) => ({ t: new Date(e.createdAt).getTime(), start: e.action === 'start' }))
    .filter((e) => Number.isFinite(e.t))
    .sort((a, b) => a.t - b.t);

  // State at month start = the last transition before it (else stopped).
  const before = evs.filter((e) => e.t < monthStartMs);
  let running = before.length > 0 ? before[before.length - 1].start : false;

  const inWindow = evs.filter((e) => e.t >= monthStartMs && e.t <= nowMs);
  const hadHistory = before.length > 0 || inWindow.length > 0;

  let cursor = monthStartMs;
  let total = 0;
  for (const e of inWindow) {
    if (running) total += e.t - cursor;
    cursor = e.t;
    running = e.start;
  }

  // Final open segment. Conservative on purpose: count it only when the audit
  // reconstruction AND the live Azure state agree it's running — so an
  // un-audited external start can't inflate the estimate. With no audit history
  // at all (e.g. a VM adopted while already running), fall back to live state.
  if (cursor < nowMs) {
    const tailRunning = hadHistory ? running && currentlyRunning : currentlyRunning;
    if (tailRunning) total += nowMs - cursor;
  }

  return Math.max(0, total);
}

export function runningHours(
  events: PowerEvent[],
  currentlyRunning: boolean,
  monthStartMs: number,
  nowMs: number,
): number {
  return runningMs(events, currentlyRunning, monthStartMs, nowMs) / 3_600_000;
}

/** First instant of the current UTC month, and "now", as epoch ms. */
export function monthWindow(nowMs: number = Date.now()): { monthStartMs: number; nowMs: number } {
  const d = new Date(nowMs);
  return { monthStartMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), nowMs };
}
