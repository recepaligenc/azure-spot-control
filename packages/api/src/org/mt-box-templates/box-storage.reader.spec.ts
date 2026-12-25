import { ConflictException } from '@nestjs/common';
import { AzureBoxStorageReader, AzureKeptDiskReader } from './box-storage.reader';
import { AzureOperationError } from '../../azure/azure-error';
import type { OrgContext } from '../org.service';

const ctx = { userId: 'u', orgId: 'o1', role: 'org-admin', subtreeIds: ['o1'] } as OrgContext;
const SUB = '11111111-1111-1111-1111-111111111111';
const RG = 'rg';
const NONCE = 'naaaaaaaaaaaaaaaaaaaaaaaa';
const vmId = `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/virtualMachines/box`;
const diskId = (n: string) => `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${n}`;
const acct = { _id: 'acc1', name: 'a', subscriptionId: SUB, scopeRg: RG, spOrgNonce: NONCE };
const ours = { managedBy: 'spot-gatekeeper', spotOrg: NONCE, spotCreatedBy: NONCE };

function fixture(over: { vm?: unknown; nics?: Record<string, unknown>; res?: Record<string, unknown>; acct?: unknown } = {}) {
  const azure = {
    readVm: jest.fn(async () => ('vm' in over ? over.vm : { vmId: 'guid-1', osDisk: { id: diskId('os') }, dataDisks: [{ id: diskId('d1') }], nics: [{ id: 'nic1' }] })),
    readNic: jest.fn(async (_a: unknown, id: string) => over.nics?.[id] ?? { ipConfigs: [{ publicIpId: '/ip1' }] }),
    readResource: jest.fn(async (_a: unknown, _k: string, id: string) => (over.res && id in over.res ? over.res[id] : null)),
  };
  const accounts = { get: jest.fn(async () => ('acct' in over ? over.acct : acct)) };
  const creds = { toAccountRef: jest.fn(async () => ({ subscriptionId: SUB })) };
  return { azure, accounts, creds, reader: new AzureBoxStorageReader(accounts as never, creds as never, azure as never) };
}
const disk = (n: string, over: Record<string, unknown> = {}) => ({ id: diskId(n), name: n, instanceId: `inst-${n}`, tags: ours, sizeGiB: 128, sku: 'Premium_LRS', ...over });

describe('AzureBoxStorageReader — the same reads the delete executor uses (design §3.2)', () => {
  it('a MOCK box is never read from Azure', async () => {
    const f = fixture();
    expect(await f.reader.read(ctx, { azureId: '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/x', accountId: 'acc1', resourceGroup: 'spot-rg' })).toEqual({ kind: 'mock' });
    expect(f.azure.readVm).not.toHaveBeenCalled();
    expect(f.accounts.get).not.toHaveBeenCalled();
  });

  it('a REAL box: the VM instance id, the system disk size, a public IP, and each data disk with the app-created rule', async () => {
    const f = fixture({ res: { [diskId('os')]: disk('os', { sizeGiB: 100 }), [diskId('d1')]: disk('d1') } });
    const out = await f.reader.read(ctx, { azureId: vmId, accountId: 'acc1', resourceGroup: RG });
    expect(out).toEqual({
      kind: 'real', vmId: 'guid-1', osDiskGb: 100, publicIp: true,
      dataDisks: [{ id: diskId('d1'), instanceId: 'inst-d1', sizeGb: 128, sku: 'Premium_LRS', createdByApp: true }],
    });
  });

  it('a data disk without the app\'s creation marker, or outside the account\'s resource group, is NOT createdByApp', async () => {
    const f = fixture({ res: { [diskId('os')]: disk('os'), [diskId('d1')]: disk('d1', { tags: { managedBy: 'spot-gatekeeper' } }) } });
    expect((await f.reader.read(ctx, { azureId: vmId, accountId: 'acc1', resourceGroup: RG }) as { dataDisks: Array<{ createdByApp: boolean }> }).dataDisks[0].createdByApp).toBe(false);
    const g = fixture({ res: { [diskId('os')]: disk('os'), [diskId('d1')]: disk('d1', { id: `/subscriptions/${SUB}/resourceGroups/OTHER/providers/Microsoft.Compute/disks/d1` }) } });
    expect((await g.reader.read(ctx, { azureId: vmId, accountId: 'acc1', resourceGroup: RG }) as { dataDisks: Array<{ createdByApp: boolean }> }).dataDisks[0].createdByApp).toBe(false);
  });

  it('no public IP on any NIC → publicIp false; no OS disk readable → osDiskGb null', async () => {
    const f = fixture({ nics: { nic1: { ipConfigs: [{ publicIpId: null }] } }, res: {} });
    expect(await f.reader.read(ctx, { azureId: vmId, accountId: 'acc1', resourceGroup: RG })).toMatchObject({ publicIp: false, osDiskGb: null, dataDisks: [] });
  });

  it('refuses (409) when the account is gone or the VM is no longer in Azure — nothing is guessed', async () => {
    await expect(fixture({ acct: null }).reader.read(ctx, { azureId: vmId, accountId: 'acc1', resourceGroup: RG })).rejects.toBeInstanceOf(ConflictException);
    await expect(fixture({ vm: null }).reader.read(ctx, { azureId: vmId, accountId: 'acc1', resourceGroup: RG })).rejects.toBeInstanceOf(ConflictException);
  });

  it('an Azure read failure PROPAGATES unchanged (the edge maps it to 502); it is never swallowed into an empty list', async () => {
    const f = fixture();
    f.azure.readVm.mockRejectedValue(new AzureOperationError('read the VM', 'network', 'unreachable'));
    await expect(f.reader.read(ctx, { azureId: vmId, accountId: 'acc1', resourceGroup: RG })).rejects.toBeInstanceOf(AzureOperationError);
  });
});

describe('AzureKeptDiskReader — the Start-again eligibility read', () => {
  const mk = (res: unknown, a: unknown = acct) => {
    const azure = { readResource: jest.fn(async () => res) };
    return new AzureKeptDiskReader({ get: async () => a } as never, { toAccountRef: async () => ({}) } as never, azure as never);
  };
  const unattached = { id: diskId('k'), name: 'k', instanceId: 'i1', tags: ours, attachedTo: null, diskState: 'Unattached', provisioningState: 'Succeeded', sizeGiB: 64, sku: 'Premium_LRS', location: 'eastus', zones: [] };

  it('an unattached app-made disk in the right region is kept and fits', async () => {
    expect(await mk(unattached).read(ctx, 'acc1', diskId('k'), 'eastus')).toMatchObject({ state: 'present', isKept: true, deleting: false, fit: { ok: true }, instanceId: 'i1' });
  });
  it('a disk in another region does not fit, with the reason', async () => {
    expect(await mk({ ...unattached, location: 'westeurope' }).read(ctx, 'acc1', diskId('k'), 'eastus')).toMatchObject({ fit: { ok: false, reason: expect.stringContaining('westeurope') } });
  });
  it('an attached disk is not kept; a Deleting disk says so', async () => {
    expect(await mk({ ...unattached, attachedTo: '/vm', diskState: 'Attached' }).read(ctx, 'acc1', diskId('k'), 'eastus')).toMatchObject({ isKept: false });
    expect(await mk({ ...unattached, provisioningState: 'Deleting' }).read(ctx, 'acc1', diskId('k'), 'eastus')).toMatchObject({ deleting: true });
  });
  it('404 → gone; an unknown account or an id outside the account\'s resource group → unreadable (never a guess)', async () => {
    expect(await mk(null).read(ctx, 'acc1', diskId('k'), 'eastus')).toEqual({ state: 'gone' });
    expect(await mk(unattached, null).read(ctx, 'acc1', diskId('k'), 'eastus')).toMatchObject({ state: 'unreadable' });
    expect(await mk(unattached).read(ctx, 'acc1', `/subscriptions/${SUB}/resourceGroups/OTHER/providers/Microsoft.Compute/disks/k`, 'eastus')).toMatchObject({ state: 'unreadable' });
    expect(await mk(unattached).read(ctx, 'acc1', '/etc/passwd', 'eastus')).toMatchObject({ state: 'unreadable' });
    expect(await mk(unattached, { ...acct, scopeRg: null }).read(ctx, 'acc1', diskId('k'), 'eastus')).toMatchObject({ state: 'unreadable' });
  });
});
