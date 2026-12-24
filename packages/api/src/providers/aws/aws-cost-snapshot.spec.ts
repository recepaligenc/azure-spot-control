import { awsElapsedMonthWindow, awsManagedCostQuery, awsManagedCostSnapshot } from './aws-cost-snapshot';
const scope = { accountId: '123456789012', ownershipNonce: 'n' + 'a'.repeat(24) };
const window = { start: '2026-11-01', endExclusive: '2026-11-06' }, now = new Date('2026-11-06T12:00:00Z');
const output = (amount = '1.00000000000000000001') => ({ ResultsByTime: [{ TimePeriod: { Start: window.start, End: window.endExclusive }, Total: { UnblendedCost: { Amount: amount, Unit: 'USD' } }, Estimated: true }] });
describe('AWS application cost snapshot boundaries', () => {
  it('uses elapsed UTC days and refuses an empty first-day query', () => {
    expect(awsElapsedMonthWindow(now)).toEqual(window);
    expect(awsElapsedMonthWindow(new Date('2026-11-01T23:59:59Z'))).toBeNull();
    expect(awsElapsedMonthWindow(new Date('2026-11-06T00:00:00+03:00'))).toEqual({ start: '2026-11-01', endExclusive: '2026-11-05' });
    expect(() => awsElapsedMonthWindow(new Date('invalid'))).toThrow();
  });
  it('always filters the linked account and both exact ownership tags', () => {
    const query = awsManagedCostQuery(scope, window);
    expect(query.Filter.And).toEqual([{ Dimensions: { Key: 'LINKED_ACCOUNT', Values: [scope.accountId] } }, { Tags: { Key: 'managedBy', Values: ['spot-gatekeeper'], MatchOptions: ['EQUALS', 'CASE_SENSITIVE'] } }, { Tags: { Key: 'spotOrg', Values: [scope.ownershipNonce], MatchOptions: ['EQUALS', 'CASE_SENSITIVE'] } }]);
    expect(query).not.toHaveProperty('NextPageToken');
  });
  it('preserves decimal precision and does not invent billing freshness or complete coverage', () => {
    expect(awsManagedCostSnapshot(scope, window, now, output())).toMatchObject({ status: 'available', amount: '1.00000000000000000001', currency: 'USD', estimated: true, collectedAt: now.toISOString(), providerDataThrough: null, coverage: 'unverified', completeAccountBill: false });
  });
  it.each(['0', '0.00', '-0.000'])('does not equate zero %s with proven zero managed spend', amount => {
    expect(awsManagedCostSnapshot(scope, window, now, output(amount))).toMatchObject({ status: 'unavailable', amount: null, currency: null, code: 'cost-zero-coverage-unverified' });
  });
  it.each([undefined, null, {}, { NextPageToken: 'next', ...output() }, { NextPageToken: '', ...output() }, { ...output(), GroupDefinitions: [{}] }, { ResultsByTime: [] }, { ResultsByTime: [output().ResultsByTime[0], output().ResultsByTime[0]] }])('rejects incomplete, grouped or paginated responses', response => {
    expect(awsManagedCostSnapshot(scope, window, now, response)).toMatchObject({ status: 'unavailable', amount: null });
  });
  it('rejects wrong windows and does not infer Estimated=false when omitted', () => {
    const response = output(); response.ResultsByTime[0].TimePeriod.End = '2026-11-05';
    expect(awsManagedCostSnapshot(scope, window, now, response).status).toBe('unavailable');
    const withoutEstimate: unknown = { ResultsByTime: [{ ...output().ResultsByTime[0], Estimated: undefined }] };
    expect(awsManagedCostSnapshot(scope, window, now, withoutEstimate).estimated).toBeNull();
  });
  it.each(['NaN', 'Infinity', '1e3', ' 1', '1.', '+1', '1'.repeat(129)])('rejects an invalid decimal amount %s', amount => {
    expect(awsManagedCostSnapshot(scope, window, now, output(amount)).status).toBe('unavailable');
  });
  it('does not publish a future requested period as elapsed billed usage', () => {
    expect(awsManagedCostSnapshot(scope, window, new Date('2026-11-05T23:59:59Z'), output())).toMatchObject({ status: 'unavailable', amount: null, code: 'cost-window-not-elapsed' });
  });
  it('preserves negative billed adjustments rather than dropping or changing signs', () => {
    expect(awsManagedCostSnapshot(scope, window, now, output('-12.34')).amount).toBe('-12.34');
  });
  it('fails closed for missing ownership or invalid/cross-month dates before any query', () => {
    expect(() => awsManagedCostQuery({ ...scope, ownershipNonce: '' }, window)).toThrow();
    expect(() => awsManagedCostQuery(scope, { start: '2026-02-30', endExclusive: '2026-03-01' })).toThrow();
    expect(() => awsManagedCostQuery(scope, { start: '2026-10-01', endExclusive: '2026-11-06' })).toThrow();
  });
});
