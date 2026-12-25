/**
 * PURE schedule validation (Wave 3, design Decision B — §3.6 pure domain, no I/O). The schedule PUT writes a window
 * expressed in the worker's `SCHEDULE_TZ` (default `Europe/London`), so validation is luxon tz/DST-aware: the tz must
 * be a real IANA zone, and the window must be a coherent same-day open<close on the active ISO weekdays. This sits
 * BEFORE the live tag write — an invalid schedule is rejected with ZERO provider call (asserted by test).
 *
 * Why tz-aware (not just a string regex): the window's meaning is tz-bound, and a DST transition makes "08:00–17:00
 * London" map to different UTC instants across the year. The worker resolves the window in `SCHEDULE_TZ` with luxon
 * (reconcile-shared/schedule-time.ts); validating against the SAME zone here keeps the contract honest — we never accept a
 * window the worker can't resolve. (The instant-mapping itself is the worker's job; here we prove the inputs are
 * coherent and the zone is real so the worker's resolution can't fail on bad data.)
 */
import { IANAZone } from 'luxon';

/**
 * The NORMALISED schedule the service hands to the seam — the cloud-neutral schedule intent.
 *
 * RENAMED from `ScheduleInput` (2026-08-31), because `@idlezero/contracts` exports a `ScheduleInput` of its own and it
 * is a DIFFERENT shape: the contract's is the REQUEST — `openUk?: string`, plus a `tz` this one does not carry.
 * This is what a request becomes once normalised: the times are present-or-explicitly-null and the days are a real
 * array. One name for two meanings is worse than either name being long, and one file legitimately uses both.
 *
 * NOT "Validated", which the first rename called it. A reviewer pointed out that claims more than it holds: this
 * is the value that goes INTO `validateScheduleInput`, so the SHAPE is settled and the VALUES are not yet checked.
 * A name that overstates is the same defect as a number that overstates.
 */
export interface NormalizedScheduleInput {
  enabled: boolean;
  openUk: string | null;
  closeUk: string | null;
  days: number[];
}

// 00:00–23:59 only (range-enforcing, unlike a loose \d{1,2}:\d{2}).
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** The typed reason a schedule is invalid (the service maps this to a 400; null = valid). */
export type ScheduleValidationError = string | null;

/**
 * Validate a schedule window against the worker's timezone (DST/tz-aware). Returns a precise error string (→ 400) or
 * null when valid. Rules:
 *  - `tz` MUST be a real IANA zone (so the worker can resolve the window in it across DST);
 *  - `days` MUST be ISO weekdays 1..7 (deduped, non-empty WHEN enabled);
 *  - `openUk`/`closeUk` MUST be `HH:MM` (00:00–23:59) WHEN enabled, with open < close (same-day window);
 *  - a DISABLED schedule needs no window (it is simply "off"; the times/days are ignored/cleared).
 */
export function validateScheduleInput(input: NormalizedScheduleInput, tz: string): ScheduleValidationError {
  if (!IANAZone.isValidZone(tz)) return `schedule timezone "${tz}" is not a valid IANA zone`;

  // a disabled schedule is always valid — it carries no active window (cleared on write).
  if (!input.enabled) return null;

  if (!Array.isArray(input.days) || input.days.length === 0) {
    return 'when enabled, at least one active day (ISO 1..7) is required';
  }
  for (const d of input.days) {
    if (!Number.isInteger(d) || d < 1 || d > 7) return `days must be ISO weekdays 1..7 (got ${d})`;
  }
  if (new Set(input.days).size !== input.days.length) return 'days must not contain duplicates';

  if (!input.openUk || !HHMM.test(input.openUk)) return 'openUk must be HH:MM (00:00–23:59) when enabled';
  if (!input.closeUk || !HHMM.test(input.closeUk)) return 'closeUk must be HH:MM (00:00–23:59) when enabled';
  if (toMinutes(input.openUk) >= toMinutes(input.closeUk)) {
    return 'openUk must be strictly before closeUk (same-day window; overnight windows are not supported)';
  }
  return null;
}
