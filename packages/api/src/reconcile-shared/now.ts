import { DateTime } from 'luxon';
import { Now } from './desired-state';

/** Org holiday dates (YYYY-MM-DD) from SCHEDULE_HOLIDAYS — the schedule stays CLOSED on these. Parsed once;
 *  only well-formed dates are kept (a typo can't accidentally close every day). Shared by the worker + the
 *  schedule preview so they agree. */
export function parseHolidays(raw = process.env.SCHEDULE_HOLIDAYS ?? ''): ReadonlySet<string> {
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      // shape AND semantic validity (codex): 2026-13-40 matches the regex but is not a real date — drop it
      // (luxon round-trips a real date back to the same ISO string), so a typo never reaches the config surface
      .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && DateTime.fromISO(s).toISODate() === s),
  );
}

/** Build a `Now` in the schedule timezone (e.g. Europe/London, DST-aware). */
export function nowInZone(tz: string, holidays: ReadonlySet<string> = parseHolidays()): Now {
  return nowAt(Date.now(), tz, holidays);
}

/** The same `Now` for ANY instant — so a projection asks the worker's own rule about a future hour (2026-09-22). */
export function nowAt(epochMs: number, tz: string, holidays: ReadonlySet<string> = parseHolidays()): Now {
  const dt = DateTime.fromMillis(epochMs).setZone(tz);
  return {
    weekdayIso: dt.weekday, // 1=Mon..7=Sun
    minutes: dt.hour * 60 + dt.minute,
    epochMs: dt.toMillis(),
    dateIso: dt.toISODate() ?? '', // YYYY-MM-DD in tz
    holidays,
  };
}
