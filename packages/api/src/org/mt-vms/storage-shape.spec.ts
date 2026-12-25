/**
 * The disk→cost-fields mapping, and specifically the marker that was READ but never WRITTEN.
 *
 * THE DEFECT THIS LOCKS OUT (2026-08-29). `dataDiskMixedSku` is consumed by `storagePartiality` to mark an account's
 * billed figure PARTIAL with reason `data-disk-mixed-sku`. Nothing on the sync path set it — `setStorageMeta` did not
 * accept the field at all — so a VM whose data disks span tiers was priced from one representative SKU and reported
 * as COMPLETE. The number was quietly low and nothing said so, which is worse than a missing number.
 */
import { readStorageShape, dataDiskFigureUntrustworthy, diskFigure } from './storage-shape';
import type { VmDisk } from '@idlezero/contracts';

const disk = (over: Partial<VmDisk>): VmDisk => ({
  id: '/subscriptions/s/disks/d', name: 'd', role: 'data', sizeGiB: 128, sku: 'Premium_LRS',
  lun: 0, monthlyCost: null, currency: 'USD', encryption: 'platform', ...over,
});

describe('readStorageShape — the representative SKU, and the marker that admits it is representative', () => {
  it('THE REGRESSION: data disks spanning tiers set dataDiskMixedSku, so the billed figure reads PARTIAL', () => {
    const out = readStorageShape([disk({ sku: 'Premium_LRS' }), disk({ sku: 'Standard_LRS', lun: 1 })]);
    expect(out.dataDiskMixedSku).toBe(true);
    expect(out.dataDiskSku).toBe('Premium_LRS'); // representative — and now honestly labelled as such
    expect(out.dataDiskGiB).toBe(256);
  });

  it('one uniform tier is NOT mixed — the marker must not cry wolf, or it gets ignored when real', () => {
    expect(readStorageShape([disk({}), disk({ lun: 1, sizeGiB: 64 })]).dataDiskMixedSku).toBe(false);
  });

  it('the SAME tier in different casing is one tier, not a mixed estate', () => {
    // ARM is inconsistent about casing. Flagging this would send an operator hunting a disk that is not there.
    expect(readStorageShape([disk({ sku: 'Premium_LRS' }), disk({ sku: 'premium_lrs', lun: 1 })]).dataDiskMixedSku).toBe(false);
  });

  it('an UNREADABLE tier beside a readable one is an unknown, not a mixed claim', () => {
    // The marker asserts that the tiers we CAN read differ. One unreadable row may not assert a fact nobody established.
    const out = readStorageShape([disk({ sku: 'Premium_LRS' }), disk({ sku: '' as never, lun: 1 })]);
    expect(out.dataDiskMixedSku).toBe(false);
    expect(out.dataDiskSku).toBe('Premium_LRS');
  });

  it('an EPHEMERAL OS disk reports null SKU and null size — a measurement: it bills nothing', () => {
    const out = readStorageShape([disk({ role: 'os', ephemeral: true, sku: 'Standard_LRS', sizeGiB: 30, lun: null })]);
    expect(out.osDiskSku).toBeNull();
    expect(out.osDiskGiB).toBeNull();
  });

  it('a normal OS disk carries its own tier and size, separate from the data disks', () => {
    const out = readStorageShape([
      disk({ role: 'os', sku: 'StandardSSD_LRS', sizeGiB: 30, lun: null }),
      disk({ sku: 'Premium_LRS', sizeGiB: 512 }),
    ]);
    expect(out).toMatchObject({ osDiskSku: 'StandardSSD_LRS', osDiskGiB: 30, dataDiskSku: 'Premium_LRS', dataDiskGiB: 512 });
  });

  it('NO data disks: sizes stay null rather than 0 — a 0 prices as a real disk of no size', () => {
    const out = readStorageShape([disk({ role: 'os', lun: null })]);
    expect(out.dataDiskGiB).toBeNull();
    expect(out.dataDiskSku).toBeNull();
    expect(out.dataDiskMixedSku).toBe(false);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty list', []],
    ['a non-array', {} as never],
  ])('%s yields all-null with no mixed claim, and never throws', (_l, input) => {
    expect(readStorageShape(input as never)).toEqual({
      osDiskSku: null, osDiskGiB: null, dataDiskSku: null, dataDiskGiB: null, dataDiskMixedSku: false,
      // NO data disks at all is not the same as data disks we could not read: nothing was dropped here.
      dataDiskTierUnknown: false, dataDiskSizeUnknown: false,
    });
  });

  it.each([
    ['zero', 0], ['negative', -128], ['NaN', NaN], ['Infinity', Infinity], ['a string', '128' as never], ['null', null as never],
  ])('a %s size contributes nothing rather than a wrong total', (_l, size) => {
    const out = readStorageShape([disk({ sizeGiB: size as never }), disk({ sizeGiB: 100, lun: 1 })]);
    expect(out.dataDiskGiB).toBe(100);
  });

  it('a hostile row (null / a string / a number in the list) is skipped, not crashed on', () => {
    const out = readStorageShape([null as never, 'nope' as never, 7 as never, disk({ sizeGiB: 50 })]);
    expect(out.dataDiskGiB).toBe(50);
  });
});

describe('unreadable metadata is MEASURED, not silently dropped (review 2026-08-30)', () => {
  /**
   * The first version dropped an unreadable tier or size and reported `mixed: false`, which recreated the exact
   * defect this work set out to end, one level down: one readable disk beside one unreadable one priced everything
   * at the readable tier and looked COMPLETE. Unknown is not evidence of a second tier — so the mixed marker stays
   * false — but it is not evidence of a single tier either, and that had nowhere to be said.
   */
  it('one readable tier beside an unreadable one: NOT mixed, but the tier is flagged unknown', () => {
    const out = readStorageShape([disk({ sku: 'Premium_LRS' }), disk({ sku: '' as never, lun: 1 })]);
    expect(out.dataDiskMixedSku).toBe(false);
    expect(out.dataDiskTierUnknown).toBe(true);
  });

  it('EVERY tier unreadable while sizes are present — the case that priced nothing and looked complete', () => {
    const out = readStorageShape([disk({ sku: null as never }), disk({ sku: null as never, lun: 1 })]);
    expect(out.dataDiskSku).toBeNull();
    expect(out.dataDiskGiB).toBe(256); // there ARE disks and they DO bill
    expect(out.dataDiskTierUnknown).toBe(true); // …and we cannot price them, which must be visible
  });

  it('an unreadable SIZE flags the total as short rather than quietly omitting it', () => {
    const out = readStorageShape([disk({ sizeGiB: 100 }), disk({ sizeGiB: NaN, lun: 1 })]);
    expect(out.dataDiskGiB).toBe(100);
    expect(out.dataDiskSizeUnknown).toBe(true);
  });

  it('fully readable disks flag nothing — the markers must not fire on healthy data', () => {
    const out = readStorageShape([disk({}), disk({ lun: 1 })]);
    expect(out).toMatchObject({ dataDiskMixedSku: false, dataDiskTierUnknown: false, dataDiskSizeUnknown: false });
  });
});

describe('dataDiskFigureUntrustworthy — the ONE rule every consumer calls', () => {
  /**
   * It exists because the same question was asked in six places with different answers. Twice the markers were
   * written and a consumer ignored them; twice new markers were added and a carrier dropped them. Each site
   * re-testing three booleans is how a consumer gets missed.
   */
  it.each([
    ['nothing set', {}, false],
    ['all three false', { dataDiskMixedSku: false, dataDiskTierUnknown: false, dataDiskSizeUnknown: false }, false],
    ['mixed tiers', { dataDiskMixedSku: true }, true],
    ['an unreadable tier', { dataDiskTierUnknown: true }, true],
    ['an unreadable size', { dataDiskSizeUnknown: true }, true],
    ['nulls are not true', { dataDiskMixedSku: null, dataDiskTierUnknown: null, dataDiskSizeUnknown: null }, false],
  ])('%s → %s', (_l, input, expected) => {
    expect(dataDiskFigureUntrustworthy(input as never)).toBe(expected);
  });
});

describe('diskFigure — ONE rule for "is there a disk, and can it be priced?" (LIVE-F3 round 2, 2026-10-23)', () => {
  it.each([
    [null, null, 'none'],
    [undefined, undefined, 'none'],
    [null, 0, 'none'], // 0 is how "no data disk" is stored
    ['', null, 'none'],
    ['   ', 0, 'none'],
    ['Premium_LRS', null, 'unpriceable'], // a disk with no size: it exists, it cannot be priced
    ['Premium_LRS', 0, 'unpriceable'],
    ['Premium_LRS', -1, 'unpriceable'],
    ['Premium_LRS', Number.NaN, 'unpriceable'],
    ['Premium_LRS', Infinity, 'unpriceable'],
    ['Premium_LRS', '32', 'unpriceable'], // wrong type
    [null, 32, 'unpriceable'], // a size with no SKU
    [42, 32, 'unpriceable'],
    ['Premium_LRS', 32, 'priceable'],
    ['Premium_LRS', 32.5, 'priceable'],
  ])('(%j, %j) → %s', (sku, giB, expected) => {
    expect(diskFigure(sku, giB)).toBe(expected);
  });
});

describe('a managed OS disk Azure reports with no readable SKU is a visible gap, not "no OS disk" (LIVE-F3 round 4, R4-02)', () => {
  const data = { role: 'data', sku: 'Premium_LRS', sizeGiB: 32, ephemeral: false } as unknown as VmDisk;
  it.each([[''], ['   '], [null], [undefined]])('OS SKU %j and size 0 → ("unknown", null) → unpriceable', (osSku) => {
    const os = { role: 'os', sku: osSku, sizeGiB: 0, ephemeral: false } as unknown as VmDisk;
    const shape = readStorageShape([os, data]);
    expect([shape.osDiskSku, shape.osDiskGiB]).toEqual(['unknown', null]);
    expect(diskFigure(shape.osDiskSku, shape.osDiskGiB)).toBe('unpriceable');
  });
  it('an EPHEMERAL OS disk is still no managed disk at all → (null, null) → none', () => {
    const os = { role: 'os', sku: 'Ephemeral (local SSD)', sizeGiB: 30, ephemeral: true } as unknown as VmDisk;
    const shape = readStorageShape([os, data]);
    expect([shape.osDiskSku, shape.osDiskGiB]).toEqual([null, null]);
    expect(diskFigure(shape.osDiskSku, shape.osDiskGiB)).toBe('none');
  });
  it('no OS row at all → (null, null) → none', () => {
    const shape = readStorageShape([data]);
    expect(diskFigure(shape.osDiskSku, shape.osDiskGiB)).toBe('none');
  });
});
