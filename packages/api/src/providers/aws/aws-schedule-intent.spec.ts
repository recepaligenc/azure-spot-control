import { awsScheduleIntent, awsScheduledDesired } from './aws-schedule-intent';
const windowTags = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5', scheduleTz: 'Europe/London' };
const parse = (tags: Record<string, string> = {}) => awsScheduleIntent(Object.entries(tags).map(([Key, Value]) => ({ Key, Value })), 'UTC');
const desired = (tags: Record<string, string>, at: string, holidays: string[] = []) => awsScheduledDesired(parse(tags), Date.parse(at), new Set(holidays));
describe('AWS authoritative schedule intent boundary', () => {
  it('does not adopt or stop existing boxes with absent or disabled intent', () => {
    expect(desired({}, '2026-11-06T12:00:00Z')).toBeNull();
    expect(desired({ ...windowTags, scheduleEnabled: 'false' }, '2026-11-06T12:00:00Z')).toBeNull();
  });
  it.each(['2026-07-06T07:00:00Z', '2026-11-06T08:00:00Z'])('opens at08:00 London across DST: %s', at => {
    expect(desired(windowTags, at)).toMatchObject({ desired: 'running', source: 'schedule' });
    expect(desired(windowTags, new Date(Date.parse(at) - 1).toISOString())).toMatchObject({ desired: 'stopped' });
  });
  it('closes at the boundary, on inactive weekdays and holidays', () => {
    for (const at of ['2026-11-06T18:00:00Z', '2026-11-07T12:00:00Z']) expect(desired(windowTags, at)).toMatchObject({ desired: 'stopped' });
    expect(desired(windowTags, '2026-11-06T12:00:00Z', ['2026-11-06'])).toMatchObject({ desired: 'stopped' });
  });
  it('honors sticky manual stop and run ahead of schedule/holiday', () => {
    expect(desired({ ...windowTags, manualOverride: 'stop', manualOverrideUntil: '' }, '2026-11-06T12:00:00Z')).toMatchObject({ desired: 'stopped', source: 'override' });
    expect(desired({ ...windowTags, manualOverride: 'run' }, '2026-11-07T12:00:00Z', ['2026-11-07'])).toMatchObject({ desired: 'running', source: 'override' });
  });
  it('releases a bounded override exactly at expiry without rewriting intent', () => {
    const tags = { ...windowTags, manualOverride: 'stop', manualOverrideUntil: '2026-11-06T12:00:00Z' };
    expect(desired(tags, '2026-11-06T11:59:59Z')).toMatchObject({ desired: 'stopped', source: 'override' });
    expect(desired(tags, '2026-11-06T12:00:00Z')).toMatchObject({ desired: 'running', source: 'schedule' });
    expect(tags.manualOverride).toBe('stop');
  });
  it.each<Record<string, string>>([{ days: '1,1' }, { days: '1,,2' }, { days: '1, 2' }, { days: '0' }, { openUk: '24:00' },
    { closeUk: '07:00' }, { scheduleEnabled: 'TRUE' }, { scheduleTz: 'Mars/Phobos' },
    { manualOverride: 'STOP' }, { manualOverride: 'stop', manualOverrideUntil: 'garbage' },
    { manualOverride: 'stop', manualOverrideUntil: '1' }, { manualOverrideUntil: '2026-02-30T12:00:00Z' }])('refuses malformed authoritative intent without a power opinion: %j', patch => {
    const intent = parse({ ...windowTags, ...patch });
    expect(intent.status).toBe('invalid'); expect(awsScheduledDesired(intent, Date.now(), new Set())).toBeNull();
  });
  it('rejects both case aliases and duplicate exact intent keys', () => {
    for (const Key of ['scheduleEnabled', 'ScheduleEnabled']) {
      expect(awsScheduleIntent([{ Key: 'scheduleEnabled', Value: 'true' }, { Key, Value: 'false' }], 'UTC').status).toBe('invalid');
    }
  });
  it('binds the revision to missing versus empty keys and manual intent, but not unrelated tags/order', () => {
    const base = parse(windowTags); expect(base.status).toBe('ready');
    expect(parse({ Name: 'box', ...windowTags })).toEqual(base);
    expect(parse({ ...windowTags, manualOverrideUntil: '' })).not.toEqual(base);
    expect(parse({ ...windowTags, manualOverride: 'stop' })).not.toEqual(base);
  });
});
