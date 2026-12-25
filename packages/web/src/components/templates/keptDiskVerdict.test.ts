import { describe, expect, it } from 'vitest';
import type { BoxTemplateV1, KeptDiskV1, KeptDisksViewV1 } from '@idlezero/contracts';
import { keptDiskVerdict } from './keptDiskVerdict';

const known = <T,>(value: T) => ({ kind: 'known' as const, value });
const DISK = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/old-data';
const tpl = (ref: BoxTemplateV1['reference'] = { kind: 'kept', state: 'available' }, dataDisk: BoxTemplateV1['settings']['dataDisk'] = known({ kind: 'kept' as const, diskId: DISK.toLowerCase(), instanceId: 'inst-1', sizeGb: 128, sku: 'StandardSSD_LRS' })): BoxTemplateV1 => ({
  id: 't', versionId: 'v', name: 'old', createdAt: '2026-10-24T00:00:00Z', createdBy: { userId: 'u', label: 'A' },
  source: { boxId: 'b', boxName: 'web', kind: 'real', azureId: '/x', vmId: 'vm', deleteOperationIds: [] },
  settings: {
    accountId: known('ac1'), region: known('eastus'), size: known('S'), priority: known('spot'), maxPrice: known(-1), project: known(null),
    osDiskGb: known(64), publicIp: known(true), dataDisk, sshKey: known({ kind: 'none' }), schedule: known(null),
  },
  os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference: ref,
});
const disk = (over: Partial<KeptDiskV1> = {}): KeptDiskV1 => ({
  id: DISK, name: 'old-data', instanceId: 'INST-1', accountId: 'ac1', accountName: 'acme-prod', sizeGiB: 128, sku: 'StandardSSD_LRS', region: 'eastus', zones: [],
  monthlyCost: 9.6, currency: 'USD', fromBox: null, keptSince: null, deleting: false, ...over,
});
const view = (disks: KeptDiskV1[], unavailable: KeptDisksViewV1['unavailable'] = []): KeptDisksViewV1 => ({ disks, unavailable });
const input = (over: Partial<Parameters<typeof keptDiskVerdict>[0]> = {}) => ({
  template: tpl(), view: view([disk()]), readError: null, accountId: 'ac1', region: 'eastus', priority: 'spot' as const, ...over,
});

describe('keptDiskVerdict — the one-time "Re-attach your old data disk?" question (Q3)', () => {
  it('same instance (ids compared case-insensitively), free, same account, fits → ASK', () => {
    expect(keptDiskVerdict(input())).toMatchObject({ kind: 'ask', disk: { name: 'old-data' } });
  });
  it('a template without a kept disk → not applicable (new / none / unknown data disk)', () => {
    expect(keptDiskVerdict(input({ template: tpl(null, known({ kind: 'none' as const })) }))).toEqual({ kind: 'not-applicable' });
    expect(keptDiskVerdict(input({ template: tpl(null, { kind: 'unknown', reason: 'x' }) }))).toEqual({ kind: 'not-applicable' });
  });
  it.each([
    ['consumed', 'already re-attached'], ['gone', 'no longer exists'], ['reserved', 'held by another start'],
  ] as const)('a %s reference never reaches Azure: a new disk, with the reason', (state, text) => {
    const v = keptDiskVerdict(input({ template: tpl({ kind: 'kept', state }), view: null }));
    expect(v).toMatchObject({ kind: 'new-disk' });
    expect((v as { reason: string }).reason).toMatch(new RegExp(text));
  });
  it('the disk is not in the kept list any more → new disk', () => {
    expect(keptDiskVerdict(input({ view: view([]) }))).toMatchObject({ kind: 'new-disk', reason: expect.stringMatching(/no longer in the list/) });
  });
  it('another instance sits at the address (deleted and created again) → new disk, said so', () => {
    expect(keptDiskVerdict(input({ view: view([disk({ instanceId: 'inst-2' })]) }))).toMatchObject({ kind: 'new-disk', reason: expect.stringMatching(/different disk/) });
  });
  it('Azure is deleting it / it belongs to another account / it does not fit the region → new disk with that reason', () => {
    expect(keptDiskVerdict(input({ view: view([disk({ deleting: true })]) }))).toMatchObject({ kind: 'new-disk', reason: expect.stringMatching(/deleting/) });
    expect(keptDiskVerdict(input({ accountId: 'ac2' }))).toMatchObject({ kind: 'new-disk', reason: expect.stringMatching(/belongs to acme-prod/) });
    expect(keptDiskVerdict(input({ region: 'westeurope' }))).toMatchObject({ kind: 'new-disk', reason: expect.stringMatching(/does not fit/) });
    expect(keptDiskVerdict(input({ view: view([disk({ zones: ['1'] })]) }))).toMatchObject({ kind: 'new-disk' }); // zonal LRS: a new box has no zone
  });
  it('a disk held by another operation is not offered: a new disk, with who holds it and since when (design §3.3 (d))', () => {
    const v = keptDiskVerdict(input({ view: view([disk({ heldBy: { purpose: 'attach', since: '2026-10-27T20:40:00Z' } })]) }));
    expect(v).toMatchObject({ kind: 'new-disk', reason: expect.stringMatching(/held by an attach to a box since 27 Oct 2026/) });
    // a hold that is explicitly null is no hold
    expect(keptDiskVerdict(input({ view: view([disk({ heldBy: null })]) }))).toMatchObject({ kind: 'ask' });
  });
  it('an on-demand box is refused with the reason (AC4)', () => {
    expect(keptDiskVerdict(input({ priority: 'on-demand' }))).toMatchObject({ kind: 'new-disk', reason: expect.stringMatching(/on-demand/) });
  });
  it('an unreadable list is UNKNOWN (re-attach off, never a guess): a failed read, an unreadable account, and "not read yet"', () => {
    expect(keptDiskVerdict(input({ view: null, readError: 'network down' }))).toMatchObject({ kind: 'unknown', reason: expect.stringMatching(/network down/) });
    expect(keptDiskVerdict(input({ view: view([], [{ accountId: 'ac1', accountName: 'acme-prod', reason: 'forbidden' }]) }))).toMatchObject({ kind: 'unknown', reason: expect.stringMatching(/kept disks of acme-prod/) });
    expect(keptDiskVerdict(input({ view: null }))).toMatchObject({ kind: 'unknown' });
  });
});
