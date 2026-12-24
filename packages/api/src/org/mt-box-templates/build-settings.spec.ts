import { ConflictException } from '@nestjs/common';
import { buildTemplateSettings, dataDiskOf, MIRROR_FRESH_MS, scheduleOf, sourceKindOf, type BoxRowForTemplate, type ReadDataDisk, type StorageRead } from './build-settings';

const NOW = new Date('2026-10-27T12:00:00.000Z');
const fresh = new Date(NOW.getTime() - 60_000);

const row = (over: Partial<BoxRowForTemplate> = {}): BoxRowForTemplate => ({
  accountId: 'acc1', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', maxPrice: -1, project: 'p1',
  tagsJson: {}, lastSeenAt: fresh, osDiskGiB: 64, hasStaticIp: true, dataDiskGiB: 0, dataDiskSku: null, ...over,
});
const disk = (over: Partial<ReadDataDisk> = {}): ReadDataDisk => ({
  id: '/subscriptions/S/resourceGroups/RG/providers/Microsoft.Compute/disks/D1', instanceId: 'inst-1', sizeGb: 128, sku: 'Premium_LRS', createdByApp: true, ...over,
});
const real = (over: Partial<Extract<StorageRead, { kind: 'real' }>> = {}): StorageRead => ({ kind: 'real', vmId: 'vm-1', osDiskGb: 64, publicIp: true, dataDisks: [], ...over });
const build = (r: BoxRowForTemplate, storage: StorageRead, choice: 'delete' | 'keep' | 'none' = 'none') =>
  buildTemplateSettings({ row: r, storage, dataDiskChoice: choice, sshKey: { kind: 'none' }, now: NOW });

/**
 * AC2 — faithfulness: every `known` value equals what the server read, and anything it could not read is `unknown`
 * with a reason. The disposition of each hostile-table row (absent · null · empty · zero · false · NaN · infinity ·
 * wrong type) is stated per setting below.
 */
describe('buildTemplateSettings — known values equal the server\'s reads (AC2)', () => {
  it('copies account, region, size, priority, project from the row and the disk facts from the REAL read', () => {
    const s = build(row(), real({ osDiskGb: 100, publicIp: false }));
    expect(s.accountId).toEqual({ kind: 'known', value: 'acc1' });
    expect(s.region).toEqual({ kind: 'known', value: 'eastus' });
    expect(s.size).toEqual({ kind: 'known', value: 'Standard_D2as_v5' });
    expect(s.priority).toEqual({ kind: 'known', value: 'spot' });
    expect(s.project).toEqual({ kind: 'known', value: 'p1' });
    expect(s.osDiskGb).toEqual({ kind: 'known', value: 100 }); // from Azure, not from the mirror's 64
    expect(s.publicIp).toEqual({ kind: 'known', value: false });
    expect(s.sshKey).toEqual({ kind: 'known', value: { kind: 'none' } });
  });

  it('a project of null is KNOWN null (no project), not unknown', () => {
    expect(build(row({ project: null }), real()).project).toEqual({ kind: 'known', value: null });
  });

  it('on-demand: maxPrice is known null (the concept does not apply); spot: a number, -1 included; spot without one: unknown', () => {
    expect(build(row({ priority: 'on-demand', maxPrice: null }), real()).maxPrice).toEqual({ kind: 'known', value: null });
    expect(build(row({ maxPrice: -1 }), real()).maxPrice).toEqual({ kind: 'known', value: -1 });
    expect(build(row({ maxPrice: 0.25 }), real()).maxPrice).toEqual({ kind: 'known', value: 0.25 });
    expect(build(row({ maxPrice: null }), real()).maxPrice.kind).toBe('unknown');
    expect(build(row({ maxPrice: NaN }), real()).maxPrice.kind).toBe('unknown');
    expect(build(row({ maxPrice: Infinity }), real()).maxPrice.kind).toBe('unknown');
  });

  it('a purchase model the app does not create is unknown, never coerced', () => {
    expect(build(row({ priority: 'ondemand' }), real()).priority.kind).toBe('unknown');
    expect(build(row({ priority: '' }), real()).priority.kind).toBe('unknown');
  });

  it('REAL box: a system disk size or public-IP fact Azure did not give is unknown (0 and false are real values, not absence)', () => {
    expect(build(row(), real({ osDiskGb: null })).osDiskGb.kind).toBe('unknown');
    expect(build(row(), real({ osDiskGb: 0 })).osDiskGb.kind).toBe('unknown'); // a 0-GiB system disk is not a reading
    expect(build(row(), real({ publicIp: null })).publicIp.kind).toBe('unknown');
    expect(build(row(), real({ publicIp: false })).publicIp).toEqual({ kind: 'known', value: false });
  });

  it('MOCK box: sizes and the IP come from the mirror, and an unmirrored field is unknown', () => {
    const m = build(row({ osDiskGiB: 30, hasStaticIp: false }), { kind: 'mock' });
    expect(m.osDiskGb).toEqual({ kind: 'known', value: 30 });
    expect(m.publicIp).toEqual({ kind: 'known', value: false });
    const u = build(row({ osDiskGiB: undefined, hasStaticIp: undefined }), { kind: 'mock' });
    expect(u.osDiskGb.kind).toBe('unknown');
    expect(u.publicIp.kind).toBe('unknown');
  });

  it('source.kind comes from the ARM id', () => {
    expect(sourceKindOf('/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/x')).toBe('mock');
    expect(sourceKindOf('/SUBSCRIPTIONS/MOCK/resourceGroups/x')).toBe('mock');
    expect(sourceKindOf('/subscriptions/1111/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/x')).toBe('real');
    expect(sourceKindOf('/subscriptions/mockery/x')).toBe('real'); // a look-alike subscription is not the mock
  });
});

describe('schedule — from the mirrored tags (AC2, AC5)', () => {
  it('stale or absent mirror → unknown, with the reason', () => {
    expect(scheduleOf(row({ tagsJson: null }), NOW).kind).toBe('unknown');
    const stale = scheduleOf(row({ lastSeenAt: new Date(NOW.getTime() - MIRROR_FRESH_MS - 1) }), NOW);
    expect(stale.kind).toBe('unknown');
    expect(scheduleOf(row({ lastSeenAt: new Date(NaN) }), NOW).kind).toBe('unknown'); // an invalid timestamp is never "fresh"
    expect(scheduleOf(row({ lastSeenAt: new Date(NOW.getTime() - MIRROR_FRESH_MS) }), NOW).kind).toBe('known'); // the boundary is inclusive
  });

  it('tags without any schedule key → known null; empty-string schedule tags are not a schedule', () => {
    expect(scheduleOf(row({ tagsJson: { project: 'x' } }), NOW)).toEqual({ kind: 'known', value: null });
    expect(scheduleOf(row({ tagsJson: { openUk: '', closeUk: '' } }), NOW)).toEqual({ kind: 'known', value: null });
  });

  it('an enabled window is copied with its days and timezone', () => {
    const s = scheduleOf(row({ tagsJson: { scheduleEnabled: 'true', openUk: '09:00', closeUk: '17:30', days: '5,1,2,2', scheduleTz: 'Europe/London' } }), NOW);
    expect(s).toEqual({ kind: 'known', value: { enabled: true, openUk: '09:00', closeUk: '17:30', days: [1, 2, 5], tz: 'Europe/London' } });
  });

  it('a flag on with an unusable window is saved DISABLED (never a window the worker would not honour)', () => {
    const s = scheduleOf(row({ tagsJson: { scheduleEnabled: 'true', openUk: '18:00', closeUk: '09:00', days: '1' } }), NOW);
    expect(s.kind === 'known' && s.value?.enabled).toBe(false);
  });

  it('a window saved with the flag off stays disabled', () => {
    const s = scheduleOf(row({ tagsJson: { scheduleEnabled: 'false', openUk: '09:00', closeUk: '17:00', days: '1,2' } }), NOW);
    expect(s.kind === 'known' && s.value?.enabled).toBe(false);
  });

  it('non-string tag values are ignored rather than crashing', () => {
    expect(scheduleOf(row({ tagsJson: { scheduleEnabled: true, openUk: 900 } as never }), NOW)).toEqual({ kind: 'known', value: null });
  });
});

describe('data disk — refused at save, never squeezed (AC2)', () => {
  const kept = (choice: 'delete' | 'keep' | 'none', disks: ReadDataDisk[], over: Partial<BoxRowForTemplate> = {}) =>
    dataDiskOf({ row: row(over), storage: real({ dataDisks: disks }), dataDiskChoice: choice });

  it('no data disk → known none', () => {
    expect(kept('none', [])).toEqual({ kind: 'known', value: { kind: 'none' } });
    expect(kept('keep', [])).toEqual({ kind: 'known', value: { kind: 'none' } });
  });

  it('keep + exactly one app disk → kept, ids lower-cased, with the instance', () => {
    expect(kept('keep', [disk()])).toEqual({
      kind: 'known',
      value: { kind: 'kept', diskId: '/subscriptions/s/resourcegroups/rg/providers/microsoft.compute/disks/d1', instanceId: 'inst-1', sizeGb: 128, sku: 'Premium_LRS' },
    });
  });

  it('delete + one app disk → a NEW disk of the same size and tier (no reference)', () => {
    expect(kept('delete', [disk()])).toEqual({ kind: 'known', value: { kind: 'new', sizeGb: 128, sku: 'Premium_LRS' } });
  });

  it('two data disks → 409 (a template remembers one)', () => {
    expect(() => kept('keep', [disk(), disk({ id: '/x/2' })])).toThrow(ConflictException);
  });

  it('a tier the create form does not offer → 409', () => {
    expect(() => kept('delete', [disk({ sku: 'StandardSSD_LRS' })])).toThrow(/not one the create form offers/);
    expect(() => kept('delete', [disk({ sku: null })])).toThrow(ConflictException);
  });

  it.each([[null], [NaN], [31], [4096], [64.5], [0]])('a size the form cannot reproduce (%s) → 409', (sizeGb) => {
    expect(() => kept('delete', [disk({ sizeGb: sizeGb as number | null })])).toThrow(ConflictException);
  });
  it.each([[32], [4095]])('the bounds %s GiB are accepted', (sizeGb) => {
    expect(kept('delete', [disk({ sizeGb })]).kind).toBe('known');
  });

  it('keep without an instance id → 409 (the template could not point at THAT disk)', () => {
    expect(() => kept('keep', [disk({ instanceId: null })])).toThrow(/identity/);
  });

  it('choice none while an app disk exists → 409 (the person has not decided)', () => {
    expect(() => kept('none', [disk()])).toThrow(ConflictException);
  });

  it('a disk the app did not create is never "kept" by a template: it becomes a new empty disk of that size', () => {
    expect(kept('keep', [disk({ createdByApp: false })])).toEqual({ kind: 'known', value: { kind: 'new', sizeGb: 128, sku: 'Premium_LRS' } });
    expect(kept('none', [disk({ createdByApp: false })]).kind).toBe('known'); // not the app's disk: no choice is owed
  });

  it('MOCK box: mirror size → new; 0 → none; not mirrored → unknown', () => {
    const m = (over: Partial<BoxRowForTemplate>) => dataDiskOf({ row: row(over), storage: { kind: 'mock' }, dataDiskChoice: 'keep' });
    expect(m({ dataDiskGiB: 256, dataDiskSku: 'Premium_LRS' })).toEqual({ kind: 'known', value: { kind: 'new', sizeGb: 256, sku: 'Premium_LRS' } });
    expect(m({ dataDiskGiB: 0 })).toEqual({ kind: 'known', value: { kind: 'none' } });
    expect(m({ dataDiskGiB: null }).kind).toBe('unknown');
    expect(m({ dataDiskGiB: undefined }).kind).toBe('unknown');
  });
});
