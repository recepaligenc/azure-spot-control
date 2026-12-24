import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickRate, pickDiskMonthly, diskTierMeter, pickIpHourly, normalizeRegion, RetailPricesService } from './retail-prices.service';

const ITEMS = [
  { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2s_v5', skuName: 'Standard_D2s_v5 Spot', meterName: 'Standard_D2s_v5 Spot', retailPrice: 0.039687, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dsv5 Series Windows', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
  { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2s_v5', skuName: 'Standard_D2s_v5', meterName: 'Standard_D2s_v5', retailPrice: 0.096, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dsv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
  { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2s_v5', skuName: 'Standard_D2s_v5', meterName: 'Standard_D2s_v5', retailPrice: 519, unitOfMeasure: '1 Hour', type: 'Reservation', productName: 'Virtual Machines Dsv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
  { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2s_v5', skuName: 'Standard_D2s_v5 Spot', meterName: 'Standard_D2s_v5 Spot', retailPrice: 0.020266, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dsv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
  { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2s_v5', skuName: 'Standard_D2s_v5 Low Priority', meterName: 'Standard_D2s_v5 Low Priority', retailPrice: 0.0192, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dsv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
  { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2s_v5', skuName: 'Standard_D2s_v5', meterName: 'Standard_D2s_v5', retailPrice: 0.188, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dsv5 Series Windows', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
];

const realFetch = global.fetch;

describe('pickRate', () => {
  it('picks the Linux on-demand rate (not Windows, not reservation)', () => {
    expect(pickRate(ITEMS, 'Standard_D2s_v5', 'ondemand')).toEqual({ rate: 0.096, currency: 'USD' });
  });
  it('picks the Linux spot rate (not Windows spot)', () => {
    expect(pickRate(ITEMS, 'Standard_D2s_v5', 'spot')).toEqual({ rate: 0.020266, currency: 'USD' });
  });
  it('returns null when no match', () => {
    expect(pickRate([], 'Standard_D2s_v5', 'spot')).toBeNull();
  });
  it('picks the on-demand rate for a series whose Retail skuName drops the "Standard_" prefix (B-series/Fsv2)', () => {
    // Azure Retail reports B-series/Fsv2 skuName WITHOUT the ARM prefix — armSkuName is the reliable key.
    const bItems = [
      { armSkuName: 'Standard_B2s', skuName: 'B2s', meterName: 'B2s', retailPrice: 0.0416, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines BS Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
      { armSkuName: 'Standard_B2s', skuName: 'B2s', meterName: 'B2s', retailPrice: 998, unitOfMeasure: '1 Hour', type: 'Reservation', productName: 'Virtual Machines BS Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
      { armSkuName: 'Standard_B2s', skuName: 'B2s', meterName: 'B2s', retailPrice: 0.083, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines BS Series Windows', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
    ];
    expect(pickRate(bItems, 'Standard_B2s', 'ondemand')).toEqual({ rate: 0.0416, currency: 'USD' });
    // B-series is not spot-capable → no " Spot" meter → spot is null, honestly (never a fabricated rate)
    expect(pickRate(bItems, 'Standard_B2s', 'spot')).toBeNull();
  });
});

describe('pickDiskMonthly', () => {
  const flatTier = { armSkuName: '', skuName: 'P10 LRS', meterName: 'P10 LRS Disk', retailPrice: 19.71, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };

  it('a tiered disk is priced at its tier meter: 65..128 GiB Premium_LRS is a P10, a flat monthly price', () => {
    expect(pickDiskMonthly([flatTier], 128, 'Premium_LRS')).toEqual({ rate: 19.71, currency: 'USD' });
    expect(pickDiskMonthly([flatTier], 65, 'Premium_LRS')).toEqual({ rate: 19.71, currency: 'USD' });
  });
  it('a different tier is not borrowed: 64 GiB is a P6, so a list holding only the P10 meter → null, never 19.71', () => {
    expect(pickDiskMonthly([flatTier], 64, 'Premium_LRS')).toBeNull();
  });
  it('a per-GiB meter never prices a tiered disk (the old rate × GiB path is gone)', () => {
    const perGiB = { ...flatTier, skuName: 'Standard SSD', meterName: 'E10 LRS Disk', unitOfMeasure: '1 GB/Month' };
    expect(pickDiskMonthly([perGiB], 128, 'StandardSSD_LRS')).toBeNull();
  });
  it('skips reservations and non-monthly meters that carry the tier name', () => {
    const reservation = { ...flatTier, type: 'Reservation' };
    const hourly = { ...flatTier, unitOfMeasure: '1 Hour' };
    expect(pickDiskMonthly([reservation, hourly], 128, 'Premium_LRS')).toBeNull();
  });
  it('returns null when there is no disk meter', () => {
    expect(pickDiskMonthly([], 128, 'Premium_LRS')).toBeNull();
  });
  it('skips snapshot meters that share the Storage product (live name "LRS Snapshots", 2026-10-23)', () => {
    const snapshot = { ...flatTier, skuName: 'Snapshots LRS', meterName: 'LRS Snapshots', unitOfMeasure: '1 GB/Month', retailPrice: 0.132 };
    expect(pickDiskMonthly([snapshot], 128, 'Premium_LRS')).toBeNull();
  });
  it('a "… Disk Mount" fee listed BEFORE the tier meter is not the disk price', () => {
    const mount = { ...flatTier, skuName: 'E1 LRS', meterName: 'E1 LRS Disk Mount', retailPrice: 0.03, productName: 'Standard SSD Managed Disks' };
    const disk = { ...mount, meterName: 'E1 LRS Disk', retailPrice: 0.3 };
    expect(pickDiskMonthly([mount, disk], 4, 'StandardSSD_LRS')).toEqual({ rate: 0.3, currency: 'USD' });
    expect(pickDiskMonthly([mount], 4, 'StandardSSD_LRS')).toBeNull();
  });
  it('a disk type that is not tiered (Premium SSD v2, Ultra, unknown) → null, never a figure', () => {
    expect(pickDiskMonthly([flatTier], 128, 'PremiumV2_LRS')).toBeNull();
    expect(pickDiskMonthly([flatTier], 128, 'UltraSSD_LRS')).toBeNull();
    expect(pickDiskMonthly([flatTier], 128, 'Foo_LRS')).toBeNull();
  });
});

describe('diskTierMeter (size → the tier that bills it)', () => {
  it('rounds UP to the smallest tier at least as large as the disk', () => {
    expect(diskTierMeter('Premium_LRS', 1)).toBe('P1 LRS Disk');
    expect(diskTierMeter('Premium_LRS', 4)).toBe('P1 LRS Disk');
    expect(diskTierMeter('Premium_LRS', 5)).toBe('P2 LRS Disk');
    expect(diskTierMeter('Premium_LRS', 32)).toBe('P4 LRS Disk');
    expect(diskTierMeter('Premium_LRS', 33)).toBe('P6 LRS Disk');
    expect(diskTierMeter('Premium_LRS', 1024)).toBe('P30 LRS Disk');
    expect(diskTierMeter('Premium_LRS', 32767)).toBe('P80 LRS Disk');
  });
  it('names the tier letter and redundancy of the SKU', () => {
    expect(diskTierMeter('Premium_ZRS', 32)).toBe('P4 ZRS Disk');
    expect(diskTierMeter('StandardSSD_LRS', 512)).toBe('E20 LRS Disk');
    expect(diskTierMeter('StandardSSD_ZRS', 512)).toBe('E20 ZRS Disk');
    expect(diskTierMeter('Standard_LRS', 512)).toBe('S20 LRS Disk');
  });
  it('Standard HDD starts at S4: a 1..32 GiB HDD bills as an S4', () => {
    expect(diskTierMeter('Standard_LRS', 1)).toBe('S4 LRS Disk');
    expect(diskTierMeter('Standard_LRS', 32)).toBe('S4 LRS Disk');
    expect(diskTierMeter('Standard_LRS', 33)).toBe('S6 LRS Disk');
  });
  it('null beyond the largest tier, for a non-positive or non-finite size, and for a disk type that is not tiered', () => {
    expect(diskTierMeter('Premium_LRS', 32768)).toBeNull();
    expect(diskTierMeter('Premium_LRS', Infinity)).toBeNull();
    expect(diskTierMeter('Premium_LRS', NaN)).toBeNull();
    expect(diskTierMeter('Premium_LRS', 0)).toBeNull();
    expect(diskTierMeter('Premium_LRS', -1)).toBeNull();
    expect(diskTierMeter('PremiumV2_LRS', 32)).toBeNull();
    expect(diskTierMeter('UltraSSD_LRS', 32)).toBeNull();
    expect(diskTierMeter('Standard_ZRS', 32)).toBeNull(); // Azure has no Standard HDD ZRS
    expect(diskTierMeter('', 32)).toBeNull();
  });
});

describe('pickIpHourly', () => {
  const standardIp = { armSkuName: '', skuName: 'Standard', meterName: 'Standard IPv4 Static Public IP', retailPrice: 0.005, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'IP Addresses', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  it('picks the Standard static IPv4 hourly rate by its exact meter', () => {
    expect(pickIpHourly([standardIp])).toEqual({ rate: 0.005, currency: 'USD' });
  });
  it('skips the Basic IP, the DevTest twin and non-hourly meters', () => {
    const basic = { ...standardIp, skuName: 'Basic', meterName: 'Basic IPv4 Static Public IP', retailPrice: 0.0036 };
    const devTest = { ...standardIp, type: 'DevTestConsumption' };
    const monthly = { ...standardIp, unitOfMeasure: '1/Month' };
    expect(pickIpHourly([basic, devTest, monthly])).toBeNull();
  });
  it('the same meter at two different prices is ambiguous → null', () => {
    expect(pickIpHourly([standardIp, { ...standardIp, retailPrice: 0.006 }])).toBeNull();
    expect(pickIpHourly([standardIp, { ...standardIp }])).toEqual({ rate: 0.005, currency: 'USD' }); // a duplicate that agrees is fine
  });
  it('returns null when there is no IP meter', () => {
    expect(pickIpHourly([])).toBeNull();
  });
});

describe('normalizeRegion', () => {
  it('maps display names to arm region names', () => {
    expect(normalizeRegion('East US')).toBe('eastus');
    expect(normalizeRegion('East US 2')).toBe('eastus2');
    expect(normalizeRegion('eastus')).toBe('eastus');
    expect(normalizeRegion('West Europe')).toBe('westeurope');
  });
});

describe('RetailPricesService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('blocks an injection-shaped sku before any fetch (sku is not normalized)', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [] }) } as Response);
    expect(await svc.getHourlyRate("X' or '1=1", 'eastus', 'spot')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lets a hyphenated constrained-vCPU sku through the guard (Standard_E4-2s_v3 is a real Azure size, not injection)', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [] }) } as Response);
    await svc.getHourlyRate('Standard_E4-2s_v3', 'eastus', 'spot');
    expect(fetchSpy).toHaveBeenCalled();
    expect(decodeURIComponent(String(fetchSpy.mock.calls[0][0]))).toContain("armSkuName eq 'Standard_E4-2s_v3'");
  });

  it('sanitizes a malformed region (no injection reaches the query)', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [] }) } as Response);
    await svc.getHourlyRate('Standard_D2s_v5', "eastus' or '1", 'spot');
    const url = String(fetchSpy.mock.calls[0][0]);
    expect(url).not.toContain("'%20or%20'"); // the quotes/space were stripped by normalizeRegion
    expect(decodeURIComponent(url)).toContain("armRegionName eq 'eastusor1'");
  });

  it('fetches, parses and caches a rate', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ Items: ITEMS }) } as Response);

    const r1 = await svc.getHourlyRate('Standard_D2s_v5', 'East US', 'spot');
    expect(r1).toEqual({ rate: 0.020266, currency: 'USD' });
    const r2 = await svc.getHourlyRate('Standard_D2s_v5', 'East US', 'spot');
    expect(r2).toEqual(r1);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // second served from cache
  });

  it('returns null on fetch failure (and does not throw)', async () => {
    const svc = new RetailPricesService();
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network'));
    expect(await svc.getHourlyRate('Standard_F8as_v7', 'eastus', 'spot')).toBeNull();
  });

  // Three Premium tiers (live eastus prices, 2026-10-23) for the caching tests: each SIZE resolves to its own tier.
  const tier = (meterName: string, retailPrice: number) =>
    ({ armRegionName: 'eastus', serviceName: 'Storage', armSkuName: '', skuName: meterName.replace(/ Disk$/, ''), meterName, retailPrice, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' });
  const PREMIUM_TIERS = [tier('P6 LRS Disk', 10.207), tier('P10 LRS Disk', 19.71), tier('P20 LRS Disk', 73.22)];

  it('getDiskMonthly caches the Storage ITEMS by sku/region — many disk SIZES share ONE fetch (no per-GiB amplification)', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: PREMIUM_TIERS }) } as Response);
    // three DIFFERENT sizes, same sku+region → one external fetch, each priced locally at its own tier
    expect(await svc.getDiskMonthly('Premium_LRS', 64, 'eastus')).toEqual({ rate: 10.207, currency: 'USD' });
    expect(await svc.getDiskMonthly('Premium_LRS', 128, 'eastus')).toEqual({ rate: 19.71, currency: 'USD' });
    expect(await svc.getDiskMonthly('Premium_LRS', 512, 'eastus')).toEqual({ rate: 73.22, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('CONCURRENT cold-cache disk requests for one sku/region collapse onto a SINGLE fetch (no overlap amplification)', async () => {
    const svc = new RetailPricesService();
    // a fetch that only resolves after all three callers are already awaiting → proves in-flight de-dup, not just steady-state cache
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => { await gate; return { ok: true, json: async () => ({ Items: PREMIUM_TIERS }) } as Response; });
    const all = Promise.all([64, 128, 512].map((g) => svc.getDiskMonthly('Premium_LRS', g, 'eastus')));
    release();
    const [a, b, c] = await all;
    expect(a).toEqual({ rate: 10.207, currency: 'USD' });
    expect(b).toEqual({ rate: 19.71, currency: 'USD' });
    expect(c).toEqual({ rate: 73.22, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(1); // three overlapping callers, ONE external request
  });

  it('the Storage list is read to its END: NextPageLink is followed and the query carries no $top', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [tier('P1 LRS Disk', 0.6)], NextPageLink: 'https://prices.azure.com/api/retail/prices?page=2' }) } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [tier('P4 LRS Disk', 5.2795)], NextPageLink: null }) } as Response);
    expect(await svc.getDiskMonthly('Premium_LRS', 32, 'eastus')).toEqual({ rate: 5.2795, currency: 'USD' }); // P4 is on page 2
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0][0])).not.toMatch(/\$top/i);
    expect(String(fetchSpy.mock.calls[1][0])).toBe('https://prices.azure.com/api/retail/prices?page=2');
  });

  it('a list that never ends is an ERROR after 10 pages → null ("—"), never a price picked from a partial list', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () =>
      ({ ok: true, json: async () => ({ Items: [tier('P4 LRS Disk', 5.2795)], NextPageLink: 'https://prices.azure.com/api/retail/prices?again' }) } as Response));
    expect(await svc.getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });

  it('a disk type with no price product is refused before any fetch', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: PREMIUM_TIERS }) } as Response);
    expect(await svc.getDiskMonthly('Foo_LRS', 64, 'eastus')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('regionVmRates (region-bulk VM price map — the size-list source)', () => {
  afterEach(() => { global.fetch = realFetch; }); // put the real fetch back, so later blocks can spy on it
  const item = (armSkuName: string, skuName: string, retailPrice: number, type = 'Consumption', productName = 'Virtual Machines Dasv5 Series') =>
    ({ armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName, skuName, meterName: skuName, retailPrice, unitOfMeasure: '1 Hour', type, productName, currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' });

  it('paginates (follows NextPageLink) + groups spot/on-demand by armSkuName; excludes Windows/Low-Priority/Reservation', async () => {
    const page1 = { Items: [
      item('Standard_D2as_v5', 'Standard_D2as_v5', 0.086),
      item('Standard_D2as_v5', 'Standard_D2as_v5 Spot', 0.018),
      item('Standard_D2as_v5', 'Standard_D2as_v5', 0.18, 'Consumption', 'Virtual Machines Dasv5 Series Windows'), // Windows → excluded
      item('Standard_D2as_v5', 'Standard_D2as_v5 Low Priority', 0.017), // Low-Priority → excluded
    ], NextPageLink: 'https://prices.azure.com:443/api/retail/prices?$skip=1000' }; // the live link shape names the port
    const page2 = { Items: [
      item('Standard_B2s', 'B2s', 0.041, 'Consumption', 'Virtual Machines BS Series'), // B-series skuName drops the prefix — armSkuName is the key
      item('Standard_B2s', 'B2s', 900, 'Reservation'), // Reservation → excluded
    ], NextPageLink: null };
    const fetchMock = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => page1 }).mockResolvedValueOnce({ ok: true, json: async () => page2 });
    (global as { fetch: unknown }).fetch = fetchMock;
    const map = await new RetailPricesService().regionVmRates('East US');
    expect(map.get('Standard_D2as_v5')).toEqual({ spot: 0.018, ondemand: 0.086, currency: 'USD' });
    expect(map.get('Standard_B2s')).toEqual({ spot: null, ondemand: 0.041, currency: 'USD' }); // non-spot → spot null (—, never $0)
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a fetch failure → an EMPTY map (best-effort; callers then show —, never a fabricated $0)', async () => {
    (global as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 });
    expect((await new RetailPricesService().regionVmRates('eastus')).size).toBe(0);
  });
});

describe('regionVmRatesCached (NON-blocking accessor — never stalls a request path)', () => {
  afterEach(() => { global.fetch = realFetch; }); // put the real fetch back, so later blocks can spy on it
  it('COLD cache → returns null immediately (and warms in the background), so the caller falls back fast', async () => {
    let resolveFetch: (v: unknown) => void = () => {};
    const slow = new Promise((r) => { resolveFetch = r; }); // a fetch that never resolves during the test = a slow bulk
    (global as { fetch: unknown }).fetch = jest.fn().mockReturnValue(slow);
    const svc = new RetailPricesService();
    expect(svc.regionVmRatesCached('eastus')).toBeNull(); // NON-blocking: returns synchronously, never awaits the slow fetch
    resolveFetch({ ok: true, json: async () => ({ Items: [], NextPageLink: null }) });
  });
  it('WARM cache → returns the cached map', async () => {
    (global as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ Items: [
      { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5', meterName: 'Standard_D2as_v5', retailPrice: 0.086, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Dasv5', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' },
    ], NextPageLink: null }) });
    const svc = new RetailPricesService();
    await svc.regionVmRates('eastus'); // warm it
    const map = svc.regionVmRatesCached('eastus');
    expect(map?.get('Standard_D2as_v5')).toEqual({ spot: null, ondemand: 0.086, currency: 'USD' });
  });
});

// LIVE-F3 (2026-10-23): the price of a tiered managed disk is the price of ITS tier. The fixture is a trimmed copy of the
// live eastus Storage price list, in the live order — where the first "monthly disk" meter is a P40 shared-disk MOUNT fee.
const liveStorage = JSON.parse(readFileSync(join(__dirname, '__fixtures__', 'retail-storage-eastus-2026-10-23.json'), 'utf8')) as Record<'premium' | 'standardSsd' | 'standardHdd' | 'premiumV2' | 'publicIp' | 'publicIpBroad' | 'publicIpOldFilter', unknown[]>;

describe('LIVE-F3: a tiered disk is priced at its own tier (live eastus price list, 2026-10-23)', () => {
  const priceOf = async (items: unknown[], sku: string, giB: number) => {
    const svc = new RetailPricesService();
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: items }) } as Response);
    return svc.getDiskMonthly(sku, giB, 'eastus');
  };
  afterEach(() => jest.restoreAllMocks());

  it('a 32 GiB Premium_LRS disk is a P4 at 5.2795/month — not the P40 mount fee (13.14) that comes first in the list', async () => {
    expect(await priceOf(liveStorage.premium, 'Premium_LRS', 32)).toEqual({ rate: 5.2795, currency: 'USD' });
  });
  it('one GiB more is the next tier: 33 GiB → P6 at 10.207', async () => {
    expect(await priceOf(liveStorage.premium, 'Premium_LRS', 33)).toEqual({ rate: 10.207, currency: 'USD' });
  });
  it('the smallest and the largest tier: 1 GiB → P1 at 0.6; 32767 GiB → P80 at 3604.11, not a Reservation row of the same name', async () => {
    expect(await priceOf(liveStorage.premium, 'Premium_LRS', 1)).toEqual({ rate: 0.6, currency: 'USD' });
    expect(await priceOf(liveStorage.premium, 'Premium_LRS', 32767)).toEqual({ rate: 3604.11, currency: 'USD' });
  });
  it('a size beyond the largest tier is unknown: 32768 GiB → null', async () => {
    expect(await priceOf(liveStorage.premium, 'Premium_LRS', 32768)).toBeNull();
  });
  it('zone-redundant Premium is priced at its ZRS meter: 32 GiB Premium_ZRS → 7.919', async () => {
    expect(await priceOf(liveStorage.premium, 'Premium_ZRS', 32)).toEqual({ rate: 7.919, currency: 'USD' });
  });
  it('Standard SSD: 32 GiB → E4 at 2.4 (LRS) and 3.6 (ZRS)', async () => {
    expect(await priceOf(liveStorage.standardSsd, 'StandardSSD_LRS', 32)).toEqual({ rate: 2.4, currency: 'USD' });
    expect(await priceOf(liveStorage.standardSsd, 'StandardSSD_ZRS', 32)).toEqual({ rate: 3.6, currency: 'USD' });
  });
  it('Standard HDD: a 10 GiB disk bills as an S4 at 1.536', async () => {
    expect(await priceOf(liveStorage.standardHdd, 'Standard_LRS', 10)).toEqual({ rate: 1.536, currency: 'USD' });
  });
  it('Premium SSD v2 bills per GiB-hour plus IOPS and throughput → unknown (null), never a capacity-only figure', async () => {
    expect(await priceOf(liveStorage.premiumV2, 'PremiumV2_LRS', 32)).toBeNull();
  });
});

describe('LIVE-F3 review (2026-10-23): the price reader refuses what it cannot price, before asking the network', () => {
  afterEach(() => jest.restoreAllMocks());
  const okFetch = (items: unknown[]) =>
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: items }) } as Response);

  it.each([["X' or '1=1"], ['constructor'], ['__proto__'], ['toString'], [''], ['PremiumV2_LRS'], ['UltraSSD_LRS']])(
    'SKU %j → null with no fetch (not tiered, not a SKU, or an inherited object key)', async (sku) => {
      const fetchSpy = okFetch(liveStorage.premium);
      expect(await new RetailPricesService().getDiskMonthly(sku, 32, 'eastus')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

  it.each([[Number.NaN], [Infinity], [-Infinity], [0], [-1], [32768]])('size %p GiB → null with no fetch', async (giB) => {
    const fetchSpy = okFetch(liveStorage.premium);
    expect(await new RetailPricesService().getDiskMonthly('Premium_LRS', giB, 'eastus')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('SKU casing does not matter: ARM\'s "premium_lrs" is the same disk as "Premium_LRS"', async () => {
    okFetch(liveStorage.premium);
    expect(await new RetailPricesService().getDiskMonthly('premium_lrs', 32, 'eastus')).toEqual({ rate: 5.2795, currency: 'USD' });
  });

  it('Premium_LRS and Premium_ZRS read the same product list → ONE fetch for both', async () => {
    const fetchSpy = okFetch(liveStorage.premium);
    const svc = new RetailPricesService();
    expect(await svc.getDiskMonthly('Premium_LRS', 32, 'eastus')).toEqual({ rate: 5.2795, currency: 'USD' });
    expect(await svc.getDiskMonthly('Premium_ZRS', 32, 'eastus')).toEqual({ rate: 7.919, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('a next-page link to another host is an error → null, and that host is never fetched', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      { ok: true, json: async () => ({ Items: liveStorage.premium, NextPageLink: 'https://evil.example/api/retail/prices?$skip=1000' }) } as Response);
    expect(await new RetailPricesService().getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('the bulk VM price map stops at a next-page link to another host too (empty map, "—", never that host)', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      { ok: true, json: async () => ({ Items: [], NextPageLink: 'http://prices.azure.com/api/retail/prices?$skip=1000' }) } as Response); // plain http
    expect((await new RetailPricesService().regionVmRates('eastus')).size).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('a list that is still paging after 20 s in all is an error → null, not 10 pages × 8 s', async () => {
    let clock = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      clock += 15_000; // each page takes 15 s
      return { ok: true, json: async () => ({ Items: [], NextPageLink: 'https://prices.azure.com:443/api/retail/prices?$skip=1000' }) } as Response;
    });
    expect(await new RetailPricesService().getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2); // page 2 ends at 30 s; page 3 is never asked for
  });

  it('the same tier meter at two different prices is ambiguous → null; a Reservation row listed first is not the price', () => {
    const p4 = { armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    expect(pickDiskMonthly([p4, { ...p4, retailPrice: 6 }], 32, 'Premium_LRS')).toBeNull();
    expect(pickDiskMonthly([{ ...p4, type: 'Reservation', retailPrice: 60 }, p4], 32, 'Premium_LRS')).toEqual({ rate: 5.2795, currency: 'USD' });
  });

  // Azure's documented size of each tier, typed again here rather than read from the code's own table.
  const AZURE_TIER_GIB: Array<[number, number]> = [[1, 4], [2, 8], [3, 16], [4, 32], [6, 64], [10, 128], [15, 256], [20, 512], [30, 1024], [40, 2048], [50, 4096], [60, 8192], [70, 16384], [80, 32767]];
  it.each(AZURE_TIER_GIB)('tier %i holds exactly up to %i GiB, for P, E and S', (n, size) => {
    for (const [sku, letter] of [['Premium_LRS', 'P'], ['StandardSSD_LRS', 'E'], ['Standard_LRS', 'S']] as const) {
      if (letter === 'S' && n < 4) continue; // Standard HDD starts at S4
      expect(diskTierMeter(sku, size)).toBe(`${letter}${n} LRS Disk`);
      const next = AZURE_TIER_GIB.find(([m]) => m > n);
      expect(diskTierMeter(sku, size + 1)).toBe(next ? `${letter}${next[0]} LRS Disk` : null);
    }
  });
});

describe('LIVE-F3 review (2026-10-23): the public IP is priced from the row a box\'s IP actually bills as', () => {
  afterEach(() => jest.restoreAllMocks());

  it('the live eastus answer to the EXACT IP query → Standard IPv4 Static Public IP at 0.005/hour', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: liveStorage.publicIp }) } as Response);
    expect(await new RetailPricesService().getPublicIpHourly('eastus')).toEqual({ rate: 0.005, currency: 'USD' });
    expect(decodeURIComponent(String(fetchSpy.mock.calls[0][0]))).toContain("productName eq 'IP Addresses'");
  });

  it('the one row the OLD filter returned is a Public IP Prefix price → null, which is why the IP read as unknown live', () => {
    expect(pickIpHourly(liveStorage.publicIpOldFilter as Parameters<typeof pickIpHourly>[0])).toBeNull();
  });
});

describe('LIVE-F3 round 5 (R5-01): a price row from outside the process is validated before it becomes a number', () => {
  afterEach(() => jest.restoreAllMocks());
  const p4 = { armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const ip = { armSkuName: '', skuName: 'Standard', meterName: 'Standard IPv4 Static Public IP', retailPrice: 0.005, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'IP Addresses', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const vm = { armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5 Spot', meterName: 'Standard_D2as_v5 Spot', retailPrice: 0.018, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  type Row = Parameters<typeof pickDiskMonthly>[0][number];
  const as = (rows: unknown[]) => rows as Row[];

  it.each([[null], [undefined], ['5.2795'], [Number.NaN], [Infinity], [-1]])('a matching disk row priced %p → null, never a $0 or a string', (price) => {
    expect(pickDiskMonthly(as([{ ...p4, retailPrice: price }]), 32, 'Premium_LRS')).toBeNull();
    expect(pickIpHourly(as([{ ...ip, retailPrice: price }]))).toBeNull();
    expect(pickRate(as([{ ...vm, retailPrice: price }]), 'Standard_D2as_v5', 'spot')).toBeNull();
  });

  it('an invalid row beside a VALID duplicate → null: it does not disappear behind the valid one', () => {
    expect(pickDiskMonthly(as([p4, { ...p4, retailPrice: null }]), 32, 'Premium_LRS')).toBeNull();
    expect(pickIpHourly(as([{ ...ip, retailPrice: null }, ip]))).toBeNull();
    expect(pickRate(as([vm, { ...vm, retailPrice: null }]), 'Standard_D2as_v5', 'spot')).toBeNull();
  });

  it('a genuine price of 0 is a price (a free meter is a real answer)', () => {
    expect(pickDiskMonthly(as([{ ...p4, retailPrice: 0 }]), 32, 'Premium_LRS')).toEqual({ rate: 0, currency: 'USD' });
  });

  it('a row that does not say its currency is not assumed to be USD → null', () => {
    expect(pickDiskMonthly(as([{ ...p4, currencyCode: '' }]), 32, 'Premium_LRS')).toBeNull();
    expect(pickIpHourly(as([{ ...ip, currencyCode: undefined }]))).toBeNull();
    expect(pickRate(as([{ ...vm, currencyCode: null }]), 'Standard_D2as_v5', 'spot')).toBeNull();
  });

  it('null rows and rows with non-string fields do not throw — and since round 7 one of them makes the whole list unusable', () => {
    const junk = as([null, 7, 'x', { ...p4, unitOfMeasure: 1 }, { ...p4, meterName: 42 }]);
    expect(() => pickDiskMonthly(junk, 32, 'Premium_LRS')).not.toThrow();
    expect(pickDiskMonthly(junk, 32, 'Premium_LRS')).toBeNull();
    expect(pickDiskMonthly(as([null, p4]), 32, 'Premium_LRS')).toBeNull(); // R7-05: an unreadable row is never skipped
    expect(() => pickIpHourly(junk)).not.toThrow();
    expect(() => pickRate(junk, 'Standard_D2as_v5', 'spot')).not.toThrow();
  });

  it('getDiskMonthly over a price list whose matching row has no price → null (the consumer then marks the gap)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [{ ...p4, retailPrice: null }] }) } as Response);
    expect(await new RetailPricesService().getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
  });

  it('a price list whose Items is not a list is an error → null', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: { p4 } }) } as Response);
    expect(await new RetailPricesService().getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
  });

  it('the bulk VM map: an invalid price makes the region\'s whole map unusable (round 7: one reading for the whole list)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [
      { ...vm, retailPrice: null }, vm, // two spot rows, the INVALID one first (a lowest-price rule would then keep 0.018) → spot unknown
      { ...vm, skuName: 'Standard_D2as_v5', retailPrice: 0.086 }, // on-demand, valid
      null, { ...vm, armSkuName: 'Standard_B2s', skuName: 'B2s', retailPrice: 0.041 },
    ], NextPageLink: null }) } as Response);
    const map = await new RetailPricesService().regionVmRates('eastus');
    expect(map.size).toBe(0); // "—" for every size, and nothing cached: the size list falls back to single lookups
  });
});

describe('LIVE-F3 round 6 (R6-01): a row whose NAMES cannot be read is never counted as the kind they failed to rule out', () => {
  afterEach(() => jest.restoreAllMocks());
  const spot = { armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5 Spot', meterName: 'Standard_D2as_v5 Spot', retailPrice: 0.018, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const regular = { ...spot, skuName: 'Standard_D2as_v5', meterName: 'Standard_D2as_v5', retailPrice: 0.086 };
  type Row = Parameters<typeof pickRate>[0][number];
  const as = (rows: unknown[]) => rows as Row[];

  it.each([
    ['skuName null (would read as "not Spot")', { skuName: null }],
    ['productName a number (would read as "not Windows")', { productName: 42 }],
    ['meterName a number', { meterName: 42 }],
  ])('%s → that size has NO rate of either kind', (_label, broken) => {
    const rows = as([spot, regular, { ...regular, ...broken }]);
    expect(pickRate(rows, 'Standard_D2as_v5', 'ondemand')).toBeNull();
    expect(pickRate(rows, 'Standard_D2as_v5', 'spot')).toBeNull();
  });

  it('a well-formed list still prices both kinds (control)', () => {
    expect(pickRate(as([spot, regular]), 'Standard_D2as_v5', 'spot')).toEqual({ rate: 0.018, currency: 'USD' });
    expect(pickRate(as([spot, regular]), 'Standard_D2as_v5', 'ondemand')).toEqual({ rate: 0.086, currency: 'USD' });
  });

  it('the bulk map: an unreadable row makes the region\'s whole map unusable (round 7), never one kind by default', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [
      { ...regular, skuName: null }, spot, regular,
      { ...regular, armSkuName: 'Standard_B2s', skuName: 'B2s', retailPrice: 0.041 },
    ], NextPageLink: null }) } as Response);
    const map = await new RetailPricesService().regionVmRates('eastus');
    expect(map.size).toBe(0);
  });

  it('a disk or IP row that matches its meter but has an unreadable product name → null', () => {
    const p4 = { armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 42, currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    expect(pickDiskMonthly(as([p4]), 32, 'Premium_LRS')).toBeNull();
    const ip = { armSkuName: '', skuName: null, meterName: 'Standard IPv4 Static Public IP', retailPrice: 0.005, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'IP Addresses', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    expect(pickIpHourly(as([ip]))).toBeNull();
  });
});

describe('LIVE-F3 round 7: ONE reading of a price list — every page read, every row valid, one agreement rule', () => {
  afterEach(() => jest.restoreAllMocks());
  type Row = Parameters<typeof pickRate>[0][number];
  const as = (rows: unknown[]) => rows as Row[];
  // Live eastus shapes (2026-10-23): a VM row and its "Cloud Services" twin for the same size.
  const d8 = { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D8as_v5', skuName: 'Standard_D8as_v5', meterName: 'D8as v5', retailPrice: 0.344, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const d8Cloud = { ...d8, retailPrice: 0.712, productName: 'Dasv5 Series Cloud Services' };
  const d8Spot = { ...d8, skuName: 'Standard_D8as_v5 Spot', meterName: 'D8as v5 Spot', retailPrice: 0.0688 };
  const page = (Items: unknown, NextPageLink: string | null = null) => ({ ok: true, json: async () => ({ Items, NextPageLink }) } as Response);
  const NEXT = 'https://prices.azure.com:443/api/retail/prices?$skip=1000';

  it('R7-02: a VM size\'s "Cloud Services" price is not its VM price — the same answer in either order, single and bulk', async () => {
    for (const rows of [[d8, d8Cloud], [d8Cloud, d8]]) {
      expect(pickRate(as(rows), 'Standard_D8as_v5', 'ondemand')).toEqual({ rate: 0.344, currency: 'USD' });
      jest.spyOn(global, 'fetch').mockResolvedValueOnce(page([...rows, d8Spot]));
      expect((await new RetailPricesService().regionVmRates('eastus')).get('Standard_D8as_v5')).toEqual({ spot: 0.0688, ondemand: 0.344, currency: 'USD' });
    }
  });

  it('R7-02: two VM rows for one size and kind at different prices → unknown in both paths, whatever the order', async () => {
    const other = { ...d8, retailPrice: 0.001 };
    for (const rows of [[d8, other], [other, d8]]) {
      expect(pickRate(as(rows), 'Standard_D8as_v5', 'ondemand')).toBeNull();
      jest.spyOn(global, 'fetch').mockResolvedValueOnce(page(rows));
      expect((await new RetailPricesService().regionVmRates('eastus')).get('Standard_D8as_v5')).toBeUndefined();
    }
  });

  it('R7-02: a size quoted in two currencies has no single figure in the bulk map', async () => {
    for (const rows of [[d8, { ...d8Spot, currencyCode: 'EUR' }], [{ ...d8Spot, currencyCode: 'EUR' }, d8]]) {
      jest.spyOn(global, 'fetch').mockResolvedValueOnce(page(rows));
      expect((await new RetailPricesService().regionVmRates('eastus')).get('Standard_D8as_v5')).toBeUndefined(); // either order
    }
  });

  it('R7-01: empty names are unreadable (whole list unusable); spacing and casing do not change a word', () => {
    expect(pickRate(as([{ ...d8, skuName: '', productName: '' }]), 'Standard_D8as_v5', 'ondemand')).toBeNull();
    expect(pickRate(as([{ ...d8, skuName: '   ' }]), 'Standard_D8as_v5', 'ondemand')).toBeNull();
    expect(pickRate(as([{ ...d8Spot, skuName: 'D8as v5 Spot ' }]), 'Standard_D8as_v5', 'spot')).toEqual({ rate: 0.0688, currency: 'USD' });
    expect(pickRate(as([{ ...d8Spot, skuName: 'D8as v5 Spot ' }]), 'Standard_D8as_v5', 'ondemand')).toBeNull();
    expect(pickRate(as([{ ...d8, type: ' consumption ', unitOfMeasure: '1 hour', currencyCode: 'usd' }]), 'standard_d8as_v5', 'ondemand')).toEqual({ rate: 0.344, currency: 'USD' });
  });

  it('R7-05: an unreadable row is never filtered away before validation — VM, disk and IP', () => {
    expect(pickRate(as([d8, { ...d8, type: null, retailPrice: 100 }]), 'Standard_D8as_v5', 'ondemand')).toBeNull();
    const p4 = { armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    expect(pickDiskMonthly(as([p4, { ...p4, type: null, retailPrice: 100 }]), 32, 'Premium_LRS')).toBeNull();
    const ip = { armSkuName: '', skuName: 'Standard', meterName: 'Standard IPv4 Static Public IP', retailPrice: 0.005, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'IP Addresses', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    expect(pickIpHourly(as([ip, { ...ip, type: null, retailPrice: 100 }]))).toBeNull();
  });

  it('R7-04: a JSON-legal huge price is not a price (it became an Infinity estimate marked ok)', () => {
    expect(pickRate(as([{ ...d8, retailPrice: 1e308 }]), 'Standard_D8as_v5', 'ondemand')).toBeNull();
    expect(pickRate(as([{ ...d8, retailPrice: 1e9 + 1 }]), 'Standard_D8as_v5', 'ondemand')).toBeNull();
    expect(pickRate(as([{ ...d8, retailPrice: 1e9 }]), 'Standard_D8as_v5', 'ondemand')).toEqual({ rate: 1e9, currency: 'USD' }); // the bound itself
  });

  it('R7-03: the single VM lookup reads EVERY page — a contradicting second page makes it unknown', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(page([d8], NEXT))
      .mockResolvedValueOnce(page([{ ...d8, retailPrice: 0.001 }]));
    expect(await new RetailPricesService().getHourlyRate('Standard_D8as_v5', 'eastus', 'ondemand')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0][0])).not.toMatch(/\$top/i);
  });

  it.each([[undefined], [null], [{}], ['wrong']])('R7-03: a page whose Items is %p is unreadable — disk, single VM, bulk', async (items) => {
    const p4 = { armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(page([p4], NEXT)).mockResolvedValueOnce(page(items));
    expect(await new RetailPricesService().getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(page([d8], NEXT)).mockResolvedValueOnce(page(items));
    expect(await new RetailPricesService().getHourlyRate('Standard_D8as_v5', 'eastus', 'ondemand')).toBeNull();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(page([d8], NEXT)).mockResolvedValueOnce(page(items));
    expect((await new RetailPricesService().regionVmRates('eastus')).size).toBe(0);
  });
});

describe('LIVE-F3 round 8: a price list must answer the query that was sent — region, service, product, size, USD', () => {
  afterEach(() => jest.restoreAllMocks());
  const ok = (Items: unknown[]) => ({ ok: true, json: async () => ({ Items, NextPageLink: null }) } as Response);
  const b2s = { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_B2s', skuName: 'B2s', meterName: 'B2s', retailPrice: 0.0416, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines BS Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };

  it.each([
    ['another region', { armRegionName: 'westus', retailPrice: 123 }],
    ['no region at all', { armRegionName: undefined }],
    ['another service', { serviceName: 'Storage' }],
    ['another currency', { currencyCode: 'EUR' }],
    ['another size', { armSkuName: 'Standard_B4ms' }],
  ])('R8-04: a single-size answer holding a row from %s is refused (unknown), not priced', async (_label, change) => {
    jest.spyOn(global, 'fetch').mockResolvedValue(ok([b2s, { ...b2s, ...change }]));
    expect(await new RetailPricesService().getHourlyRate('Standard_B2s', 'eastus', 'ondemand')).toBeNull();
  });

  it('R8-04: the IP query is refused when its answer holds a "Public IP Prefix" row (another product than asked for)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(ok(liveStorage.publicIpBroad));
    expect(await new RetailPricesService().getPublicIpHourly('eastus')).toBeNull();
  });

  it('R8-04: a disk answer holding a row of another product is refused', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(ok([...liveStorage.premium, ...liveStorage.standardHdd]));
    expect(await new RetailPricesService().getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
  });

  it('R8-03: a price in another currency never reaches a consumer — so the USD spending cap and the spot + on-demand pair stay USD', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(ok([{ ...b2s, currencyCode: 'EUR' }]));
    expect(await new RetailPricesService().getHourlyRate('Standard_B2s', 'eastus', 'ondemand')).toBeNull();
  });

  it('R8-01: a size list that did not reach its END is an error — not a partial list cached for a day', async () => {
    const svc = new RetailPricesService();
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () =>
      ({ ok: true, json: async () => ({ Items: [b2s], NextPageLink: 'https://prices.azure.com:443/api/retail/prices?$skip=1000' }) } as Response));
    expect((await svc.regionVmRates('eastus')).size).toBe(0); // 40 pages read, the list still continues → no map
    expect(fetchSpy).toHaveBeenCalledTimes(40);
    expect(svc.regionVmRatesCached('eastus')).toBeNull(); // and nothing was cached as "current"
  });

  it('R8-02: two spellings of one size name are one size — the bulk map and the single lookup give the same answer', async () => {
    const rows = [b2s, { ...b2s, armSkuName: 'standard_b2s', retailPrice: 0.0832 }];
    expect(pickRate(rows, 'Standard_B2s', 'ondemand')).toBeNull(); // they disagree
    jest.spyOn(global, 'fetch').mockResolvedValue(ok(rows));
    const map = await new RetailPricesService().regionVmRates('eastus');
    expect(map.get('Standard_B2s')).toBeUndefined();
    expect(map.get('standard_b2s')).toBeUndefined();
  });

  it('R8-02: two spellings at the SAME price are still left out of the bulk map (which spelling callers use is not knowable)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(ok([b2s, { ...b2s, armSkuName: 'standard_b2s' }]));
    expect((await new RetailPricesService().regionVmRates('eastus')).size).toBe(0);
  });
});

describe('LIVE-F3 round 9: the KIND of a price is said twice and must agree; a price must APPLY (flat, already in effect)', () => {
  afterEach(() => jest.restoreAllMocks());
  type Row = Parameters<typeof pickRate>[0][number];
  const as = (rows: unknown[]) => rows as Row[];
  // The live eastus Linux D2s_v5 spot row (2026-10-23), with its applicability fields.
  const d2Spot = { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2s_v5', skuName: 'Standard_D2s_v5 Spot', meterName: 'D2s v5 Spot', retailPrice: 0.020266, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dsv5 Series', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const d2 = { ...d2Spot, skuName: 'Standard_D2s_v5', meterName: 'D2s v5', retailPrice: 0.096 };
  const p4 = { armRegionName: 'eastus', serviceName: 'Storage', armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };

  it.each([
    ['skuName says nothing, meterName says Spot', { skuName: 'unclassified' }],
    ['skuName lost its Spot suffix', { skuName: 'Standard_D2s_v5' }],
    ['meterName lost its Spot suffix', { meterName: 'D2s v5' }],
    ['only skuName says Low Priority', { skuName: 'Standard_D2s_v5 Low Priority', meterName: 'D2s v5' }],
  ])('R9-01: %s → the list is unusable; a spot price is never read as on-demand', (_label, change) => {
    const rows = as([d2, { ...d2Spot, ...change }]);
    expect(pickRate(rows, 'Standard_D2s_v5', 'ondemand')).toBeNull();
    expect(pickRate(rows, 'Standard_D2s_v5', 'spot')).toBeNull();
  });

  it('R9-01: the live naming (both names agree) still prices both kinds (control)', () => {
    expect(pickRate(as([d2, d2Spot]), 'Standard_D2s_v5', 'spot')).toEqual({ rate: 0.020266, currency: 'USD' });
    expect(pickRate(as([d2, d2Spot]), 'Standard_D2s_v5', 'ondemand')).toEqual({ rate: 0.096, currency: 'USD' });
  });

  it('R9-02: a candidate with a usage threshold above 0 is a usage-tiered meter → unknown, never its first tier as the price', () => {
    expect(pickDiskMonthly(as([{ ...p4, tierMinimumUnits: 100 }]), 32, 'Premium_LRS')).toBeNull();
    expect(pickDiskMonthly(as([p4, { ...p4, tierMinimumUnits: 100, retailPrice: 4 }]), 32, 'Premium_LRS')).toBeNull();
    expect(pickRate(as([{ ...d2, tierMinimumUnits: 1 }]), 'Standard_D2s_v5', 'ondemand')).toBeNull();
  });

  it('R9-02: an UNRELATED row with a threshold does not matter (live: Premium SSD v2 IOPS/throughput rows sit in the Premium list)', () => {
    const v2Iops = { ...p4, skuName: 'Premium LRS', meterName: 'Premium LRS Provisioned IOPS', productName: 'Azure Premium SSD v2', unitOfMeasure: '1/Hour', retailPrice: 7e-6, tierMinimumUnits: 3000 };
    expect(pickDiskMonthly(as([v2Iops, p4]), 32, 'Premium_LRS')).toEqual({ rate: 5.2795, currency: 'USD' });
  });

  it('R9-02: a price that starts LATER is not in effect: alone → unknown; beside the current one → the current one', () => {
    const future = { ...p4, retailPrice: 6.5, effectiveStartDate: '2099-01-01T00:00:00Z' };
    expect(pickDiskMonthly(as([future]), 32, 'Premium_LRS')).toBeNull();
    expect(pickDiskMonthly(as([p4, future]), 32, 'Premium_LRS')).toEqual({ rate: 5.2795, currency: 'USD' });
    expect(pickDiskMonthly(as([future, p4]), 32, 'Premium_LRS')).toEqual({ rate: 5.2795, currency: 'USD' });
  });

  it.each([
    ['no tierMinimumUnits', { tierMinimumUnits: undefined }],
    ['a negative threshold', { tierMinimumUnits: -1 }],
    ['a threshold that is text', { tierMinimumUnits: '0' }],
    ['no effectiveStartDate', { effectiveStartDate: undefined }],
    ['an effectiveStartDate that is not a date', { effectiveStartDate: 'soon' }],
    ['no meterName', { meterName: undefined }],
  ])('R9-02: a row with %s is unreadable → the whole list is unusable', (_label, change) => {
    expect(pickDiskMonthly(as([p4, { ...p4, ...change }]), 32, 'Premium_LRS')).toBeNull();
  });
});

describe('LIVE-F3 round 10 (R10-02): a FUTURE usage tier does not suppress today\'s flat price', () => {
  type Row = Parameters<typeof pickRate>[0][number];
  const as = (rows: unknown[]) => rows as Row[];
  const APPLIES = { tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const p4 = { armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', ...APPLIES };
  const ip = { armSkuName: '', skuName: 'Standard', meterName: 'Standard IPv4 Static Public IP', retailPrice: 0.005, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'IP Addresses', currencyCode: 'USD', ...APPLIES };
  const d2 = { armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5', meterName: 'D2as v5', retailPrice: 0.086, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', ...APPLIES };
  const futureTier = { effectiveStartDate: '2099-01-01T00:00:00Z', tierMinimumUnits: 100, retailPrice: 1 };

  it('disk, IP and VM: a current flat price beside a future tiered row is priced (either order)', () => {
    for (const order of [0, 1]) {
      const pair = <T>(a: T, b: T) => (order ? [b, a] : [a, b]);
      expect(pickDiskMonthly(as(pair(p4, { ...p4, ...futureTier })), 32, 'Premium_LRS')).toEqual({ rate: 5.2795, currency: 'USD' });
      expect(pickIpHourly(as(pair(ip, { ...ip, ...futureTier })))).toEqual({ rate: 0.005, currency: 'USD' });
      expect(pickRate(as(pair(d2, { ...d2, ...futureTier })), 'Standard_D2as_v5', 'ondemand')).toEqual({ rate: 0.086, currency: 'USD' });
    }
  });

  it('a tier that IS in effect still makes the answer unknown (round 9 is kept)', () => {
    expect(pickDiskMonthly(as([p4, { ...p4, tierMinimumUnits: 100, retailPrice: 4 }]), 32, 'Premium_LRS')).toBeNull();
  });
});

describe('LIVE-F3 round 10 (R10-01): isPrimaryMeterRegion does not decide the price — and must not be used as a filter', () => {
  afterEach(() => jest.restoreAllMocks());
  // The LIVE eastus row a box's public IP bills as is NOT the meter's primary region (isPrimaryMeterRegion false); the
  // same meter (9c150bf9-2bad-430e-a53c-c213804f49ef) is primary in Global… at the same price [0.005].
  // Measured for all 184 non-primary selectable rows in the captured lists (183 VM sizes + this IP meter): every one is
  // priced exactly as its primary-region twin (process/review-logs/2026-10-23-disk-price/primary-meter-check.json).
  // A filter on isPrimaryMeterRegion would therefore REMOVE real prices — this test is the guard against adding one.
  it('the live non-primary Standard IPv4 static IP row is the IP price', async () => {
    const row = { armRegionName: 'eastus', serviceName: 'Virtual Network', armSkuName: '', skuName: 'Standard', meterName: 'Standard IPv4 Static Public IP', meterId: '9c150bf9-2bad-430e-a53c-c213804f49ef', isPrimaryMeterRegion: false, retailPrice: 0.005, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'IP Addresses', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2018-06-01T00:00:00Z' };
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [row], NextPageLink: null }) } as Response);
    expect(await new RetailPricesService().getPublicIpHourly('eastus')).toEqual({ rate: 0.005, currency: 'USD' });
  });
});

describe('LIVE-F3 round 11 (R11-01): a malformed effectiveStartDate is not a date in effect', () => {
  afterEach(() => jest.restoreAllMocks());
  const p4 = { armRegionName: 'eastus', serviceName: 'Storage', armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const price = async (effectiveStartDate: unknown) => {
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ Items: [{ ...p4, effectiveStartDate }], NextPageLink: null }) } as Response);
    return new RetailPricesService().getDiskMonthly('Premium_LRS', 32, 'eastus');
  };
  it.each([['0'], ['2026-02-30T00:00:00Z'], ['2026-13-01T00:00:00Z'], ['2026-01-01T24:00:00Z'], ['2026-01-01'], ['01/02/2026'], ['2026-01-01T00:00:00+25:00'], [''], [20200101]])(
    'effectiveStartDate %p → the list is unusable (unknown), never a price', async (date) => {
      expect(await price(date)).toBeNull();
    });
  it.each([['2020-01-01T00:00:00Z'], ['2023-09-01T00:00:00.000Z'], ['2023-09-01T02:00:00+02:00'], [' 2021-12-01T00:00:00Z ']])(
    'the API\'s own forms are dates: %p → priced (control)', async (date) => {
      expect(await price(date)).toEqual({ rate: 5.2795, currency: 'USD' });
    });
  it('a valid FUTURE date is still set aside (control)', async () => {
    expect(await price('2099-01-01T00:00:00Z')).toBeNull();
  });
});

describe('LIVE-F10: a stale price is served for at most 24 h past its refresh; a failed read is not repeated for 2 min', () => {
  afterEach(() => jest.restoreAllMocks());
  const APPLIES = { tierMinimumUnits: 0, effectiveStartDate: '2020-01-01T00:00:00Z' };
  const VM = { armRegionName: 'eastus', serviceName: 'Virtual Machines', armSkuName: 'Standard_D2as_v5', skuName: 'Standard_D2as_v5', meterName: 'D2as v5', retailPrice: 0.086, unitOfMeasure: '1 Hour', type: 'Consumption', productName: 'Virtual Machines Dasv5 Series', currencyCode: 'USD', ...APPLIES };
  const P4 = { armRegionName: 'eastus', serviceName: 'Storage', armSkuName: '', skuName: 'P4 LRS', meterName: 'P4 LRS Disk', retailPrice: 5.2795, unitOfMeasure: '1/Month', type: 'Consumption', productName: 'Premium SSD Managed Disks', currencyCode: 'USD', ...APPLIES };
  const ok = (Items: unknown[]) => ({ ok: true, json: async () => ({ Items, NextPageLink: null }) } as Response);
  const H = 60 * 60 * 1000;

  it('VM rate: served stale 1 h after its 6 h life when Azure fails; "unknown" 25 h after', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z'); // after every row's start date, so the rows are in effect
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(ok([VM]));
    const svc = new RetailPricesService();
    expect(await svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')).toEqual({ rate: 0.086, currency: 'USD' });
    fetchSpy.mockRejectedValue(new Error('price API down'));
    clock += 7 * H; // 1 h past the 6 h life
    expect(await svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')).toEqual({ rate: 0.086, currency: 'USD' });
    clock += 25 * H; // 31 h after the read: more than 24 h past the life
    expect(await svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')).toBeNull();
  });

  it('a failed read is not repeated for 2 minutes, then it is', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z'); // after every row's start date, so the rows are in effect
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('price API down'));
    const svc = new RetailPricesService();
    expect(await svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')).toBeNull();
    clock += 60_000;
    expect(await svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1); // answered at once, no second wait on the outage
    clock += 61_000;
    fetchSpy.mockResolvedValueOnce(ok([VM]));
    expect(await svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')).toEqual({ rate: 0.086, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('disk price: same bound, and the failure is remembered', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z'); // after every row's start date, so the rows are in effect
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(ok([P4]));
    const svc = new RetailPricesService();
    expect(await svc.getDiskMonthly('Premium_LRS', 32, 'eastus')).toEqual({ rate: 5.2795, currency: 'USD' });
    fetchSpy.mockRejectedValue(new Error('price API down'));
    clock += 7 * H;
    expect(await svc.getDiskMonthly('Premium_LRS', 32, 'eastus')).toEqual({ rate: 5.2795, currency: 'USD' });
    expect(await svc.getDiskMonthly('Premium_LRS', 64, 'eastus')).toBeNull(); // the stale list has no P6 row
    expect(fetchSpy).toHaveBeenCalledTimes(2); // the second size used the remembered failure
    clock += 25 * H;
    expect(await svc.getDiskMonthly('Premium_LRS', 32, 'eastus')).toBeNull();
  });

  it('size list: a failed bulk read is remembered — no new background read for 2 minutes', async () => {
    const clock = Date.parse('2026-10-23T12:00:00Z'); // after every row's start date, so the rows are in effect
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('price API down'));
    const svc = new RetailPricesService();
    expect((await svc.regionVmRates('eastus')).size).toBe(0);
    expect(svc.regionVmRatesCached('eastus')).toBeNull();
    expect(svc.regionVmRatesCached('eastus')).toBeNull();
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  // Review round 2, R2-01: the single-price reads had no in-flight de-dup, so overlapping requests each read the API.
  it('overlapping requests for one price share ONE read — on success and on failure', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    let release!: (r: Response) => void;
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementationOnce(() => new Promise<Response>((r) => { release = r; }));
    const svc = new RetailPricesService();
    const cold = Array.from({ length: 10 }, () => svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand'));
    release(ok([VM]));
    for (const answer of await Promise.all(cold)) expect(answer).toEqual({ rate: 0.086, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    clock += 7 * H; // past the 6 h life
    let fail!: (e: Error) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((_, r) => { fail = r; }));
    const down = Array.from({ length: 10 }, () => svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand'));
    fail(new Error('price API down'));
    for (const answer of await Promise.all(down)) expect(answer).toEqual({ rate: 0.086, currency: 'USD' }); // bounded stale
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // Review round 3, R3-01: a broken cache write is a bug, not an outage — it must reach every waiter, never be turned
  // into a price, and must not leave the shared read behind.
  it('a failure of the service’s own bookkeeping rejects every waiter and frees the key for the next read', async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => Date.parse('2026-10-23T12:00:00Z'));
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(ok([VM]));
    const svc = new RetailPricesService();
    const priceCache = (svc as unknown as { cache: { set: (...a: unknown[]) => void } }).cache;
    jest.spyOn(priceCache, 'set').mockImplementationOnce(() => { throw new Error('cache write broken'); });
    const waiters = Array.from({ length: 3 }, () => svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand'));
    for (const w of waiters) await expect(w).rejects.toThrow('cache write broken');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')).toEqual({ rate: 0.086, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // Review round 4, R4-01 / R4-02: the same rule on the disk and size-list paths — the round-3 fix covered one path only.
  it('disk path: a broken cache write rejects EVERY waiter (none gets a price) and frees the key', async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => Date.parse('2026-10-23T12:00:00Z'));
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(ok([P4]));
    const svc = new RetailPricesService();
    const diskCache = (svc as unknown as { diskItemsCache: { set: (...a: unknown[]) => void } }).diskItemsCache;
    jest.spyOn(diskCache, 'set').mockImplementationOnce(() => { throw new Error('cache write broken'); });
    const waiters = Array.from({ length: 3 }, () => svc.getDiskMonthly('Premium_LRS', 32, 'eastus'));
    for (const w of waiters) await expect(w).rejects.toThrow('cache write broken');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await svc.getDiskMonthly('Premium_LRS', 32, 'eastus')).toEqual({ rate: 5.2795, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('size-list path: a broken cache write rejects every waiter — never an old price — and the background warm logs it', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(ok([VM]));
    const svc = new RetailPricesService();
    expect((await svc.regionVmRates('eastus')).size).toBe(1);
    clock += 25 * H; // the old map is past its life but inside the stale bound
    fetchSpy.mockResolvedValue(ok([]));
    const bulk = (svc as unknown as { bulkCache: { set: (...a: unknown[]) => void } }).bulkCache;
    const setSpy = jest.spyOn(bulk, 'set').mockImplementationOnce(() => { throw new Error('cache write broken'); });
    const waiters = [svc.regionVmRates('eastus'), svc.regionVmRates('eastus')];
    for (const w of waiters) await expect(w).rejects.toThrow('cache write broken');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // The fire-and-forget path reports the same bug as an error instead of an unhandled rejection.
    const errorSpy = jest.spyOn((svc as unknown as { logger: { error: (m: string) => void } }).logger, 'error').mockImplementation(() => undefined);
    setSpy.mockImplementationOnce(() => { throw new Error('cache write broken'); });
    svc.warmRegionVmRates('eastus');
    await new Promise((r) => setImmediate(r));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('cache write broken'));
    expect((await svc.regionVmRates('eastus')).size).toBe(0); // next read works and stores the answer
  });

  // Review round 5, R5-03: the outage is recorded before it is logged, on every path, so a failing logger cannot
  // cancel the 2-minute hold (the bulk path recorded first, the other two logged first).
  it.each([
    ['single price', (svc: RetailPricesService) => svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')],
    ['disk', (svc: RetailPricesService) => svc.getDiskMonthly('Premium_LRS', 32, 'eastus')],
    ['size list', (svc: RetailPricesService) => svc.regionVmRates('eastus')],
  ])('%s: an outage whose warning cannot be logged still holds back the next read for 2 minutes', async (_name, read) => {
    jest.spyOn(Date, 'now').mockImplementation(() => Date.parse('2026-10-23T12:00:00Z'));
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('price API down'));
    const svc = new RetailPricesService();
    jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementationOnce(() => { throw new Error('logger broken'); });
    await expect(read(svc)).rejects.toThrow('logger broken');
    await read(svc); // answered from the memo: bounded stale, null or an empty map
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  // Review round 6, R6-01: a caller that arrives after the outage was recorded but before the read settled shares that
  // read on every path (the single-price and disk paths checked the failure memo before the pending read).
  it.each([
    ['single price', (svc: RetailPricesService) => svc.getHourlyRate('Standard_D2as_v5', 'eastus', 'ondemand')],
    ['disk', (svc: RetailPricesService) => svc.getDiskMonthly('Premium_LRS', 32, 'eastus')],
    ['size list', (svc: RetailPricesService) => svc.regionVmRates('eastus')],
  ])('%s: a caller arriving between the recorded outage and the end of the read shares that read', async (_name, read) => {
    jest.spyOn(Date, 'now').mockImplementation(() => Date.parse('2026-10-23T12:00:00Z'));
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('price API down'));
    const svc = new RetailPricesService();
    let late: Promise<unknown> | undefined;
    jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn')
      .mockImplementationOnce(() => { late = read(svc); throw new Error('logger broken'); });
    await expect(read(svc)).rejects.toThrow('logger broken');
    await expect(late).rejects.toThrow('logger broken'); // the same outcome, not the memo's answer
  });

  // Review round 1, R1-02: the failure memo held only on the non-blocking accessor; a direct call read the list again.
  it('size list: a DIRECT bulk read after a failure is held back for 2 minutes too, then it is read again', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('price API down'));
    const svc = new RetailPricesService();
    expect((await svc.regionVmRates('eastus')).size).toBe(0);
    clock += 60_000;
    expect((await svc.regionVmRates('eastus')).size).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    clock += 61_000;
    fetchSpy.mockResolvedValueOnce(ok([VM]));
    expect((await svc.regionVmRates('eastus')).get('Standard_D2as_v5')).toEqual({ spot: null, ondemand: 0.086, currency: 'USD' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // Review round 1, R1-01: a read that SUCCEEDED with no usable price left the older map in service, and the size list
  // read the whole region list again on every call.
  it('size list: a successful EMPTY bulk read replaces the old map for 30 minutes — no old prices, no re-read', async () => {
    let clock = Date.parse('2026-10-23T12:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(ok([VM]));
    const svc = new RetailPricesService();
    expect((await svc.regionVmRates('eastus')).size).toBe(1);
    clock += 25 * H; // past the 1-day life, inside the stale bound
    fetchSpy.mockResolvedValue(ok([]));
    expect((await svc.regionVmRates('eastus')).size).toBe(0);
    expect(svc.regionVmRatesCached('eastus')?.size).toBe(0); // the answer, not the older map
    expect(svc.regionVmRatesCached('eastus')?.size).toBe(0);
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    clock += 31 * 60_000; // past the 30-minute "not found" life
    svc.regionVmRatesCached('eastus');
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
