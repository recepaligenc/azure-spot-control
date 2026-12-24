/**
 * Pure desired-state computation — the heart of the reconcile loop.
 *
 * Because the schedule is a *level* function of the current time (a daily
 * open→close window), the effective desired state is fully determined by "now".
 * That means catch-up is automatic: a worker that was offline simply computes
 * the correct desired state for the current moment when it comes back. No
 * edge-triggered "backstop fired today" bookkeeping is needed.
 */
import {
  DesiredState,
  ManualOverride,
  PowerState,
  Schedule,
  TAG,
  parseOverride,
  parseSchedule,
} from '../azure/vm-tags';

export interface Now {
  weekdayIso: number; // 1=Mon .. 7=Sun (schedule timezone)
  minutes: number; // minutes from midnight (schedule timezone)
  epochMs: number; // absolute time, for timestamp-based override expiry
  dateIso: string; // YYYY-MM-DD in the schedule timezone — for holiday matching
  holidays: ReadonlySet<string>; // org holiday dates (YYYY-MM-DD) — the schedule stays CLOSED on these
}

export type Action = 'start' | 'deallocate' | 'none';

const TRANSITIONING: ReadonlySet<PowerState> = new Set<PowerState>([
  'starting',
  'stopping',
  'deallocating',
  'unknown',
]);

/** Schedule's opinion for `now`, or null when the schedule is disabled/invalid. A configured HOLIDAY date
 *  keeps the schedule CLOSED (stopped) even on an otherwise-open weekday. */
export function scheduledDesired(schedule: Schedule, now: Now): DesiredState | null {
  if (!schedule.enabled) return null;
  if (now.holidays.has(now.dateIso)) return 'stopped'; // holiday → closed regardless of the weekday window
  const inWindow =
    schedule.days.includes(now.weekdayIso) &&
    now.minutes >= schedule.openMin &&
    now.minutes < schedule.closeMin;
  return inWindow ? 'running' : 'stopped';
}

export interface EffectiveDesired {
  desired: DesiredState;
  /** True while a manual override is in force. */
  overrideActive: boolean;
  source: 'override' | 'schedule' | 'default';
}

/**
 * THE override-expiry rule — the one every reader of `manualOverride` / `manualOverrideUntil` applies (the worker via
 * `effectiveDesired`, the activator's wake, the dry-run plan, drift). A tag that says 'run'/'stop' is IN FORCE unless
 * `manualOverrideUntil` is a non-empty value that parses to an instant at or before `nowMs`, in which case the override
 * has EXPIRED and nothing is in force ('none'). An empty/absent `until` is sticky. An `until` that does NOT parse is
 * treated as expired ('none') — exactly what `effectiveDesired` has always done (kept by its existing test), so this
 * helper is a pure extraction with no change of meaning.
 */
export function effectiveOverride(tags: Record<string, string> | undefined, nowMs: number): ManualOverride {
  const t = tags ?? {};
  const override: ManualOverride = parseOverride(t);
  if (override === 'none') return 'none';
  const until = t[TAG.manualOverrideUntil];
  if (!until) return override; // empty/absent = sticky
  const parsed = Date.parse(until);
  // A future instant = active; a deadline at or before now, or one that does not parse (NaN), = expired.
  return Number.isFinite(parsed) && nowMs < parsed ? override : 'none';
}

/**
 * Single source of intent, in priority order:
 *   1. active manual override  → run/stop
 *   2. enabled schedule window → run/stop
 *   3. default                 → stopped (safe scale-to-zero)
 *
 * There is intentionally NO separate "explicit desired" tag in the input model:
 * the manual override IS the manual intent. The reconcile worker only READS this;
 * it never writes intent back (that would clobber concurrent user actions).
 *
 * Override expiry (the ONE rule is `effectiveOverride` below; every reader of the override tags uses it):
 *  - ISO timestamp → active while now < timestamp. Since 2026-10-27 (OVERRIDE=NONE) the PROVISIONER (birth) and the
 *                    activator WAKE write a bounded `until` (the next schedule close) on a box with an enabled
 *                    schedule (`boundedOverrideUntil`); a MANUAL start/stop (mt-vmops) and wake-expiry still write ''
 *                    (sticky) — a manual start is sticky by design.
 *  - absent/empty  → sticky until the user clears it
 *  - unparseable   → inactive (treated as expired)
 */
export function effectiveDesired(tags: Record<string, string>, now: Now): EffectiveDesired {
  const sd = scheduledDesired(parseSchedule(tags), now); // 'running' | 'stopped' | null

  const override = effectiveOverride(tags, now.epochMs);
  if (override !== 'none') {
    const target: DesiredState = override === 'run' ? 'running' : 'stopped';
    return { desired: target, overrideActive: true, source: 'override' };
  }

  if (sd !== null) {
    return { desired: sd, overrideActive: false, source: 'schedule' };
  }
  return { desired: 'stopped', overrideActive: false, source: 'default' };
}

/** Decide the power action to converge `power` toward `desired`. */
export function decideAction(desired: DesiredState, power: PowerState): Action {
  if (TRANSITIONING.has(power)) return 'none';
  if (desired === 'running' && power !== 'running') return 'start';
  if (desired === 'stopped' && power !== 'deallocated') return 'deallocate';
  return 'none';
}
