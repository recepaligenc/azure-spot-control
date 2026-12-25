import { generationOf, namesFor } from '../../azure/ownership-names';
/** Cost Explorer response boundary. No SDK calls, automatic pagination, rounding or freshness inference. */
export interface AwsCostWindow { start: string; endExclusive: string; }
export interface AwsManagedCostScope { accountId: string; ownershipNonce: string; }
export interface AwsCostSnapshot {
  status: 'available' | 'unavailable'; code: string | null;
  scope: 'tagged-usage-slice'; accountId: string; window: AwsCostWindow;
  amount: string | null; currency: string | null; collectedAt: string;
  estimated: boolean | null; providerDataThrough: null;
  coverage: 'unverified'; completeAccountBill: false;
}
const date = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value + 'T00:00:00.000Z')) && new Date(value + 'T00:00:00.000Z').toISOString().slice(0, 10) === value;
function scopeValid(scope: AwsManagedCostScope): boolean {
  return !!scope && typeof scope.accountId === 'string' && typeof scope.ownershipNonce === 'string' && /^\d{12}$/.test(scope.accountId) && generationOf(scope.ownershipNonce) !== null;
}
function windowValid(window: AwsCostWindow): boolean {
  return !!window && date(window.start) && date(window.endExclusive) && window.start < window.endExclusive
    && window.start.slice(0, 7) === new Date(Date.parse(window.endExclusive + 'T00:00:00.000Z') - 1).toISOString().slice(0, 7);
}
/** Only elapsed UTC days: today's still-incomplete usage is not inferred. First day has no current-month window. */
export function awsElapsedMonthWindow(now: Date): AwsCostWindow | null {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('A valid current clock is required');
  const endExclusive = now.toISOString().slice(0, 10), start = endExclusive.slice(0, 8) + '01';
  return start === endExclusive ? null : { start, endExclusive };
}
/** All tag filters are server-bound; callers cannot choose another workspace's nonce or an unscoped account bill. */
export function awsManagedCostQuery(scope: AwsManagedCostScope, window: AwsCostWindow) {
  if (!scopeValid(scope) || !windowValid(window)) throw new Error('Invalid managed cost query scope');
  const names = namesFor(scope.ownershipNonce);
  return { TimePeriod: { Start: window.start, End: window.endExclusive }, Granularity: 'MONTHLY' as const,
    Metrics: ['UnblendedCost'], Filter: { And: [
      { Dimensions: { Key: 'LINKED_ACCOUNT' as const, Values: [scope.accountId] } },
      { Tags: { Key: names.managedBy, Values: [names.managedValue], MatchOptions: ['EQUALS', 'CASE_SENSITIVE'] as ('EQUALS' | 'CASE_SENSITIVE')[] } },
      { Tags: { Key: names.owner, Values: [scope.ownershipNonce], MatchOptions: ['EQUALS', 'CASE_SENSITIVE'] as ('EQUALS' | 'CASE_SENSITIVE')[] } },
    ] } };
}
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
export function awsManagedCostSnapshot(scope: AwsManagedCostScope, window: AwsCostWindow, collected: Date, response: unknown): AwsCostSnapshot {
  if (!scopeValid(scope) || !windowValid(window) || !(collected instanceof Date) || !Number.isFinite(collected.getTime())) throw new Error('Invalid cost snapshot binding');
  const base: AwsCostSnapshot = { status: 'unavailable', code: 'cost-response-incomplete', scope: 'tagged-usage-slice',
    accountId: scope.accountId, window: { ...window }, amount: null, currency: null, collectedAt: collected.toISOString(),
    estimated: null, providerDataThrough: null, coverage: 'unverified', completeAccountBill: false };
  if (window.endExclusive > collected.toISOString().slice(0, 10)) return { ...base, code: 'cost-window-not-elapsed' };
  const out = object(response);
  if (!out || out.NextPageToken !== undefined || (out.GroupDefinitions !== undefined && (!Array.isArray(out.GroupDefinitions) || out.GroupDefinitions.length !== 0))
    || !Array.isArray(out.ResultsByTime) || out.ResultsByTime.length !== 1) return base;
  const row = object(out.ResultsByTime[0]), period = object(row?.TimePeriod);
  if (!row || !period || period.Start !== window.start || period.End !== window.endExclusive
    || (row.Groups !== undefined && (!Array.isArray(row.Groups) || row.Groups.length !== 0))) return base;
  const total = object(object(row.Total)?.UnblendedCost), amount = total?.Amount, currency = total?.Unit;
  if (typeof amount !== 'string' || amount.length > 128 || !/^-?\d+(?:\.\d+)?$/.test(amount)
    || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return base;
  // Even a real numeric zero cannot prove zero managed spend: tag activation/adoption and billing delay remain unverified.
  if (/^-?0+(?:\.0+)?$/.test(amount)) return { ...base, code: 'cost-zero-coverage-unverified', estimated: typeof row.Estimated === 'boolean' ? row.Estimated : null };
  return { ...base, status: 'available', code: 'tagged-slice-coverage-unverified', amount, currency,
    estimated: typeof row.Estimated === 'boolean' ? row.Estimated : null };
}
