import { DateTime } from 'luxon';
import { parseSchedule } from '../azure/vm-tags';

export interface OpenSchedule {
  openMin: number; // minutes from midnight
  days: number[]; // ISO weekdays 1..7
}

/**
 * The next schedule TRANSITION (open or close) strictly after `from`, whichever comes first — for the UI's
 * "next: opens Mon 08:00 (in 14h)" preview. Pure + tz-resolved by the caller's `from`. Returns null when the
 * schedule has no active days. If open and close coincide (degenerate), prefers 'open'.
 */
export function nextScheduleTransition(
  schedule: OpenSchedule & { closeMin: number },
  from: DateTime,
  holidays: ReadonlySet<string> = new Set(),
): { kind: 'open' | 'close'; at: DateTime } | null {
  if (schedule.days.length === 0) return null;
  // scan up to 31 days so a run of holidays + the weekly gap can't hide the next transition
  const nextAt = (min: number): DateTime | null => {
    for (let i = 0; i <= 31; i++) {
      // WALL-CLOCK, as the worker reads a window (it compares local minutes). Adding `min` as a DURATION to midnight put
      // an 08:00 open at 09:00 on the spring-forward day and at 07:00 on the fall-back day (found 2026-09-22).
      const day = from.plus({ days: i }).startOf('day');
      let c = day.set({ hour: Math.floor(min / 60), minute: min % 60, second: 0, millisecond: 0 });
      // DST GAP (spring-forward): a wall time that does not exist that day (London 01:30 on 2026-03-29) is shifted by
      // luxon, to an hour/minute that is NOT the one asked for. The worker fires on `minutes >= closeMin` / `>= openMin`,
      // i.e. at the FIRST wall minute >= `min` that really exists — so scan upward until a minute round-trips (found
      // 2026-10-27, P-14: the shifted instant was an hour late for the forecast and the birth/wake override bound).
      if (c.hour * 60 + c.minute !== min) {
        for (let m = min + 1; m < 24 * 60; m++) {
          const probe = day.set({ hour: Math.floor(m / 60), minute: m % 60, second: 0, millisecond: 0 });
          if (probe.hour * 60 + probe.minute === m) { c = probe; break; }
        }
      }
      // a HOLIDAY day has no open/close transition (closed all day) → skip it
      if (schedule.days.includes(c.weekday) && !holidays.has(c.toISODate() ?? '') && c > from) return c;
    }
    return null;
  };
  const open = nextAt(schedule.openMin);
  const close = nextAt(schedule.closeMin);
  if (open && (!close || open <= close)) return { kind: 'open', at: open };
  if (close) return { kind: 'close', at: close };
  return null;
}

/**
 * The next scheduled CLOSE strictly after `from` — the instant the schedule next stops a box. `nextScheduleTransition`
 * returns whichever transition comes first, so when that is an OPEN the close that follows it is the answer (a window
 * is open<close on one day, so the transition after an open is that day's close). null when the schedule has no
 * active day (or no close can be found); the caller decides the fallback.
 */
export function nextScheduleClose(
  schedule: OpenSchedule & { closeMin: number },
  from: DateTime,
  holidays: ReadonlySet<string> = new Set(),
): DateTime | null {
  const first = nextScheduleTransition(schedule, from, holidays);
  if (!first) return null;
  if (first.kind === 'close') return first.at;
  const second = nextScheduleTransition(schedule, first.at, holidays);
  return second?.kind === 'close' ? second.at : null;
}

/**
 * Owner decision FIRSTRUN=MIN-30-MIN (2026-10-27): a box created (or woken) with a schedule keeps its run override until the
 * FIRST scheduled close that is AT LEAST this many minutes after the creation/wake instant, so a box never sleeps the
 * minute it is born (created at 17:45 with an 18:00 close it runs until the NEXT close, not 15 minutes). An
 * outside-window create is unaffected in kind: it still runs until the next close.
 */
export const MIN_FIRST_RUN_MINUTES = 30;

/**
 * The `manualOverrideUntil` a box's override is BOUNDED to: the ISO instant of the first scheduled CLOSE that is at least
 * `minRunMinutes` after `nowMs` (owner FIRSTRUN=MIN-30-MIN, 2026-10-27 — see `MIN_FIRST_RUN_MINUTES`), or '' (sticky) when
 * the box has no ENABLED schedule or the window has no usable close (no active days). A close exactly `minRunMinutes`
 * away qualifies (>= 30 min, not > 30 min): `nextScheduleClose` is strictly-after, so it is asked from one millisecond
 * short of the floor. The schedule is read from the box's own tags with the worker's parser, so the bound is computed from
 * exactly the window the worker will see. One helper for every writer that bounds an override on a scheduled box (the
 * provisioner's birth override, the activator's wake override) — a MANUAL start/stop stays sticky by design and does not
 * call this. PURE: `nowMs` and `holidays` in.
 */
export function boundedOverrideUntil(
  scheduleTags: Record<string, string>, tz: string, nowMs: number, holidays: ReadonlySet<string>,
  minRunMinutes: number = MIN_FIRST_RUN_MINUTES,
): string {
  const schedule = parseSchedule(scheduleTags);
  if (!schedule.enabled) return '';
  const floorMs = minRunMinutes > 0 ? nowMs + minRunMinutes * 60_000 - 1 : nowMs;
  const close = nextScheduleClose(schedule, DateTime.fromMillis(floorMs, { zone: tz }), holidays);
  return close ? close.toUTC().toISO() ?? '' : '';
}
