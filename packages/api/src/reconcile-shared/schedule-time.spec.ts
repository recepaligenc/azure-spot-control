import { DateTime } from 'luxon';
import { boundedOverrideUntil, MIN_FIRST_RUN_MINUTES, nextScheduleClose, nextScheduleTransition } from './schedule-time';

const TZ = 'Europe/London';
const window = { openMin: 8 * 60, closeMin: 20 * 60, days: [1, 2, 3, 4, 5] }; // 08:00–20:00 Mon–Fri

function at(iso: string): DateTime {
  return DateTime.fromISO(iso, { zone: TZ });
}

describe('nextScheduleTransition', () => {
  it('before the window opens → next is OPEN today', () => {
    const t = nextScheduleTransition(window, at('2026-06-15T06:00')); // Mon 06:00
    expect(t).toEqual({ kind: 'open', at: expect.anything() });
    expect(t?.at.toISO()).toBe(at('2026-06-15T08:00').toISO());
  });

  it('inside the window → next is CLOSE today', () => {
    const t = nextScheduleTransition(window, at('2026-06-15T12:00')); // Mon midday
    expect(t?.kind).toBe('close');
    expect(t?.at.toISO()).toBe(at('2026-06-15T20:00').toISO());
  });

  it('after close → next is OPEN the next active day', () => {
    const t = nextScheduleTransition(window, at('2026-06-15T21:00')); // Mon evening
    expect(t?.kind).toBe('open');
    expect(t?.at.toISO()).toBe(at('2026-06-16T08:00').toISO());
  });

  it('Friday night → skips the weekend to Monday OPEN', () => {
    const t = nextScheduleTransition(window, at('2026-06-19T21:00'));
    expect(t).toMatchObject({ kind: 'open' });
    expect(t?.at.toISO()).toBe(at('2026-06-22T08:00').toISO());
  });

  it('no active days → null', () => {
    expect(nextScheduleTransition({ openMin: 480, closeMin: 1200, days: [] }, at('2026-06-15T10:00'))).toBeNull();
  });

  it('SKIPS a holiday when finding the next open (the VM will not open on a holiday)', () => {
    // Mon 2026-06-15 is a holiday → before-open on that Monday → next open is Tue 08:00, not the holiday Monday
    const t = nextScheduleTransition(window, at('2026-06-15T06:00'), new Set(['2026-06-15']));
    expect(t).toMatchObject({ kind: 'open' });
    expect(t?.at.toISO()).toBe(at('2026-06-16T08:00').toISO());
  });
});

/**
 * DST: a window is WALL-CLOCK, as the worker reads it (desired-state.ts compares local minutes). Adding the open time as
 * a DURATION to midnight put an 08:00 open at 09:00 on the spring-forward day and at 07:00 on the fall-back day (found
 * 2026-09-22 while surfacing the preview; red before the fix).
 */
describe('schedule times are wall-clock on DST days (Europe/London 2026)', () => {
  const every = { openMin: 480, closeMin: 1200, days: [1, 2, 3, 4, 5, 6, 7] };
  it('spring forward (Sun 29 Mar): the next open is 08:00 local, not 09:00', () => {
    const t = nextScheduleTransition(every, DateTime.fromISO('2026-03-28T22:00:00', { zone: 'Europe/London' }));
    expect(t?.kind).toBe('open');
    expect(t?.at.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-03-29 08:00');
  });
  it('fall back (Sun 25 Oct): the next open is 08:00 local, not 07:00', () => {
    const t = nextScheduleTransition(every, DateTime.fromISO('2026-10-24T22:00:00', { zone: 'Europe/London' }));
    expect(t?.at.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-10-25 08:00');
  });
  it('close 20:00 on the spring-forward day is 20:00 local, not 21:00', () => {
    const t = nextScheduleTransition(every, DateTime.fromISO('2026-03-29T12:00:00', { zone: 'Europe/London' }));
    expect(t?.kind).toBe('close');
    expect(t?.at.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-03-29 20:00');
  });
});

/**
 * DST GAP (P-14): London 2026-03-29, clocks go 01:00 GMT -> 02:00 BST, so 01:30 does not exist. The worker fires on
 * `minutes >= closeMin` (or openMin), i.e. at the FIRST minute that really exists — 02:00 BST = 01:00Z. luxon's `set`
 * shifts the missing 01:30 forward by the gap to 02:30 BST, half an hour late; red before the fix.
 */
describe('a window time that falls in the spring-forward GAP fires at the first minute that exists', () => {
  const GAP_INSTANT = Date.parse('2026-03-29T01:00:00Z'); // 02:00 BST
  it('close 01:30 on 2026-03-29 -> 02:00 BST (01:00Z), not 02:30 BST', () => {
    const t = nextScheduleTransition({ openMin: 8 * 60, closeMin: 90, days: [7] }, DateTime.fromISO('2026-03-29T00:10:00', { zone: TZ }));
    expect(t?.kind).toBe('close');
    expect(t?.at.toMillis()).toBe(GAP_INSTANT);
  });
  it('open 01:30 on 2026-03-29 -> 02:00 BST (01:00Z), not 02:30 BST', () => {
    const t = nextScheduleTransition({ openMin: 90, closeMin: 20 * 60, days: [7] }, DateTime.fromISO('2026-03-28T22:00:00', { zone: TZ }));
    expect(t?.kind).toBe('open');
    expect(t?.at.toMillis()).toBe(GAP_INSTANT);
  });
  it('nextScheduleClose across the gap day (open 00:30, close 01:30) lands on the same existing minute', () => {
    const c = nextScheduleClose({ openMin: 30, closeMin: 90, days: [7] }, DateTime.fromISO('2026-03-28T22:00:00', { zone: TZ }));
    expect(c?.toMillis()).toBe(GAP_INSTANT);
  });
  it('an ordinary time is untouched by the scan (20:00 stays 20:00)', () => {
    const t = nextScheduleTransition({ openMin: 480, closeMin: 1200, days: [7] }, DateTime.fromISO('2026-03-29T12:00:00', { zone: TZ }));
    expect(t?.at.toFormat('HH:mm')).toBe('20:00');
  });
});

describe('boundedOverrideUntil', () => {
  const tags = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5,6,7', scheduleTz: TZ };
  const nowMs = Date.parse('2026-06-15T12:00:00+01:00');
  it('an enabled schedule -> the ISO instant of the next close', () => {
    expect(Date.parse(boundedOverrideUntil(tags, TZ, nowMs, new Set()))).toBe(Date.parse('2026-06-15T20:00:00+01:00'));
  });
  it('no schedule tags -> "" (sticky)', () => {
    expect(boundedOverrideUntil({}, TZ, nowMs, new Set())).toBe('');
  });
  it('a disabled schedule -> ""', () => {
    expect(boundedOverrideUntil({ ...tags, scheduleEnabled: 'false' }, TZ, nowMs, new Set())).toBe('');
  });
  it('an enabled schedule with no active days -> ""', () => {
    expect(boundedOverrideUntil({ ...tags, days: '' }, TZ, nowMs, new Set())).toBe('');
  });

  // FIRSTRUN=MIN-30-MIN (owner, 2026-10-27): the first close must be AT LEAST 30 minutes after creation/wake.
  describe('minimum first run (FIRSTRUN=MIN-30-MIN)', () => {
    const weekdays = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5', scheduleTz: TZ };
    const until = (iso: string) => Date.parse(boundedOverrideUntil(weekdays, TZ, Date.parse(iso), new Set()));
    it('the floor is 30 minutes', () => { expect(MIN_FIRST_RUN_MINUTES).toBe(30); });
    it('created 17:45 Mon (close 18:00) -> the NEXT weekday 18:00, not 15 minutes later', () => {
      expect(until('2026-06-15T17:45:00+01:00')).toBe(Date.parse('2026-06-16T18:00:00+01:00'));
    });
    it('created 17:29 -> today 18:00 (31 minutes away)', () => {
      expect(until('2026-06-15T17:29:00+01:00')).toBe(Date.parse('2026-06-15T18:00:00+01:00'));
    });
    it('created 17:30 exactly -> today 18:00 (>= 30 minutes qualifies)', () => {
      expect(until('2026-06-15T17:30:00+01:00')).toBe(Date.parse('2026-06-15T18:00:00+01:00'));
    });
    it('created 17:30:00.001 -> NEXT day (a hair under 30 minutes)', () => {
      expect(until('2026-06-15T17:30:00.001+01:00')).toBe(Date.parse('2026-06-16T18:00:00+01:00'));
    });
    it('created Friday 17:45 -> Monday 18:00', () => {
      expect(until('2026-06-19T17:45:00+01:00')).toBe(Date.parse('2026-06-22T18:00:00+01:00'));
    });
    it('minRunMinutes = 0 restores the plain next-close (17:45 -> today 18:00)', () => {
      expect(Date.parse(boundedOverrideUntil(weekdays, TZ, Date.parse('2026-06-15T17:45:00+01:00'), new Set(), 0))).toBe(Date.parse('2026-06-15T18:00:00+01:00'));
    });
  });
});

describe('nextScheduleClose', () => {
  it('inside the window → the same day\'s close', () => {
    expect(nextScheduleClose(window, at('2026-06-15T12:00'))?.toISO()).toBe(at('2026-06-15T20:00').toISO());
  });

  it('before the window opens → that day\'s close (the open is skipped over)', () => {
    expect(nextScheduleClose(window, at('2026-06-15T06:00'))?.toISO()).toBe(at('2026-06-15T20:00').toISO());
  });

  it('after close → the next active day\'s close; Friday night skips the weekend to Monday', () => {
    expect(nextScheduleClose(window, at('2026-06-15T21:00'))?.toISO()).toBe(at('2026-06-16T20:00').toISO());
    expect(nextScheduleClose(window, at('2026-06-19T21:00'))?.toISO()).toBe(at('2026-06-22T20:00').toISO());
  });

  it('is strictly after `from`: exactly at close → the NEXT day\'s close', () => {
    expect(nextScheduleClose(window, at('2026-06-15T20:00'))?.toISO()).toBe(at('2026-06-16T20:00').toISO());
  });

  it('skips a holiday close', () => {
    expect(nextScheduleClose(window, at('2026-06-15T12:00'), new Set(['2026-06-15']))?.toISO()).toBe(at('2026-06-16T20:00').toISO());
  });

  it('no active days → null (the caller falls back)', () => {
    expect(nextScheduleClose({ ...window, days: [] }, at('2026-06-15T12:00'))).toBeNull();
  });

  // The provisioner bounds a birth override at this instant, so a close on a DST day must land on the WALL-CLOCK time the
  // worker compares (review P-10) — not shifted an hour by adding minutes as a duration.
  describe('on the spring-forward day (Sun 29 Mar 2026, Europe/London: 01:00 GMT -> 02:00 BST)', () => {
    const sundays = { openMin: 480, closeMin: 1200, days: [7] };
    it('from before the clocks change, the close is 20:00 BST (19:00Z), not 20:00 GMT', () => {
      const close = nextScheduleClose(sundays, at('2026-03-29T00:30'));
      expect(close?.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-03-29 20:00');
      expect(close?.toUTC().toISO()).toBe('2026-03-29T19:00:00.000Z');
    });
    it('from the evening before (a Saturday), the next close is still Sunday 20:00 local', () => {
      const close = nextScheduleClose(sundays, at('2026-03-28T22:00'));
      expect(close?.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-03-29 20:00');
      expect(close?.toUTC().toISO()).toBe('2026-03-29T19:00:00.000Z');
    });
  });
});
