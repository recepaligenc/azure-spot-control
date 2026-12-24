import { AzureDiskService } from './azure-disk.service';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;

/** A STATEFUL client: beginUpdateAndWait mutates the VM's dataDisks, and get returns the current state — so the
 *  attachDisk verify-after-PATCH (and the per-attach fresh LUN computation) see committed attachments. */
function svcWith(vmName: string, existingLuns: number[] = []) {
  const svc = new AzureDiskService();
  const created: { rg: string; name: string }[] = [];
  type DataDisk = { lun?: number; managedDisk?: { id?: string } };
  let dataDisks: DataDisk[] = existingLuns.map((lun) => ({ lun }));
  const client = {
    virtualMachines: {
      get: jest.fn(async () => ({ location: 'eastus', storageProfile: { dataDisks: [...dataDisks] } })),
      beginUpdateAndWait: jest.fn(async (_rg: string, _name: string, body: { storageProfile?: { dataDisks?: DataDisk[] } }) => {
        dataDisks = body.storageProfile?.dataDisks ?? dataDisks; // commit the PATCH
        return {};
      }),
    },
    disks: {
      beginCreateOrUpdateAndWait: jest.fn(async (rg: string, name: string) => { created.push({ rg, name }); return { id: `/disks/${name}` }; }),
      // 404 until this name was created: the name-collision preflight (LIFE-1 Part P) must find it absent
      get: jest.fn(async (_rg: string, name: string) => {
        if (!created.some((c) => c.name === name)) throw Object.assign(new Error('NotFound'), { statusCode: 404 });
        return { id: `/disks/${name}` }; // id derived from the unique name
      }),
      beginDeleteAndWait: jest.fn().mockResolvedValue({}),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client, created };
}

describe('AzureDiskService.attachDisk — unique, bounded disk name (codex: no orphan clobber)', () => {
  it('generates a UNIQUE name (random suffix), so a reused LUN never upserts over a prior orphan disk', async () => {
    const { svc, created } = svcWith('vm1');
    await svc.attachDisk(account, 'rg', 'vm1', 32, 'Premium_LRS');
    await svc.attachDisk(account, 'rg', 'vm1', 32, 'Premium_LRS'); // same VM, same free LUN 0 both times
    expect(created).toHaveLength(2);
    expect(created[0].name).not.toBe(created[1].name); // two attaches at the same LUN → DIFFERENT disk names
    expect(created[0].name).toMatch(/^vm1-data-0-[0-9a-f]{8}$/); // vmName-data-<lun>-<randomHex>
  });

  it('keeps the name within Azure\'s 80-char limit even for a max-length (64-char) VM name', async () => {
    const longName = 'v'.repeat(64);
    const { svc, created } = svcWith(longName);
    await svc.attachDisk(account, 'rg', longName, 32, 'Premium_LRS');
    expect(created[0].name.length).toBeLessThanOrEqual(80);
    expect(created[0].name).toMatch(/-data-0-[0-9a-f]{8}$/); // the unique tail survived; the VM-name prefix was truncated
  });
});

describe('AzureDiskService.attachExistingDisk (LIFE-1 Part D4/D5)', () => {
  it('attaches the EXISTING disk at the next free LUN with deleteOption Detach, creating nothing', async () => {
    const { svc, client, created } = svcWith('vm1', [0, 1]);
    await svc.attachExistingDisk(account, 'rg', 'vm1', '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/kept');
    const body = client.virtualMachines.beginUpdateAndWait.mock.calls[0][2] as { storageProfile: { dataDisks: Array<Record<string, unknown>> } };
    expect(body.storageProfile.dataDisks.at(-1)).toEqual({ lun: 2, createOption: 'Attach', managedDisk: { id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/kept' }, deleteOption: 'Detach' });
    expect(created).toEqual([]); // no new billed resource
    expect(client.disks.beginDeleteAndWait).not.toHaveBeenCalled();
  });

  it('is idempotent: a disk already attached to the VM (any id casing) is not attached twice', async () => {
    const { svc, client } = svcWith('vm1');
    const id = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/kept';
    await svc.attachExistingDisk(account, 'rg', 'vm1', id);
    await svc.attachExistingDisk(account, 'rg', 'vm1', id.toUpperCase());
    expect(client.virtualMachines.beginUpdateAndWait).toHaveBeenCalledTimes(1);
  });

  it('a refusal from Azure surfaces typed, and nothing is deleted', async () => {
    const { svc, client } = svcWith('vm1');
    client.virtualMachines.beginUpdateAndWait.mockRejectedValueOnce(Object.assign(new Error('attached elsewhere'), { statusCode: 409, code: 'OperationNotAllowed' }));
    await expect(svc.attachExistingDisk(account, 'rg', 'vm1', '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/kept')).rejects.toThrow(/attach the kept disk failed/);
    expect(client.disks.beginDeleteAndWait).not.toHaveBeenCalled();
  });
});
