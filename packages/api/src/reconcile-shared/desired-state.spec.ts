import { scheduledDesired, effectiveDesired, effectiveOverride, decideAction, Now } from './desired-state';
import { Schedule, TAG } from '../azure/vm-tags';

const NOHOL = { dateIso: '2026-06-22', holidays: new Set<string>() }; // a non-holiday Monday
const MON_9AM: Now = { weekdayIso: 1, minutes: 9 * 60, epochMs: 1_000_000, ...NOHOL };
const MON_9PM: Now = { weekdayIso: 1, minutes: 21 * 60, epochMs: 1_000_000, ...NOHOL };
const SAT_NOON: Now = { weekdayIso: 6, minutes: 12 * 60, epochMs: 1_000_000, ...NOHOL };

const weekday0820: Schedule = { enabled: true, openMin: 480, closeMin: 1200, days: [1, 2, 3, 4, 5] };

describe('scheduledDesired', () => {
  it('running inside the window on an active day', () => {
    expect(scheduledDesired(weekday0820, MON_9AM)).toBe('running');
  });
  it('stopped outside the window', () => {
    expect(scheduledDesired(weekday0820, MON_9PM)).toBe('stopped');
  });
  it('stopped on an inactive day', () => {
    expect(scheduledDesired(weekday0820, SAT_NOON)).toBe('stopped');
  });
  it('null when schedule disabled', () => {
    expect(scheduledDesired({ ...weekday0820, enabled: false }, MON_9AM)).toBeNull();
  });
  it('a HOLIDAY keeps the schedule CLOSED even inside an open weekday window', () => {
    const xmas: Now = { weekdayIso: 5, minutes: 9 * 60, epochMs: 0, dateIso: '2026-12-25', holidays: new Set(['2026-12-25']) }; // a Friday
    expect(scheduledDesired(weekday0820, xmas)).toBe('stopped'); // would be 'running' but for the holiday
    const notXmas: Now = { ...xmas, dateIso: '2026-12-24' };
    expect(scheduledDesired(weekday0820, notXmas)).toBe('running'); // the day before is a normal open day
  });

  it('open is inclusive, close is exclusive', () => {
    expect(scheduledDesired(weekday0820, { weekdayIso: 1, minutes: 480, epochMs: 0, ...NOHOL })).toBe('running');
    expect(scheduledDesired(weekday0820, { weekdayIso: 1, minutes: 1200, epochMs: 0, ...NOHOL })).toBe('stopped');
  });
});

const schedTags = {
  [TAG.scheduleEnabled]: 'true',
  [TAG.openUk]: '08:00',
  [TAG.closeUk]: '20:00',
  [TAG.days]: '1,2,3,4,5',
};

describe('effectiveDesired — schedule only', () => {
  it('follows the schedule when no override', () => {
    expect(effectiveDesired(schedTags, MON_9AM)).toMatchObject({ desired: 'running', source: 'schedule' });
    expect(effectiveDesired(schedTags, MON_9PM)).toMatchObject({ desired: 'stopped', source: 'schedule' });
  });
  it('defaults to stopped when no schedule and no override (scale-to-zero)', () => {
    expect(effectiveDesired({}, MON_9PM)).toMatchObject({ desired: 'stopped', source: 'default' });
    // No "explicit desired" input any more — a bare desiredPowerState tag is ignored.
    expect(effectiveDesired({ desiredPowerState: 'running' }, MON_9PM)).toMatchObject({
      desired: 'stopped',
      source: 'default',
    });
  });
});

describe('effectiveDesired — manual override', () => {
  it('sticky override (no until) overrides the schedule', () => {
    const tags = { ...schedTags, [TAG.manualOverride]: 'stop' };
    expect(effectiveDesired(tags, MON_9AM)).toMatchObject({
      desired: 'stopped',
      overrideActive: true,
      source: 'override',
    });
  });

  it('unparseable until is treated as inactive (falls back to schedule)', () => {
    const tags = { ...schedTags, [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: 'garbage' };
    expect(effectiveDesired(tags, MON_9AM)).toMatchObject({
      desired: 'running', // schedule says running at 9am
      overrideActive: false,
      source: 'schedule',
    });
  });

  it('timestamp override expires by wall clock', () => {
    const future = { ...schedTags, [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: '2999-01-01T00:00:00Z' };
    const past = { ...schedTags, [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: '2000-01-01T00:00:00Z' };
    const now: Now = { weekdayIso: 1, minutes: 21 * 60, epochMs: Date.parse('2026-06-16T21:00:00Z'), ...NOHOL };
    expect(effectiveDesired(future, now)).toMatchObject({ desired: 'running', overrideActive: true });
    // expired → override inactive → schedule (9pm = stopped)
    expect(effectiveDesired(past, now)).toMatchObject({ overrideActive: false, source: 'schedule' });
  });
});

describe('effectiveOverride — the one expiry rule (H1)', () => {
  const NOW = Date.parse('2026-06-16T12:00:00Z');
  const tagsOf = (o: string, until?: string): Record<string, string> => ({
    [TAG.manualOverride]: o,
    ...(until === undefined ? {} : { [TAG.manualOverrideUntil]: until }),
  });
  it.each([
    ['run, until absent => sticky', tagsOf('run'), 'run'],
    ["run, until '' => sticky", tagsOf('run', ''), 'run'],
    ["stop, until '' => sticky", tagsOf('stop', ''), 'stop'],
    ['run, future until => active', tagsOf('run', '2026-06-16T12:00:01Z'), 'run'],
    ['stop, future until => active', tagsOf('stop', '2999-01-01T00:00:00Z'), 'stop'],
    ['run, until == now => expired', tagsOf('run', '2026-06-16T12:00:00Z'), 'none'],
    ['run, past until => none', tagsOf('run', '2026-06-16T11:59:59Z'), 'none'],
    ['stop, past until => none', tagsOf('stop', '2000-01-01T00:00:00Z'), 'none'],
    // unparseable = expired, exactly what effectiveDesired always did (see its own test above)
    ['run, garbage until => none (unparseable is expired, as effectiveDesired has always treated it)', tagsOf('run', 'garbage'), 'none'],
    ['no override tag, past until => none', tagsOf('none', '2000-01-01T00:00:00Z'), 'none'],
    ['undefined tags => none', undefined, 'none'],
    ['unknown override value => none', tagsOf('stopped', ''), 'none'],
  ] as const)('%s', (_n, tags, want) => {
    expect(effectiveOverride(tags as Record<string, string> | undefined, NOW)).toBe(want);
  });
  it('effectiveDesired agrees with it: an expired override is not overrideActive', () => {
    const now: Now = { weekdayIso: 1, minutes: 21 * 60, epochMs: NOW, ...NOHOL };
    expect(effectiveDesired({ ...schedTags, ...tagsOf('run', '2026-06-16T11:00:00Z') }, now)).toMatchObject({ overrideActive: false, source: 'schedule' });
    expect(effectiveDesired({ ...schedTags, ...tagsOf('run', '2026-06-16T13:00:00Z') }, now)).toMatchObject({ overrideActive: true, desired: 'running' });
  });
});

describe('decideAction', () => {
  it('starts when desired running but not running', () => {
    expect(decideAction('running', 'deallocated')).toBe('start');
    expect(decideAction('running', 'stopped')).toBe('start');
  });
  it('deallocates when desired stopped but not deallocated', () => {
    expect(decideAction('stopped', 'running')).toBe('deallocate');
    expect(decideAction('stopped', 'stopped')).toBe('deallocate'); // stopped≠deallocated still costs
  });
  it('no-op when already converged', () => {
    expect(decideAction('running', 'running')).toBe('none');
    expect(decideAction('stopped', 'deallocated')).toBe('none');
  });
  it('no-op while transitioning', () => {
    expect(decideAction('running', 'starting')).toBe('none');
    expect(decideAction('stopped', 'deallocating')).toBe('none');
    expect(decideAction('running', 'unknown')).toBe('none');
  });
});
