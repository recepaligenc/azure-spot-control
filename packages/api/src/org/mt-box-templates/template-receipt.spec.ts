import { applyIdentityBoundChoice, receiptMatches } from './template-receipt';

const real = { source: { boxId: 'b1', boxName: 'box', kind: 'real' as const, azureId: '/subscriptions/s/vm1', vmId: 'guid-1', deleteOperationIds: [] } };
const mock = { source: { boxId: 'b2', boxName: 'box', kind: 'mock' as const, azureId: '/subscriptions/mock/vm2', vmId: '', deleteOperationIds: [] } };

describe('receiptMatches — a delete is bound to the machine the template was saved from (AC1)', () => {
  it('matches the exact real machine', () => {
    expect(receiptMatches(real, { boxId: 'b1', azureId: '/subscriptions/s/vm1', vmId: 'guid-1', kind: 'real' })).toBe(true);
  });
  it('refuses another box, another ARM id, or a REPLACED instance (same address, new vmId)', () => {
    expect(receiptMatches(real, { boxId: 'b9', azureId: '/subscriptions/s/vm1', vmId: 'guid-1', kind: 'real' })).toBe(false);
    expect(receiptMatches(real, { boxId: 'b1', azureId: '/subscriptions/s/OTHER', vmId: 'guid-1', kind: 'real' })).toBe(false);
    expect(receiptMatches(real, { boxId: 'b1', azureId: '/subscriptions/s/vm1', vmId: 'guid-2', kind: 'real' })).toBe(false);
  });
  it('has NO null branch: a missing vmId on either side never matches', () => {
    expect(receiptMatches(real, { boxId: 'b1', azureId: '/subscriptions/s/vm1', vmId: null, kind: 'real' })).toBe(false);
    expect(receiptMatches(real, { boxId: 'b1', azureId: '/subscriptions/s/vm1', vmId: '', kind: 'real' })).toBe(false);
    expect(receiptMatches({ source: { ...real.source, vmId: '' } }, { boxId: 'b1', azureId: '/subscriptions/s/vm1', vmId: '', kind: 'real' })).toBe(false);
  });
  it('matches a mock box by box id + ARM id only, and never a real template against a mock target (or the reverse)', () => {
    expect(receiptMatches(mock, { boxId: 'b2', azureId: '/subscriptions/mock/vm2', vmId: null, kind: 'mock' })).toBe(true);
    expect(receiptMatches(mock, { boxId: 'b2', azureId: '/subscriptions/mock/vm2', vmId: 'guid', kind: 'real' })).toBe(false);
    expect(receiptMatches(real, { boxId: 'b1', azureId: '/subscriptions/s/vm1', vmId: 'guid-1', kind: 'mock' })).toBe(false);
  });
});

describe('applyIdentityBoundChoice — F1-01: the choice applies ONLY to the disks the dialog showed', () => {
  const D = (id: string, instanceId: string | null) => ({ id, instanceId });
  const E = D('/subscriptions/s/disks/E', 'iE');
  const Dd = D('/subscriptions/s/disks/D', 'iD');

  it('deletes the listed disk and KEEPS one that appeared after the person confirmed (the AC15 (vi) sequence)', () => {
    const out = applyIdentityBoundChoice('delete', [{ id: '/subscriptions/s/disks/e', instanceId: 'iE' }], [E, Dd]);
    expect(out.map((o) => [o.disk.id.split('/').pop(), o.decision])).toEqual([['E', 'delete'], ['D', 'keep-unlisted']]);
  });
  it('an empty list with choice delete deletes nothing', () => {
    expect(applyIdentityBoundChoice('delete', [], [E, Dd]).every((o) => o.decision === 'keep-unlisted')).toBe(true);
  });
  it('a listed id with a DIFFERENT instance (replaced disk) is not the disk that was shown', () => {
    const out = applyIdentityBoundChoice('delete', [{ id: E.id, instanceId: 'other' }], [E]);
    expect(out[0].decision).toBe('keep-unlisted');
  });
  it('a disk with no instance id never matches a listed one', () => {
    expect(applyIdentityBoundChoice('delete', [{ id: E.id, instanceId: 'iE' }], [D(E.id, null)])[0].decision).toBe('keep-unlisted');
  });
  it('choice keep keeps listed disks by choice', () => {
    expect(applyIdentityBoundChoice('keep', [{ id: E.id, instanceId: 'iE' }], [E])[0].decision).toBe('keep-by-choice');
  });
});
