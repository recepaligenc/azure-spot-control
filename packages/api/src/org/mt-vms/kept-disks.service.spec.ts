/**
 * Kept disks (LIFE-1 Part D2–D5, owner decisions DISKS=CHOOSE, REUSE=ATTACH): only app-created, unattached disks in
 * an account's resource group are listed, deleted or attached; the delete is bound to the name AND instance the person
 * saw; placement must fit; an unreadable account is reported, never silently dropped; an unknown price is null, never 0.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { MANAGED_BY_VALUE, TAG } from '../../azure/vm-tags';
import { AzureOperationError } from '../../azure/azure-error';
import type { OrgContext } from '../org.service';
import { placementFits } from './kept-disk-placement';
import { isKept, KeptDisksService } from './kept-disks.service';

const ctx = { orgId: 'o1', userId: 'u1', role: 'org-admin' } as OrgContext;
const NONCE = 'naaaaaaaaaaaaaaaaaaaaaaaa';
const RG = 'spot-rg';
const SUB = 'sub-1';
const diskId = (name: string, rg = RG, sub = SUB) => `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Compute/disks/${name}`;
const ACCT = { _id: 'a1', name: 'Azure one', subscriptionId: SUB, scopeRg: RG, spOrgNonce: NONCE };
const appTags = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE };
const disk = (name: string, over: Record<string, unknown> = {}) => ({
  id: diskId(name), name, instanceId: `uid-${name}`, tags: appTags, provisioningState: 'Succeeded', attachedTo: null,
  diskState: 'Unattached', sizeGiB: 32, sku: 'Premium_LRS', location: 'westeurope', zones: [] as string[], ...over,
});

function make(over: { disks?: unknown[]; listThrows?: Error; read?: unknown; vm?: unknown; rate?: unknown; del?: jest.Mock; accounts?: unknown[] } = {}) {
  const azure = {
    listDisksInGroup: jest.fn(async () => { if (over.listThrows) throw over.listThrows; return over.disks ?? []; }),
    readResource: jest.fn(async () => ('read' in over ? over.read : disk('box-data'))),
    readVm: jest.fn(async () => ('vm' in over ? over.vm : { location: 'westeurope', zones: [] })),
    deleteResource: over.del ?? jest.fn(async () => undefined),
  };
  const ops = {
    keptFrom: jest.fn(async () => new Map([[diskId('box-data').toLowerCase(), { boxName: 'old-box', operationId: 'op_7', at: new Date('2026-10-07T10:00:00Z') }]])),
    accountKeptDisks: jest.fn(async () => false),
  };
  const rates = { getDiskMonthly: jest.fn(async () => ('rate' in over ? over.rate : { rate: 5.28, currency: 'USD' })) };
  const audit = { append: jest.fn(async () => ({})) };
  const disks = { attachExistingDisk: jest.fn(async () => undefined) };
  const accounts = { list: jest.fn(async () => over.accounts ?? [ACCT]) };
  const creds = { toAccountRef: jest.fn(async () => ({ subscriptionId: SUB })) };
  const svc = new KeptDisksService(accounts as never, creds as never, azure as never, ops as never, rates as never, audit as never, disks as never);
  return { svc, azure, ops, rates, audit, disks };
}

describe('placementFits (Part D4/D5)', () => {
  it.each([
    [{ location: 'westeurope', zones: [], sku: 'Premium_LRS' }, { location: 'West Europe', zones: [] }, true],
    [{ location: 'westeurope', zones: [], sku: 'Premium_LRS' }, { location: 'westeurope', zones: ['1'] }, false],
    [{ location: 'westeurope', zones: ['2'], sku: 'Premium_LRS' }, { location: 'westeurope', zones: ['2'] }, true],
    [{ location: 'westeurope', zones: ['2'], sku: 'Premium_LRS' }, { location: 'westeurope', zones: ['1'] }, false],
    [{ location: 'westeurope', zones: ['2'], sku: 'Premium_LRS' }, { location: 'westeurope', zones: [] }, false],
    [{ location: 'westeurope', zones: [], sku: 'Premium_ZRS' }, { location: 'westeurope', zones: ['3'] }, true],
    [{ location: 'westeurope', zones: [], sku: 'Premium_ZRS' }, { location: 'northeurope', zones: [] }, false],
    [{ location: null, zones: [], sku: 'Premium_LRS' }, { location: null, zones: [] }, false],
  ])('%o on %o → %s', (d, vm, ok) => {
    expect(placementFits(d, vm).ok).toBe(ok);
  });
});

describe('KeptDisksService.list', () => {
  it('lists only app-created, unattached disks, with price and the box they came from', async () => {
    const h = make({ disks: [
      disk('box-data'),
      disk('attached', { attachedTo: '/x/vm', diskState: 'Attached' }),
      disk('attaching', { diskState: 'Reserved' }),
      disk('foreign', { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE } }), // adoption-stamped only
    ] });
    const view = await h.svc.list(ctx);
    expect(view.disks.map((d) => d.name)).toEqual(['box-data']);
    expect(view.disks[0]).toMatchObject({ instanceId: 'uid-box-data', monthlyCost: 5.28, currency: 'USD', fromBox: { name: 'old-box', operationId: 'op_7' }, keptSince: '2026-10-07T10:00:00.000Z', accountId: 'a1' });
    expect(view.unavailable).toEqual([]);
  });

  it('an unknown price is null — never 0', async () => {
    const h = make({ disks: [disk('box-data')], rate: null });
    expect((await h.svc.list(ctx)).disks[0].monthlyCost).toBeNull();
  });

  it('an account that cannot be read is listed as unavailable, not silently dropped', async () => {
    const h = make({ listThrows: new AzureOperationError('list the disks', 'forbidden', 'list the disks failed: no permission', 403, 'AuthorizationFailed') });
    const view = await h.svc.list(ctx);
    expect(view.disks).toEqual([]);
    expect(view.unavailable).toEqual([{ accountId: 'a1', accountName: 'Azure one', reason: expect.any(String) }]);
  });

  it('an account without a granted resource group is not listed (boxes are only ever created in one)', async () => {
    const h = make({ accounts: [{ ...ACCT, scopeRg: null }] });
    expect(await h.svc.list(ctx)).toEqual({ disks: [], unavailable: [] });
    expect(h.azure.listDisksInGroup).not.toHaveBeenCalled();
  });

  it('W5-E2: …unless a Delete kept disks for it — then it is reported unavailable, never silently empty', async () => {
    const h = make({ accounts: [{ ...ACCT, scopeRg: null }] });
    h.ops.accountKeptDisks.mockResolvedValue(true);
    const view = await h.svc.list(ctx);
    expect(view.unavailable).toEqual([{ accountId: 'a1', accountName: 'Azure one', reason: expect.stringMatching(/no resource group/) }]);
  });

  it('W5-E3: the origin lookup is asked with each disk\'s instance id', async () => {
    const h = make({ disks: [disk('box-data')] });
    await h.svc.list(ctx);
    expect(h.ops.keptFrom).toHaveBeenCalledWith(ctx, [{ id: diskId('box-data'), instanceId: 'uid-box-data' }]);
  });
});

describe('LIFE-1 W6 — KeptDiskV1.deleting and the identity-bound status read', () => {
  it('the list says `deleting` from Azure\'s own provisioning state', async () => {
    const h = make({ disks: [disk('box-data', { provisioningState: 'Deleting' }), disk('other')] });
    const view = await h.svc.list(ctx);
    expect(view.disks.find((d) => d.name === 'box-data')?.deleting).toBe(true);
    expect(view.disks.find((d) => d.name === 'other')?.deleting).toBe(false);
  });

  it('gone: Azure answers 404 for that id', async () => {
    const h = make({ read: null });
    await expect(h.svc.status(ctx, diskId('box-data'), 'uid-box-data')).resolves.toEqual({ state: 'gone', attachedTo: null });
  });

  it('gone: the id now holds a DIFFERENT instance (the deleted one no longer exists)', async () => {
    const h = make({ read: disk('box-data', { instanceId: 'uid-new' }) });
    await expect(h.svc.status(ctx, diskId('box-data'), 'uid-box-data')).resolves.toEqual({ state: 'gone', attachedTo: null });
  });

  it('deleting: that instance is there and Azure reports `Deleting`', async () => {
    const h = make({ read: disk('box-data', { provisioningState: 'Deleting' }) });
    await expect(h.svc.status(ctx, diskId('box-data'), 'uid-box-data')).resolves.toEqual({ state: 'deleting', attachedTo: null });
  });

  it('present: still there, no delete in progress — and attached says where (it is not "deleted" because it left the list)', async () => {
    const h = make({ read: disk('box-data') });
    await expect(h.svc.status(ctx, diskId('box-data'), 'uid-box-data')).resolves.toEqual({ state: 'present', attachedTo: null });
    const att = make({ read: disk('box-data', { attachedTo: '/subscriptions/sub-1/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/vm2', diskState: 'Attached' }) });
    await expect(att.svc.status(ctx, diskId('box-data'), 'uid-box-data')).resolves.toMatchObject({ state: 'present', attachedTo: expect.stringMatching(/vm2$/) });
  });

  it('a disk read WITHOUT an instance id is an error, never "gone" (same-vs-different cannot be shown)', async () => {
    const h = make({ read: disk('box-data', { instanceId: null }) });
    await expect(h.svc.status(ctx, diskId('box-data'), 'uid-box-data')).rejects.toBeInstanceOf(ConflictException);
  });

  it('a failed read is the typed error, never a state', async () => {
    const h = make();
    h.azure.readResource.mockRejectedValueOnce(new AzureOperationError('read the disk', 'network', 'down'));
    await expect(h.svc.status(ctx, diskId('box-data'), 'uid-box-data')).rejects.toBeInstanceOf(AzureOperationError);
  });

  it('W6 review G1: a disk this org did not create is never described — its existence, identity and attachment stay unsaid', async () => {
    const foreign = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'nbbbbbbbbbbbbbbbbbbbbbbbb', [TAG.spotCreatedBy]: 'nbbbbbbbbbbbbbbbbbbbbbbbb' };
    // the asked-for instance is not there: "gone" — the same answer as an empty address, so nothing is revealed
    const other = make({ read: disk('box-data', { tags: foreign, instanceId: 'uid-theirs' }) });
    await expect(other.svc.status(ctx, diskId('box-data'), 'uid-guess')).resolves.toEqual({ state: 'gone', attachedTo: null });
    // the same instance (or one without identity), but not this org's: not found — never present / deleting / attachedTo
    const same = make({ read: disk('box-data', { tags: foreign, attachedTo: '/x/vm9' }) });
    await expect(same.svc.status(ctx, diskId('box-data'), 'uid-box-data')).rejects.toBeInstanceOf(NotFoundException);
    const noid = make({ read: disk('box-data', { tags: foreign, instanceId: null }) });
    await expect(noid.svc.status(ctx, diskId('box-data'), 'uid-box-data')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('scoped like the delete: another subscription or resource group → 404, and Azure is never asked', async () => {
    const h = make();
    await expect(h.svc.status(ctx, diskId('box-data', 'other-rg'), 'uid-box-data')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.status(ctx, diskId('box-data', RG, 'sub-2'), 'uid-box-data')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.status(ctx, 'not-an-id', 'uid-box-data')).rejects.toBeInstanceOf(BadRequestException);
    expect(h.azure.readResource).not.toHaveBeenCalled();
  });
});

describe('KeptDisksService.delete (Part D3)', () => {
  const id = diskId('box-data');
  it('deletes after a fresh read matches name, instance, marker and unattached; audits', async () => {
    const h = make();
    await expect(h.svc.delete(ctx, id, 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'deleted' });
    expect(h.azure.deleteResource).toHaveBeenCalledWith(expect.anything(), 'disk', id, expect.any(Function));
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'kept-disk-deleted' }));
  });

  it.each([
    ['a disk outside every account of this org → 404', diskId('box-data', 'someone-elses-rg'), 'box-data', 'uid-box-data', undefined, NotFoundException],
    ['the typed name does not match → 400', id, 'box-dat', 'uid-box-data', undefined, BadRequestException],
    ['a different instance at that address → 409', id, 'box-data', 'uid-OLD', undefined, ConflictException],
    ['not created by the app → 409', id, 'box-data', 'uid-box-data', disk('box-data', { tags: {} }), ConflictException],
    ['attached meanwhile → 409', id, 'box-data', 'uid-box-data', disk('box-data', { attachedTo: '/x/vm', diskState: 'Attached' }), ConflictException],
    ['gone → 404', id, 'box-data', 'uid-box-data', null, NotFoundException],
  ])('%s, and nothing is deleted', async (_w, theId, name, uid, read, err) => {
    const h = make(read === undefined ? {} : { read });
    await expect(h.svc.delete(ctx, theId, name, uid)).rejects.toBeInstanceOf(err);
    expect(h.azure.deleteResource).not.toHaveBeenCalled();
  });

  it('Azure accepted but the wait broke off → "accepted", never claimed as deleted', async () => {
    const del = jest.fn(async () => { throw Object.assign(new AzureOperationError('delete the disk', 'network', 'x', null, null), { phase: 'poll' }); });
    const h = make({ del });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'accepted' });
  });

  it('a refused delete surfaces as the typed error', async () => {
    const del = jest.fn(async () => { throw Object.assign(new AzureOperationError('delete the disk', 'forbidden', 'no', 403, 'AuthorizationFailed'), { phase: 'send' }); });
    const h = make({ del });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).rejects.toBeInstanceOf(AzureOperationError);
    expect(h.audit.append).not.toHaveBeenCalled();
  });
});

describe('KeptDisksService.attachToBox (Part D4) and assertUsableForNewBox (Part D5)', () => {
  const box = { azureId: '/subscriptions/sub-1/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/b', name: 'b', resourceGroup: RG };
  it('attaches a fitting kept disk by a narrow attach, and audits', async () => {
    const h = make();
    await h.svc.attachToBox(ctx, ACCT as never, {} as never, box, diskId('box-data'));
    expect(h.disks.attachExistingDisk).toHaveBeenCalledWith({}, RG, 'b', diskId('box-data'));
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'disk-attached-existing' }));
  });

  it.each([
    ['another resource group', diskId('box-data', 'other-rg'), {}, NotFoundException],
    ['not a kept disk (attached elsewhere)', diskId('box-data'), { read: disk('box-data', { attachedTo: '/x/other', diskState: 'Attached' }) }, ConflictException],
    ['not created by the app', diskId('box-data'), { read: disk('box-data', { tags: {} }) }, ConflictException],
    ['a placement that does not fit (zonal disk, regional box)', diskId('box-data'), { read: disk('box-data', { zones: ['1'] }) }, ConflictException],
    ['another region', diskId('box-data'), { vm: { location: 'northeurope', zones: [] } }, ConflictException],
  ])('refuses %s, attaching nothing', async (_w, id, over, err) => {
    const h = make(over as never);
    await expect(h.svc.attachToBox(ctx, ACCT as never, {} as never, box, id)).rejects.toBeInstanceOf(err);
    expect(h.disks.attachExistingDisk).not.toHaveBeenCalled();
  });

  it('a new box: a regional kept disk in the same region is usable; zonal / other region / attached / foreign are refused', async () => {
    await expect(make().svc.assertUsableForNewBox(ctx, ACCT as never, diskId('box-data'), 'westeurope')).resolves.toEqual({ instanceId: 'uid-box-data' });
    await expect(make({ read: disk('box-data', { zones: ['1'] }) }).svc.assertUsableForNewBox(ctx, ACCT as never, diskId('box-data'), 'westeurope')).rejects.toBeInstanceOf(BadRequestException);
    await expect(make().svc.assertUsableForNewBox(ctx, ACCT as never, diskId('box-data'), 'northeurope')).rejects.toBeInstanceOf(BadRequestException);
    await expect(make({ read: disk('box-data', { diskState: 'Attached', attachedTo: '/x' }) }).svc.assertUsableForNewBox(ctx, ACCT as never, diskId('box-data'), 'westeurope')).rejects.toBeInstanceOf(BadRequestException);
    await expect(make().svc.assertUsableForNewBox(ctx, ACCT as never, diskId('box-data', RG, 'other-sub'), 'westeurope')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('isKept requires all three: unattached, Unattached state, app creation marker', () => {
    expect(isKept(disk('a') as never, NONCE)).toBe(true);
    expect(isKept(disk('a', { diskState: 'ActiveSAS' }) as never, NONCE)).toBe(false);
    expect(isKept(disk('a') as never, 'other-org')).toBe(false);
  });
});
