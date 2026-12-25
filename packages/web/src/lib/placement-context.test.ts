import { describe, expect, it } from 'vitest';
import type { SelectedSizePriceV1 } from '@idlezero/contracts';
import { placementEvictions, placementGeography, placementSpotPrice } from './placement-context';

const size = 'Standard_D2as_v5', region = 'westeurope';
const price: SelectedSizePriceV1 = { size, region, currency: 'USD', spotHourly: 0.012, onDemandHourly: 0.1, onDemandMonthly247: 73, spotCapable: true, basis: 'payg-list-compute-only' };

describe('placement context preserves source meaning', () => {
  it('formats major currency units including zero, non-USD and tiny positive rates', () => {
    expect(placementSpotPrice(price, size, region)).toBe('USD 0.012/hour');
    expect(placementSpotPrice({ ...price, currency: 'JPY', spotHourly: 4.9 }, size, region)).toBe('JPY 4.9/hour');
    expect(placementSpotPrice({ ...price, spotHourly: 0 }, size, region)).toBe('USD 0/hour');
    expect(placementSpotPrice({ ...price, spotHourly: 0.0000001234 }, size, region)).toBe('USD 0.0000001234/hour');
  });
  it('rejects unavailable, malformed, unknown-currency and wrong-context prices', () => {
    const invalid: Array<Partial<SelectedSizePriceV1>> = [{ currency: null }, { currency: 'ZZZ' }, { currency: 'XXX' }, { currency: 'usd' }, { spotHourly: null }, { spotHourly: -1 }, { spotHourly: NaN }, { spotHourly: Infinity }, { spotCapable: false }, { size: 'Standard_F8s_v2' }, { region: 'eastus' }];
    for (const fields of invalid) expect(placementSpotPrice({ ...price, ...fields }, size, region)).toBeNull();
    expect(placementSpotPrice(null, size, region)).toBeNull();
  });
  it('uses only one exact attributed record bucket, never substitutes total, another region or removed history', () => {
    const data = { evictions30d: 10, capacityBlockedNow: 0, quotaBlockedNow: 0, perSku: [{ sku: size, region, evictions: 3, advisory: 'do not reuse this as a probability' }, { sku: '(removed)', region: '—', evictions: 7, advisory: '' }] };
    expect(placementEvictions(data, size, region)).toBe(3);
    expect(placementEvictions(data, size, 'eastus')).toBeNull();
    expect(placementEvictions(data, 'Standard_F8s_v2', region)).toBeNull();
    expect(placementEvictions({ ...data, perSku: [] }, size, region)).toBeNull();
    expect(placementEvictions(null, size, region)).toBeNull();
    expect(placementEvictions({ ...data, perSku: [...data.perSku, data.perSku[0]] }, size, region)).toBeNull();
    for (const value of [-1, 0.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(placementEvictions({ ...data, perSku: [{ ...data.perSku[0], evictions: value }] }, size, region)).toBeNull();
    }
    expect(placementEvictions({ ...data, perSku: [{ ...data.perSku[0], evictions: 0 }] }, size, region)).toBe(0);
  });
  it('compares supplied geography only and does not infer geography from region names', () => {
    const regions = [{ name: 'eastus', displayName: 'East US', geographyGroup: 'US' }, { name: region, displayName: 'West Europe', geographyGroup: 'Europe' }];
    expect(placementGeography(regions, 'eastus', region)).toEqual({ kind: 'different', from: 'US', to: 'Europe' });
    expect(placementGeography(regions, region, region)).toEqual({ kind: 'same', from: 'Europe', to: 'Europe' });
    expect(placementGeography(regions.map(({ name, displayName }) => ({ name, displayName })), 'eastus', region)).toEqual({ kind: 'unknown' });
    expect(placementGeography([...regions, regions[0]], 'eastus', region)).toEqual({ kind: 'unknown' });
    for (const geographyGroup of ['', 'x'.repeat(81), 'US\nEurope', null]) {
      expect(placementGeography([{ ...regions[0], geographyGroup }, regions[1]], 'eastus', region)).toEqual({ kind: 'unknown' });
    }
  });
});
