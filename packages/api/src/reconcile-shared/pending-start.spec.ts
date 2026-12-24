import { isStartPending } from './pending-start';

const AT = new Date('2026-10-27T10:00:00Z');

describe('isStartPending — a start Azure accepted that has not been observed running', () => {
  it('is pending for an accepted start while the box is down and a start is still wanted', () => {
    expect(isStartPending({ startAcceptedAt: AT, powerState: 'deallocated', desiredState: 'running' })).toBe(true);
  });

  it('is pending when the desired state is unknown (absent) — only an explicit stop cancels the wait', () => {
    expect(isStartPending({ startAcceptedAt: AT, powerState: 'starting' })).toBe(true);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an ISO string from a damaged row', '2026-10-27T10:00:00Z'],
    ['a number', AT.getTime()],
    ['an invalid Date', new Date('nope')],
    ['an empty object', {}],
  ])('is NOT pending when startAcceptedAt is %s (only a real instant counts)', (_label, startAcceptedAt) => {
    expect(isStartPending({ startAcceptedAt, powerState: 'deallocated', desiredState: 'running' })).toBe(false);
  });

  it('is NOT pending once the box is observed running', () => {
    expect(isStartPending({ startAcceptedAt: AT, powerState: 'running', desiredState: 'running' })).toBe(false);
  });

  it("is NOT pending once the box is observed running in any letter case ('Running')", () => {
    expect(isStartPending({ startAcceptedAt: AT, powerState: 'Running', desiredState: 'running' })).toBe(false);
  });

  it('is NOT pending when the box wants to be stopped (nothing is being waited for)', () => {
    expect(isStartPending({ startAcceptedAt: AT, powerState: 'deallocated', desiredState: 'stopped' })).toBe(false);
  });
});
