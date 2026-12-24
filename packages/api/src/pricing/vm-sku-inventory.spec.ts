import { mapResourceSku, staticFallbackSizes } from './vm-sku-inventory';
import { vmSizeCategory } from '../../../contracts/src/m16-vm-sizes';

const skuOf = (over: Record<string, unknown> = {}) => ({
  resourceType: 'virtualMachines',
  name: 'Standard_D2as_v5',
  locations: ['eastus'],
  capabilities: [
    { name: 'vCPUs', value: '2' },
    { name: 'MemoryGB', value: '8' },
    { name: 'GPUs', value: '0' },
    { name: 'MaxDataDiskCount', value: '4' },
    { name: 'LowPriorityCapable', value: 'True' },
  ],
  restrictions: [],
  ...over,
});

describe('vmSizeCategory (purpose family from the series)', () => {
  it.each([
    ['Standard_D2as_v5', 'general-purpose'],
    ['Standard_B2s', 'general-purpose'],
    ['Standard_A2_v2', 'general-purpose'],
    ['Standard_F4s_v2', 'compute-optimized'],
    ['Standard_E8s_v5', 'memory-optimized'],
    ['Standard_M128s', 'memory-optimized'],
    ['Standard_L8s_v3', 'storage-optimized'],
    ['Standard_NC4as_T4_v3', 'gpu'],
    ['Standard_ND96asr_v4', 'gpu'],
    ['Standard_NV12ads_A10_v5', 'gpu'],
    ['Standard_HB120rs_v3', 'hpc'],
    ['Standard_DC2s_v3', 'confidential'], // DC must NOT fall into general (D)
    ['Standard_EC4as_v5', 'confidential'], // EC must NOT fall into memory (E)
    ['weird', 'other'],
  ])('%s → %s', (name, cat) => {
    expect(vmSizeCategory(name)).toBe(cat);
  });
});

describe('mapResourceSku (Azure SKU → LiveVmSizeV1, pure)', () => {
  it('maps a full VM sku with all capabilities', () => {
    expect(mapResourceSku(skuOf(), 'eastus')).toEqual({
      name: 'Standard_D2as_v5', category: 'general-purpose', vCpus: 2, ramGiB: 8, gpus: 0, maxDataDisks: 4,
      spotCapable: true, restricted: false,
    });
  });

  it('a non-VM sku (disks) is dropped', () => {
    expect(mapResourceSku(skuOf({ resourceType: 'disks' }), 'eastus')).toBeNull();
  });

  it('a sku not offered in the region is dropped', () => {
    expect(mapResourceSku(skuOf({ locations: ['westus'] }), 'eastus')).toBeNull();
  });

  it('a GPU sku reports its GPU count + gpu category', () => {
    const m = mapResourceSku(skuOf({ name: 'Standard_NC4as_T4_v3', capabilities: [
      { name: 'vCPUs', value: '4' }, { name: 'MemoryGB', value: '28' }, { name: 'GPUs', value: '1' }, { name: 'LowPriorityCapable', value: 'True' },
    ] }), 'eastus');
    expect(m).toMatchObject({ category: 'gpu', gpus: 1, vCpus: 4, ramGiB: 28 });
  });

  it('capabilities Azure omits become null (never guessed) — including GPUs (a new GPU family)', () => {
    const m = mapResourceSku(skuOf({ capabilities: [{ name: 'vCPUs', value: '2' }] }), 'eastus');
    expect(m).toMatchObject({ vCpus: 2, ramGiB: null, gpus: null, maxDataDisks: null, spotCapable: false });
  });

  it('a Location restriction for THIS region marks it restricted (via values)', () => {
    const m = mapResourceSku(skuOf({ restrictions: [{ type: 'Location', values: ['eastus'], reasonCode: 'NotAvailableForSubscription' }] }), 'eastus');
    expect(m?.restricted).toBe(true);
  });

  it('a Location restriction expressed via restrictionInfo.locations (empty values) still marks it restricted (codex M16)', () => {
    const m = mapResourceSku(skuOf({ restrictions: [{ type: 'Location', values: [], reasonCode: 'NotAvailableForSubscription', restrictionInfo: { locations: ['eastus'] } }] }), 'eastus');
    expect(m?.restricted).toBe(true);
  });

  it('a restriction for a DIFFERENT region does not mark it restricted here', () => {
    const m = mapResourceSku(skuOf({ restrictions: [{ type: 'Location', values: ['westus'], reasonCode: 'NotAvailableForSubscription' }] }), 'eastus');
    expect(m?.restricted).toBe(false);
  });

  it('LowPriorityCapable is case-insensitive; a non-spot size is spotCapable:false', () => {
    expect(mapResourceSku(skuOf({ capabilities: [{ name: 'LowPriorityCapable', value: 'true' }] }), 'eastus')?.spotCapable).toBe(true);
    expect(mapResourceSku(skuOf({ capabilities: [{ name: 'LowPriorityCapable', value: 'False' }] }), 'eastus')?.spotCapable).toBe(false);
    expect(mapResourceSku(skuOf({ capabilities: [] }), 'eastus')?.spotCapable).toBe(false);
  });
});

describe('staticFallbackSizes (offline subset from SIZE_CATALOG)', () => {
  it('maps every catalog entry with its category + spot capability; gpu/disks unknown', () => {
    const sizes = staticFallbackSizes();
    expect(sizes.length).toBeGreaterThan(0);
    const b2s = sizes.find((s) => s.name === 'Standard_B2s');
    expect(b2s).toMatchObject({ category: 'general-purpose', spotCapable: false, gpus: 0, maxDataDisks: null });
    const d2 = sizes.find((s) => s.name === 'Standard_D2as_v5');
    expect(d2).toMatchObject({ category: 'general-purpose', spotCapable: true, vCpus: 2, ramGiB: 8 });
  });
});
