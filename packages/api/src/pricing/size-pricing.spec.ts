import { SIZE_CATALOG, CREATE_BOX_SIZES, HOURS_PER_MONTH, monthly247, SIZE_PRICE_DISCLOSURE } from '@idlezero/contracts';
import { pickRate } from './retail-prices.service';

describe('M15 size pricing (C3)', () => {
  it('monthly247 = hourly × 730, rounded to cents; null stays null (never 0)', () => {
    expect(monthly247(0.1)).toBe(Math.round(0.1 * HOURS_PER_MONTH * 100) / 100);
    expect(monthly247(0.05)).toBe(36.5);
    expect(monthly247(null)).toBeNull(); // unknown stays unknown — NOT $0 (DOMAIN honesty)
    expect(monthly247(0)).toBe(0); // a real $0 rate (unlikely) is distinct from unknown
  });

  it('INVARIANT: every creatable spot size (CREATE_BOX_SIZES) is in SIZE_CATALOG as spotCapable (codex C3)', () => {
    for (const sz of CREATE_BOX_SIZES) {
      const entry = SIZE_CATALOG.find((e) => e.size === sz);
      expect(entry).toBeDefined();
      expect(entry?.spotCapable).toBe(true);
    }
  });

  it('the catalog marks B-series NON-spot-capable and D/F-series spot-capable', () => {
    const b = SIZE_CATALOG.find((s) => s.size === 'Standard_B2s');
    expect(b?.spotCapable).toBe(false);
    const d = SIZE_CATALOG.find((s) => s.size === 'Standard_D2as_v5');
    expect(d?.spotCapable).toBe(true);
    // every entry has a shape
    for (const e of SIZE_CATALOG) expect(e.vCpus).toBeGreaterThan(0);
  });

  it('the disclosure names compute-only + the excluded components (cost honesty)', () => {
    expect(SIZE_PRICE_DISCLOSURE).toMatch(/compute only/i);
    expect(SIZE_PRICE_DISCLOSURE).toMatch(/disk/i);
    expect(SIZE_PRICE_DISCLOSURE).toMatch(/reservation|savings|discount/i);
  });

  it('pickRate selects the SPOT meter vs the ON-DEMAND meter for the same SKU (golden)', () => {
    const items = [
      { armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5', meterName: 'Standard_D2as_v5', retailPrice: 0.096, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
      { armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5 Spot', meterName: 'Standard_D2as_v5 Spot', retailPrice: 0.012, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
      // decoys the filter must skip: Windows, a reservation term, wrong unit
      { armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5', meterName: 'Standard_D2as_v5', retailPrice: 0.20, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series Windows', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
      { armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5', meterName: 'Standard_D2as_v5', retailPrice: 500, unitOfMeasure: '1 Year', type: 'Reservation', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
    ];
    expect(pickRate(items, 'Standard_D2as_v5', 'ondemand')).toEqual({ rate: 0.096, currency: 'USD' });
    expect(pickRate(items, 'Standard_D2as_v5', 'spot')).toEqual({ rate: 0.012, currency: 'USD' });
  });
});
