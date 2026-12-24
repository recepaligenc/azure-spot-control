import { resolveScheduleTz, isValidTz, deploymentScheduleTz } from './schedule-tz';
import { TAG } from '../azure/vm-tags';

// The schedule window is expressed in a per-box IANA tz (owner decision 2026-07-11: org default + per-box
// override). The resolver must NEVER return an invalid zone — luxon's setZone(bad) yields NaN weekday/minutes,
// which would make the worker converge power at the wrong time (money + availability impact).

describe('isValidTz', () => {
  it('accepts real IANA zones', () => {
    expect(isValidTz('America/New_York')).toBe(true);
    expect(isValidTz('Europe/Istanbul')).toBe(true);
    expect(isValidTz('UTC')).toBe(true);
  });
  it('rejects only NaN-producing garbage / empty / nullish', () => {
    expect(isValidTz('Mars/Phobos')).toBe(false); // luxon setZone → NaN weekday; the case we MUST reject
    expect(isValidTz('')).toBe(false);
    expect(isValidTz(undefined)).toBe(false);
    expect(isValidTz(null)).toBe(false);
  });
  it('accepts a fixed offset as valid-but-DST-free (luxon resolves it to real times; the UI offers named zones)', () => {
    expect(isValidTz('+03:00')).toBe(true);
  });
});

describe('resolveScheduleTz — priority: box tag → org default → env default', () => {
  it('uses the per-box tag when it is a valid zone (override wins)', () => {
    const tags = { [TAG.scheduleTz]: 'America/New_York' };
    expect(resolveScheduleTz(tags, 'Europe/Berlin', 'Europe/London')).toBe('America/New_York');
  });
  it('falls through to the org default when the box has no tag', () => {
    expect(resolveScheduleTz({}, 'Europe/Berlin', 'Europe/London')).toBe('Europe/Berlin');
  });
  it('falls through to the env default when neither box nor org set a valid one', () => {
    expect(resolveScheduleTz({}, undefined, 'Europe/London')).toBe('Europe/London');
  });
  it('SKIPS an invalid box tag rather than resolving a bad zone (never NaN)', () => {
    const tags = { [TAG.scheduleTz]: 'Not/AZone' };
    expect(resolveScheduleTz(tags, 'Europe/Berlin')).toBe('Europe/Berlin');
  });
  it('skips an invalid org default too, landing on the env default', () => {
    expect(resolveScheduleTz({}, 'bogus', 'Europe/London')).toBe('Europe/London');
  });
  it('last-resort is UTC (a universally valid zone) when every candidate is bad/absent', () => {
    expect(resolveScheduleTz({}, undefined, 'garbage')).toBe('UTC');
    expect(resolveScheduleTz({})).toBe('UTC');
  });
});

/** F9 (2026-09-22): ONE deployment fallback zone for the worker, the dry-run and the forecast. */
describe('deploymentScheduleTz', () => {
  const saved = process.env.SCHEDULE_TZ;
  afterEach(() => { if (saved === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = saved; });
  it('is SCHEDULE_TZ when set, else Europe/London — the worker\'s own fallback, never UTC by omission', () => {
    process.env.SCHEDULE_TZ = 'America/New_York';
    expect(deploymentScheduleTz()).toBe('America/New_York');
    delete process.env.SCHEDULE_TZ;
    expect(deploymentScheduleTz()).toBe('Europe/London');
  });
});
