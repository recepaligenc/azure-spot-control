import { isCapacityBlocked, isQuotaBlocked, SPOT_THRESHOLD } from './spot-block';

const v = (over: Partial<{ priority: string; spotStartFailures: number; lastStartError: string | null }>) =>
  ({ priority: 'spot', spotStartFailures: 0, lastStartError: null, ...over });

describe('spot-block — DISTINCT capacity vs quota verdicts (shared single-tenant + MT, §3.6)', () => {
  it('capacity-blocked = the capacity class AT/over the failure threshold', () => {
    expect(isCapacityBlocked(v({ lastStartError: 'capacity', spotStartFailures: SPOT_THRESHOLD }))).toBe(true);
    expect(isCapacityBlocked(v({ lastStartError: 'capacity', spotStartFailures: SPOT_THRESHOLD - 1 }))).toBe(false); // still retrying
  });

  it('quota-blocked is DISTINCT from capacity (raise the quota, not wait)', () => {
    expect(isQuotaBlocked(v({ lastStartError: 'quota' }))).toBe(true);
    expect(isCapacityBlocked(v({ lastStartError: 'quota', spotStartFailures: SPOT_THRESHOLD }))).toBe(false);
  });

  it('a PRICE/SKU-blocked VM with a STALE capacity streak is NOT capacity-blocked (codex regression guard)', () => {
    // the richer taxonomy: these carry a different action — must not be miscounted as "wait for capacity"
    expect(isCapacityBlocked(v({ lastStartError: 'spot_price_too_low', spotStartFailures: SPOT_THRESHOLD + 2 }))).toBe(false);
    expect(isCapacityBlocked(v({ lastStartError: 'sku_region_unavailable', spotStartFailures: SPOT_THRESHOLD + 2 }))).toBe(false);
  });

  it('on-demand VMs are never spot-blocked', () => {
    expect(isCapacityBlocked(v({ priority: 'ondemand', lastStartError: 'capacity', spotStartFailures: 9 }))).toBe(false);
    expect(isQuotaBlocked(v({ priority: 'ondemand', lastStartError: 'quota' }))).toBe(false);
  });
});
