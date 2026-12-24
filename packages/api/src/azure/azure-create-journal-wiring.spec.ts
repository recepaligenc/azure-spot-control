import { AzureDiskService } from './azure-disk.service';
import { AzureComputeService } from './azure-compute.service';
import type { AccountRef } from './azure-credential';
import type { CreateWriteEvent } from './azure-create-operation';

const account: AccountRef = { subscriptionId: 's1', tenantId: 't1', source: 'sp' };
const vmId = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
const diskPrefix = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/';
const absent = () => Promise.reject(Object.assign(new Error('not found'), { statusCode: 404 }));
function make() {
  const svc = new AzureDiskService(); const order: string[] = []; const events: CreateWriteEvent[] = [];
  let made: string | null = null; let dataDisks: Array<{ managedDisk?: { id?: string } }> = [];
  const journal = async (e: CreateWriteEvent) => { events.push(e); order.push(`${e.phase}:${e.purpose}:${e.receipt.targetId.includes('/disks/') ? 'disk' : 'vm'}`); };
  const complete = <T>(result: T) => ({ toString: () => '{}', pollUntilDone: async () => result });
  const client = {
    virtualMachines: {
      get: jest.fn(async () => ({ id: vmId, location: 'eastus', storageProfile: { dataDisks } })),
      beginUpdate: jest.fn(async (_rg: string, _name: string, body: { storageProfile: { dataDisks: typeof dataDisks } }) => {
        order.push('PATCH'); dataDisks = body.storageProfile.dataDisks; return complete({});
      }),
    },
    disks: {
      get: jest.fn(async (_rg: string, name: string) => made === name ? { id: diskPrefix + name } : absent()),
      beginCreateOrUpdate: jest.fn(async (_rg: string, name: string) => { order.push('PUT'); made = name; return complete({ id: diskPrefix + name }); }),
      beginDelete: jest.fn(async () => { order.push('DELETE'); made = null; return complete(undefined); }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client, journal, events, order };
}

describe('create-box SDK journal wiring', () => {
  afterEach(() => jest.restoreAllMocks());
  it('journals the exact random disk identity before its first write, then records the distinct create and attach operations', async () => {
    const { svc, client, journal, events, order } = make(); let intended = '';
    await svc.attachDisk(account, 'rg', 'box', 32, 'Premium_LRS', undefined, {}, journal, async (name, id) => {
      intended = id; expect(id).toBe(diskPrefix + name); order.push('resource-intent');
    });
    expect(order).toEqual(['resource-intent', 'intent:create:disk', 'PUT', 'accepted:create:disk', 'completed:create:disk',
      'intent:create:vm', 'PATCH', 'accepted:create:vm', 'completed:create:vm']);
    expect(client.disks.beginCreateOrUpdate.mock.calls[0][1]).toMatch(/^box-data-0-[a-f0-9]{8}$/);
    expect(events[0].receipt.targetId).toBe(intended); expect(events[3].receipt.targetId).toBe(vmId);
    expect(events[0].operationId).not.toBe(events[3].operationId); expect(client.disks.beginDelete).not.toHaveBeenCalled();
  });
  it('failed exact resource intent prevents every disk and VM mutation', async () => {
    const { svc, client, journal } = make();
    await expect(svc.attachDisk(account, 'rg', 'box', 32, 'Premium_LRS', undefined, {}, journal, async () => { throw new Error('Mongo unavailable'); })).rejects.toThrow();
    expect(client.disks.beginCreateOrUpdate).not.toHaveBeenCalled(); expect(client.virtualMachines.beginUpdate).not.toHaveBeenCalled(); expect(client.disks.beginDelete).not.toHaveBeenCalled();
  });
  it('journals a failed attachment and the internal compensating delete separately', async () => {
    const { svc, client, journal, events } = make();
    client.virtualMachines.beginUpdate.mockRejectedValueOnce(new Error('attach response lost'));
    await expect(svc.attachDisk(account, 'rg', 'box', 32, 'Premium_LRS', undefined, {}, journal, async () => undefined)).rejects.toThrow();
    expect(events.map((e) => `${e.phase}:${e.purpose}`)).toEqual(['intent:create', 'accepted:create', 'completed:create', 'intent:create', 'intent:delete', 'accepted:delete', 'completed:delete']);
    expect(client.disks.beginDelete).toHaveBeenCalledTimes(1);
  });
  it('a kept disk attachment journals only the VM write and never creates or deletes the disk', async () => {
    const { svc, client, journal, events } = make();
    await svc.attachExistingDisk(account, 'rg', 'box', diskPrefix + 'kept', journal);
    expect(events.map((e) => e.receipt.targetId)).toEqual([vmId, vmId, vmId]);
    expect(client.disks.beginCreateOrUpdate).not.toHaveBeenCalled(); expect(client.disks.beginDelete).not.toHaveBeenCalled();
  });
  it('rechecks the money gate after the durable journal await and refuses a newly disabled live create', async () => {
    const previous = process.env.ALLOW_LIVE_VM_CREATE; process.env.ALLOW_LIVE_VM_CREATE = 'true';
    try {
      const svc = new AzureComputeService(); const beginCreateOrUpdate = jest.fn();
      jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { beginCreateOrUpdate } } as never);
      await expect(svc.createSpotVm(account, { rg: 'rg', name: 'box' } as never, async () => { process.env.ALLOW_LIVE_VM_CREATE = 'false'; })).rejects.toThrow();
      expect(beginCreateOrUpdate).not.toHaveBeenCalled();
    } finally { if (previous === undefined) delete process.env.ALLOW_LIVE_VM_CREATE; else process.env.ALLOW_LIVE_VM_CREATE = previous; }
  });
  it('the money gate still refuses a live VM create before sending or journaling a provider operation', async () => {
    const previous = process.env.ALLOW_LIVE_VM_CREATE; process.env.ALLOW_LIVE_VM_CREATE = 'false';
    try {
      const svc = new AzureComputeService(); const journal = jest.fn();
      await expect(svc.createSpotVm(account, {} as never, journal)).rejects.toThrow(); expect(journal).not.toHaveBeenCalled();
    } finally { if (previous === undefined) delete process.env.ALLOW_LIVE_VM_CREATE; else process.env.ALLOW_LIVE_VM_CREATE = previous; }
  });
});
