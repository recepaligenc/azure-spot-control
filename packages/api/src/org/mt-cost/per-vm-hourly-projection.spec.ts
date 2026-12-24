import { Logger } from '@nestjs/common';
import { perVmHourlyProjection, type HourlyRateSource, type PerVmCostFacts } from './per-vm-hourly-projection';

// Behavior-named tests (§2) for the SHARED per-VM hourly projection (design Decision A / codex fix 6). The crux is
// COST-HONESTY (DOMAIN §3): unknown → null NEVER $0; a PARTIAL idle component → rateStatus 'partial' + idleRatePerHr
// null (a partial disk+IP figure must never present as a complete idle rate); an asleep box's idle rate = disk + IP
// that keeps billing.

/** A rate source whose three legs are individually controllable (a value, null=unknown, or a thrown error). */
function rateSource(over: Partial<Record<'compute' | 'disk' | 'ip', { rate: number; currency: string } | null | 'throw'>> = {}): HourlyRateSource {
  const leg = (v: { rate: number; currency: string } | null | 'throw' | undefined, fallback: { rate: number; currency: string } | null) => async () => {
    const x = v === undefined ? fallback : v;
    if (x === 'throw') throw new Error('source failed');
    return x;
  };
  return {
    getHourlyRate: leg(over.compute, { rate: 0.4, currency: 'USD' }),
    getDiskMonthly: leg(over.disk, { rate: 14.6, currency: 'USD' }), // 14.6/mo ÷ 730 = $0.02/hr
    getPublicIpHourly: leg(over.ip, { rate: 0.005, currency: 'USD' }),
  };
}

const SYNCED: PerVmCostFacts = {
  size: 'Standard_F4s_v2', region: 'eastus', priority: 'spot',
  storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 128,
  dataDiskSku: null, dataDiskGiB: null, dataDiskMixedSku: null, hasStaticIp: false, // confirmed no IP → genuine $0
};

describe('perVmHourlyProjection — cost-honest per-VM $/hr (DOMAIN §3)', () => {
  it('OK: a fully-synced box reports compute $/hr + the disk(+IP) idle $/hr that keeps billing while asleep', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, hasStaticIp: true });
    expect(out.computeRatePerHr).toBe(0.4);
    // idle = disk ($14.6/mo ÷ 730 = $0.02/hr) + public IP ($0.005/hr) = $0.025/hr — the figure that bills while DOWN.
    expect(out.idleRatePerHr).toBeCloseTo(0.02 + 0.005, 5);
    expect(out.idleRatePerHr).toBeGreaterThan(0);
    expect(out.rateStatus).toBe('ok');
    expect(out.rateCurrency).toBe('USD');
    expect(out.rateAsOf).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('OK: a synced box with a managed disk + CONFIRMED no IP has a positive disk-only idle rate (IP = genuine $0)', async () => {
    const out = await perVmHourlyProjection(rateSource(), SYNCED); // hasStaticIp:false
    expect(out.idleRatePerHr).toBeCloseTo(0.02, 5); // disk only; the confirmed-no-IP $0 is NOT a gap
    expect(out.rateStatus).toBe('ok');
  });

  it('UNKNOWN compute → computeRatePerHr null, NEVER 0/"free"', async () => {
    const out = await perVmHourlyProjection(rateSource({ compute: null }), { ...SYNCED, hasStaticIp: true });
    expect(out.computeRatePerHr).toBeNull(); // unknown, not 0
    expect(out.idleRatePerHr).toBeGreaterThan(0); // idle is still whole
    expect(out.rateStatus).toBe('partial'); // compute missing → overall partial
  });

  it('PARTIAL (not synced): idleRatePerHr is null + rateStatus partial — NEVER a falsely-complete idle rate', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, storageSyncedAt: null });
    expect(out.idleRatePerHr).toBeNull(); // we DON'T know the disk/IP → null, never a partial/zero figure
    expect(out.rateStatus).toBe('partial');
    expect(out.computeRatePerHr).toBe(0.4); // compute can still be known
  });

  it('PARTIAL (hasStaticIp unknown): a synced box whose IP presence is unknown → idleRatePerHr null', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, hasStaticIp: null });
    expect(out.idleRatePerHr).toBeNull(); // don't assume $0 for an unknown IP
    expect(out.rateStatus).toBe('partial');
  });

  it('PARTIAL (a disk that SHOULD price came back null): idleRatePerHr null, never a half-figure', async () => {
    const out = await perVmHourlyProjection(rateSource({ disk: null }), SYNCED);
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('partial');
  });

  it('PARTIAL (an IP that exists but could not be priced): idleRatePerHr null', async () => {
    const out = await perVmHourlyProjection(rateSource({ ip: null }), { ...SYNCED, hasStaticIp: true });
    expect(out.idleRatePerHr).toBeNull(); // disk priced but IP couldn't → the WHOLE idle is partial
    expect(out.rateStatus).toBe('partial');
  });

  it('PARTIAL (mixed data-disk SKUs): the one representative SKU under-prices → idleRatePerHr null', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, dataDiskSku: 'Premium_LRS', dataDiskGiB: 256, dataDiskMixedSku: true });
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('partial');
  });

  it('PARTIAL (currency mismatch): a disk in a different currency than compute → idleRatePerHr null', async () => {
    const out = await perVmHourlyProjection(rateSource({ disk: { rate: 14.6, currency: 'EUR' } }), { ...SYNCED, hasStaticIp: true });
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('partial');
  });

  it('UNKNOWN: nothing priced and not synced → all null, rateStatus unknown (never $0)', async () => {
    const out = await perVmHourlyProjection(rateSource({ compute: null }), { ...SYNCED, storageSyncedAt: null });
    expect(out.computeRatePerHr).toBeNull();
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('unknown');
    expect(out.rateCurrency).toBeNull();
  });

  it('best-effort: a THROWING rate source degrades to null (never throws out, never $0)', async () => {
    const out = await perVmHourlyProjection(rateSource({ compute: 'throw', disk: 'throw', ip: 'throw' }), { ...SYNCED, hasStaticIp: true });
    expect(out.computeRatePerHr).toBeNull();
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('partial'); // synced-but-source-failed → partial (we know it SHOULD price, just couldn't)
  });

  it('on-demand pricing is requested for a non-spot VM (priority routing)', async () => {
    const getHourlyRate = jest.fn(async () => ({ rate: 1.2, currency: 'USD' }));
    const src: HourlyRateSource = { ...rateSource(), getHourlyRate };
    await perVmHourlyProjection(src, { ...SYNCED, priority: 'ondemand' });
    expect(getHourlyRate).toHaveBeenCalledWith('Standard_F4s_v2', 'eastus', 'ondemand');
  });

  // ── re-review MAJOR: one-sided disk metadata must NOT read as a complete $0 idle rate (cost-honesty leak) ──
  it('PARTIAL (one-sided OS disk: sku set, giB null): idleRatePerHr null + partial — NEVER a falsely-complete $0/ok', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, osDiskSku: 'Premium_LRS', osDiskGiB: null, hasStaticIp: false });
    expect(out.idleRatePerHr).toBeNull(); // we KNOW there's a disk but can't price it → null, not $0
    expect(out.rateStatus).toBe('partial'); // NOT 'ok' (the exact leak the re-review flagged)
    expect(out.computeRatePerHr).toBe(0.4); // compute can still be known
  });

  it('PARTIAL (one-sided OS disk: sku null, giB set): idleRatePerHr null + partial', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, osDiskSku: null, osDiskGiB: 128, hasStaticIp: false });
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('partial');
  });

  it('PARTIAL (one-sided DATA disk: sku set, giB null): idleRatePerHr null + partial (applies to data disks too)', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, dataDiskSku: 'Premium_LRS', dataDiskGiB: null, hasStaticIp: false });
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('partial');
  });

  it('PARTIAL (one-sided DATA disk: sku null, giB set): idleRatePerHr null + partial', async () => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, dataDiskSku: null, dataDiskGiB: 256, hasStaticIp: false });
    expect(out.idleRatePerHr).toBeNull();
    expect(out.rateStatus).toBe('partial');
  });

  it('GENUINE no-disk (both OS+data sku AND giB absent): a synced ephemeral-OS box → IP/compute determine the rate (not a gap)', async () => {
    // both disk halves absent on OS AND data → genuinely no managed disk → $0 disk contribution, NOT a partiality gap;
    // with a CONFIRMED-no IP the idle rate is a genuine $0 (synced + nothing billable) and the status is 'ok'.
    const out = await perVmHourlyProjection(rateSource(), {
      ...SYNCED, osDiskSku: null, osDiskGiB: null, dataDiskSku: null, dataDiskGiB: null, hasStaticIp: false,
    });
    expect(out.idleRatePerHr).toBe(0); // genuine $0 (ephemeral OS, no data disk, confirmed no IP) — honest, not a gap
    expect(out.rateStatus).toBe('ok');
    expect(out.computeRatePerHr).toBe(0.4);
  });

  it('GENUINE no-disk + a billable IP: idle = the IP $/hr alone (no false disk gap)', async () => {
    const out = await perVmHourlyProjection(rateSource(), {
      ...SYNCED, osDiskSku: null, osDiskGiB: null, dataDiskSku: null, dataDiskGiB: null, hasStaticIp: true,
    });
    expect(out.idleRatePerHr).toBeCloseTo(0.005, 5); // IP only — the no-disk box still bills for its public IP
    expect(out.rateStatus).toBe('ok');
  });
});

describe('an untrustworthy data-disk figure is NOT a confident idle rate (review 2026-08-30)', () => {
  /**
   * THE DEFECT THIS LOCKS OUT. `syncStorage` wrote the markers and this consumer ignored them, so a VM whose data
   * disks span tiers still produced a complete-looking `idleRatePerHr` — the same silent-completeness defect the
   * markers exist to end, one layer up. And the direction is not fixed: pricing every disk at the FIRST one's tier
   * can under- OR over-state the bill depending on which disk came first, so the honest answer is no number.
   */
  it.each([
    ['data disks spanning tiers', { dataDiskMixedSku: true }],
    ['a tier we could not read', { dataDiskTierUnknown: true }],
    ['a size we could not read', { dataDiskSizeUnknown: true }],
  ])('%s makes the idle rate null rather than confident', async (_l, flags) => {
    const out = await perVmHourlyProjection(rateSource(), { ...SYNCED, hasStaticIp: false, ...flags });
    expect(out.idleRatePerHr).toBeNull();
  });

  it('a fully readable VM still gets its idle rate — the guard must not blank healthy data', async () => {
    const out = await perVmHourlyProjection(rateSource(), {
      ...SYNCED, hasStaticIp: false, dataDiskMixedSku: false, dataDiskTierUnknown: false, dataDiskSizeUnknown: false,
    });
    expect(out.idleRatePerHr).not.toBeNull();
  });
});

describe('a box whose priority cannot be read is not priced as a guess (2026-09-19)', () => {
  it('unreadable priority → no compute rate (shown as —), and the rate source is never asked', async () => {
    let asked = false;
    const src = { ...rateSource(), getHourlyRate: async () => { asked = true; return { rate: 0.4, currency: 'USD' }; } };
    const out = await perVmHourlyProjection(src, { ...SYNCED, priority: 'unknown' });
    expect(out.computeRatePerHr).toBeNull();
    expect(asked).toBe(false);
  });
  it('an ABSENT priority is the spot era and is priced as spot — the legacy rows do not regress', async () => {
    let askedFor: string | null = null;
    const src = { ...rateSource(), getHourlyRate: async (_s: string, _r: string, p: 'spot' | 'ondemand') => { askedFor = p; return { rate: 0.1, currency: 'USD' }; } };
    await perVmHourlyProjection(src, { ...SYNCED, priority: undefined as unknown as string });
    expect(askedFor).toBe('spot');
  });
});

describe('LIVE-F3 round 6 (R6-01) through the consumer: an unreadable price row never becomes an "ok" compute rate', () => {
  afterEach(() => jest.restoreAllMocks());
  it('the real price reader fed a VM row with no skuName → an on-demand box gets no compute rate, and the projection does not say ok', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { RetailPricesService } = require('../../pricing/retail-prices.service') as typeof import('../../pricing/retail-prices.service');
    const row = { armSkuName: 'Standard_F4s_v2', skuName: null, retailPrice: 0.018, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines FSv2 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [row] }) } as Response);
    // An ON-DEMAND box: the case round 6 reproduced — a null skuName read as "not Spot", so the row was its regular rate.
    const out = await perVmHourlyProjection(new RetailPricesService(), { ...SYNCED, priority: 'on-demand' });
    expect(out.computeRatePerHr).toBeNull();
    expect(out.rateStatus).not.toBe('ok');
  });
});

describe('LIVE-F3 round 7 (R7-04) through the consumer: a huge price never becomes an "ok" Infinity', () => {
  afterEach(() => jest.restoreAllMocks());
  it('the real price reader fed a 1e308 price → no compute rate, not ok', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { RetailPricesService } = require('../../pricing/retail-prices.service') as typeof import('../../pricing/retail-prices.service');
    const row = { armSkuName: 'Standard_F4s_v2', skuName: 'F4s v2', meterName: 'F4s v2', retailPrice: 1e308, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines FSv2 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [row] }) } as Response);
    const out = await perVmHourlyProjection(new RetailPricesService(), { ...SYNCED, priority: 'on-demand' });
    expect(out.computeRatePerHr).toBeNull();
    expect(out.rateStatus).not.toBe('ok');
  });
});

describe('LIVE-F10c: a rate-source rejection is logged, not swallowed (review 2026-10-23-stale-price#R5-N1)', () => {
  afterEach(() => jest.restoreAllMocks());
  // Each test throws its OWN text: the reporter holds a repeat of the same text back for 10 minutes (F10c-02).
  const failing = (text: string): HourlyRateSource => {
    const fail = async () => { throw new Error(text); };
    return { getHourlyRate: fail, getDiskMonthly: fail, getPublicIpHourly: fail };
  };

  it('each rejected component is reported as an error and still reads unknown', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const out = await perVmHourlyProjection(failing('price bug A'), { ...SYNCED, hasStaticIp: true });
    expect(out.computeRatePerHr).toBeNull();
    const lines = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith('compute price lookup failed') && l.includes('price bug A'))).toBe(true);
    expect(lines.some((l) => l.startsWith('disk price lookup failed'))).toBe(true);
    expect(lines.some((l) => l.startsWith('public IP price lookup failed'))).toBe(true);
  });

  it('the same failure on many boxes is logged once per 10 minutes, then with the count held back (F10c-02)', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const source = failing('price bug B');
    const computeLines = () => errorSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('compute') && l.includes('price bug B'));
    for (let i = 0; i < 50; i += 1) await perVmHourlyProjection(source, { ...SYNCED, hasStaticIp: true });
    expect(computeLines()).toHaveLength(1);
    clock += 11 * 60 * 1000;
    await perVmHourlyProjection(source, { ...SYNCED, hasStaticIp: true });
    expect(computeLines()).toHaveLength(2);
    expect(computeLines()[1]).toContain('(49 more like it in the previous 10 minutes)');
  });
});
