/**
 * Pure schedule-validation tests (Wave 3, design Decision B) — the tz/DST-aware validator that gates the schedule
 * PUT before any live tag write. Happy + every unhappy + boundary case (§2). Pure, no I/O.
 */
import { validateScheduleInput } from './schedule-validate';

const TZ = 'Europe/London';

describe('validateScheduleInput — tz/DST-aware schedule validation (Wave 3)', () => {
  it('accepts a valid enabled window (open < close, ISO days)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] }, TZ)).toBeNull();
  });

  it('accepts a DISABLED schedule with no window (the window is ignored/cleared)', () => {
    expect(validateScheduleInput({ enabled: false, openUk: null, closeUk: null, days: [] }, TZ)).toBeNull();
    // a disabled schedule is valid even if stale times/days are present — it is simply "off".
    expect(validateScheduleInput({ enabled: false, openUk: '99:99' as unknown as string, closeUk: null, days: [99] }, TZ)).toBeNull();
  });

  it('rejects an invalid IANA timezone (the worker could not resolve the window across DST)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [1] }, 'Not/AZone')).toMatch(/not a valid IANA zone/);
  });

  it('accepts a real DST-bearing zone other than London (tz-aware, not hardcoded)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '09:00', closeUk: '17:00', days: [1] }, 'America/New_York')).toBeNull();
  });

  it('rejects an enabled schedule with no active days', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [] }, TZ)).toMatch(/at least one active day/);
  });

  it('rejects a day outside ISO 1..7 (0 and 8 are off-by-one extremes)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [0] }, TZ)).toMatch(/ISO weekdays 1..7/);
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [8] }, TZ)).toMatch(/ISO weekdays 1..7/);
  });

  it('accepts the ISO boundaries 1 (Mon) and 7 (Sun)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 7] }, TZ)).toBeNull();
  });

  it('rejects duplicate days', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 1] }, TZ)).toMatch(/duplicates/);
  });

  it('rejects a malformed open/close time (not HH:MM 00:00–23:59)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '8:00', closeUk: '18:00', days: [1] }, TZ)).toMatch(/openUk must be HH:MM/);
    expect(validateScheduleInput({ enabled: true, openUk: '24:00', closeUk: '25:00', days: [1] }, TZ)).toMatch(/openUk must be HH:MM/);
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '18:60', days: [1] }, TZ)).toMatch(/closeUk must be HH:MM/);
  });

  it('rejects open >= close (no overnight / zero-length windows — domain rule)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '18:00', closeUk: '08:00', days: [1] }, TZ)).toMatch(/strictly before/);
    expect(validateScheduleInput({ enabled: true, openUk: '08:00', closeUk: '08:00', days: [1] }, TZ)).toMatch(/strictly before/);
  });

  it('accepts the tightest valid window (00:00–23:59 boundary)', () => {
    expect(validateScheduleInput({ enabled: true, openUk: '00:00', closeUk: '23:59', days: [3] }, TZ)).toBeNull();
  });
});
