import { AzureDiskService } from './azure-disk.service';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;

function svcWith(vm: unknown) {
  const svc = new AzureDiskService();
  const client = {
    virtualMachines: { get: jest.fn().mockResolvedValue(vm) },
    disks: { get: jest.fn().mockResolvedValue({ diskSizeGB: 128, sku: { name: 'Premium_LRS' }, encryption: { type: 'EncryptionAtRestWithPlatformKey' } }) },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

describe('AzureDiskService.listDisks — ephemeral OS detection', () => {
  it('surfaces an EPHEMERAL OS disk (local SSD, no managed id) that would otherwise be invisible', async () => {
    const { svc, client } = svcWith({ storageProfile: { osDisk: { name: 'vm1-osdisk', diskSizeGB: 64, diffDiskSettings: { option: 'Local' } }, dataDisks: [] } });
    const disks = await svc.listDisks(account, 'rg', 'vm1');
    expect(client.disks.get).not.toHaveBeenCalled(); // an ephemeral OS disk is NOT a managed disk
    const os = disks.find((d) => d.role === 'os');
    expect(os).toMatchObject({ ephemeral: true, sku: 'Ephemeral (local SSD)', monthlyCost: 0, sizeGiB: 64 });
    expect(os?.name).toMatch(/ephemeral/);
  });

  it('a normal MANAGED OS disk is ephemeral=false (and reads the managed disk)', async () => {
    const { svc, client } = svcWith({
      storageProfile: { osDisk: { managedDisk: { id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/vm1-os' } }, dataDisks: [] },
    });
    const disks = await svc.listDisks(account, 'rg', 'vm1');
    expect(client.disks.get).toHaveBeenCalled();
    expect(disks.find((d) => d.role === 'os')).toMatchObject({ ephemeral: false, sku: 'Premium_LRS' });
  });
});

describe('AzureDiskService.listDisks — LIFE-1 W6: zones, and whether the app created each data disk', () => {
  const NONCE = 'n' + 'a'.repeat(24);
  const dataId = (name: string) => `/subscriptions/s1/resourceGroups/spot-rg/providers/Microsoft.Compute/disks/${name}`;
  function svcWithDisks(disks: Record<string, unknown>) {
    const svc = new AzureDiskService();
    const client = {
      virtualMachines: { get: jest.fn().mockResolvedValue({ storageProfile: { dataDisks: Object.keys(disks).map((n, lun) => ({ lun, managedDisk: { id: dataId(n) } })) } }) },
      disks: { get: jest.fn(async (_rg: string, name: string) => disks[name]) },
    };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    return svc;
  }
  const made = { managedBy: 'spot-gatekeeper', spotCreatedBy: NONCE };
  it('with a proof, each data disk says whether the app created it; zones are passed through', async () => {
    const svc = svcWithDisks({
      ours: { diskSizeGB: 32, sku: { name: 'StandardSSD_LRS' }, tags: made, zones: ['2'] },
      theirs: { diskSizeGB: 64, sku: { name: 'Premium_LRS' }, tags: { managedBy: 'spot-gatekeeper' } },
    });
    const disks = await svc.listDisks(account, 'spot-rg', 'vm1', { orgNonce: NONCE, scope: { subscriptionId: 's1', rg: 'spot-rg' } });
    expect(disks.find((d) => d.name === 'ours')).toMatchObject({ createdByApp: true, zones: ['2'] });
    expect(disks.find((d) => d.name === 'theirs')).toMatchObject({ createdByApp: false, zones: [] });
  });
  it('without a proof the flag is absent — never a guessed false or true', async () => {
    const svc = svcWithDisks({ ours: { diskSizeGB: 32, sku: { name: 'StandardSSD_LRS' }, tags: made } });
    const [d] = await svc.listDisks(account, 'spot-rg', 'vm1');
    expect('createdByApp' in d).toBe(false);
  });
});
