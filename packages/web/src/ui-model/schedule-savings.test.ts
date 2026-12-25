import { describe, expect, it } from 'vitest';
import {
  scheduleActiveHoursPerWeek,
  scheduleDutyCycle,
  estimateScheduledMonthly,
  estimateScheduleSavings,
  type ScheduleInput,
} from '@idlezero/contracts';

// The create-form savings panel is DISPLAY-ONLY money math, so its honesty is load-bearing (docs/DOMAIN.md §3:
// a scheduled box still bills disk+IP 24/7 — the saving is only ever the compute portion, never "free").

const monFri8to20: ScheduleInput = { enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5] };

describe('scheduleActiveHoursPerWeek', () => {
  it('counts a same-day window × active days (Mon–Fri 08:00–20:00 = 12h × 5 = 60h)', () => {
    expect(scheduleActiveHoursPerWeek(monFri8to20)).toBe(60);
  });
  it('every day, full-ish window: 24 potential — 09:00–17:00 × 7 = 56h', () => {
    expect(scheduleActiveHoursPerWeek({ enabled: true, openUk: '09:00', closeUk: '17:00', days: [1, 2, 3, 4, 5, 6, 7] })).toBe(56);
  });
  it('is 0 when disabled, regardless of times', () => {
    expect(scheduleActiveHoursPerWeek({ enabled: false, openUk: '08:00', closeUk: '20:00', days: [1] })).toBe(0);
  });
  it('is 0 for empty days (a schedule that never opens)', () => {
    expect(scheduleActiveHoursPerWeek({ enabled: true, openUk: '08:00', closeUk: '20:00', days: [] })).toBe(0);
  });
  it('is 0 for a non-same-day (overnight) window — close must be after open', () => {
    expect(scheduleActiveHoursPerWeek({ enabled: true, openUk: '20:00', closeUk: '08:00', days: [1] })).toBe(0);
    expect(scheduleActiveHoursPerWeek({ enabled: true, openUk: '08:00', closeUk: '08:00', days: [1] })).toBe(0);
  });
  it('is 0 for malformed / out-of-range times', () => {
    expect(scheduleActiveHoursPerWeek({ enabled: true, openUk: '8:00', closeUk: '20:00', days: [1] })).toBe(0);
    expect(scheduleActiveHoursPerWeek({ enabled: true, openUk: '25:00', closeUk: '26:00', days: [1] })).toBe(0);
  });
  it('ignores out-of-range/duplicate days', () => {
    expect(scheduleActiveHoursPerWeek({ enabled: true, openUk: '00:00', closeUk: '01:00', days: [1, 1, 9, 0, 5] })).toBe(2); // only 1 & 5 count
  });
  it('handles null/undefined', () => {
    expect(scheduleActiveHoursPerWeek(null)).toBe(0);
    expect(scheduleActiveHoursPerWeek(undefined)).toBe(0);
  });
});

describe('scheduleDutyCycle', () => {
  it('Mon–Fri 08:00–20:00 = 60/168 ≈ 0.357', () => {
    expect(scheduleDutyCycle(monFri8to20)).toBeCloseTo(60 / 168, 5);
  });
  it('is 0 when the box never runs', () => {
    expect(scheduleDutyCycle({ enabled: false })).toBe(0);
  });
  it('clamps to 1 (cannot exceed a full week)', () => {
    // 00:00–23:59 × 7 days ≈ 167.9h — never over 1
    expect(scheduleDutyCycle({ enabled: true, openUk: '00:00', closeUk: '23:59', days: [1, 2, 3, 4, 5, 6, 7] })).toBeLessThanOrEqual(1);
  });
});

describe('estimateScheduledMonthly — idle floor ALWAYS included (never "free")', () => {
  it('idle floor + compute × duty: running 40, idle 12, duty 0.357 → 12 + 28×0.357 ≈ 22', () => {
    expect(estimateScheduledMonthly(40, 12, 60 / 168)).toBeCloseTo(12 + 28 * (60 / 168), 4);
  });
  it('at 0 duty the box still pays the full idle floor (disk+IP bill asleep)', () => {
    expect(estimateScheduledMonthly(40, 12, 0)).toBe(12);
  });
  it('at duty 1 it equals the 24/7 running cost', () => {
    expect(estimateScheduledMonthly(40, 12, 1)).toBe(40);
  });
  it('is null (not $0) when either figure is unknown', () => {
    expect(estimateScheduledMonthly(null, 12, 0.5)).toBeNull();
    expect(estimateScheduledMonthly(40, null, 0.5)).toBeNull();
  });
  it('never goes below idle even if running<idle (defensive: compute clamped ≥0)', () => {
    expect(estimateScheduledMonthly(10, 12, 0.5)).toBe(12);
  });
});

describe('estimateScheduleSavings — only the compute portion is saved', () => {
  it('running 40, idle 12, duty 0.357 → saves ≈ 40−22 = 18', () => {
    expect(estimateScheduleSavings(40, 12, 60 / 168)).toBeCloseTo(40 - (12 + 28 * (60 / 168)), 4);
  });
  it('saving can never exceed the compute portion (running − idle)', () => {
    expect(estimateScheduleSavings(40, 12, 0)).toBe(28); // at 0 duty you save all compute
    expect(estimateScheduleSavings(40, 12, 0)).toBeLessThanOrEqual(40 - 12);
  });
  it('is 0 at full duty (running 24/7 saves nothing)', () => {
    expect(estimateScheduleSavings(40, 12, 1)).toBe(0);
  });
  it('is null when a figure is unknown (never a fabricated saving)', () => {
    expect(estimateScheduleSavings(null, 12, 0.5)).toBeNull();
  });
});
