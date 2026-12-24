import { AzureComputeService } from './azure-compute.service';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import type { AccountRef } from './azure-credential';

// The scoped-list CONTRACT (wizard-v2 Round-3, codex round-2): the account's STORED RBAC scope drives the VM
// enumeration — `scopeRg` present ⇒ `virtualMachines.list(rg)` (an RG-scoped role may not authorize a
// subscription-wide listAll), absent ⇒ `listAll()`. Pinned here so a refactor can't silently regress the worker,
// the verify probe, or the RG picker back to an always-listAll that 403s on RG-scoped grants.

async function* iter(items: Array<Record<string, unknown>>) {
  yield* items;
}

const managedVm = (id: string, rg: string) => ({
  id: `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.Compute/virtualMachines/${id}`,
  name: id,
  tags: { [TAG.managedBy]: MANAGED_BY_VALUE },
});

function svcWith(vms: Array<Record<string, unknown>>) {
  const svc = new AzureComputeService();
  const client = {
    virtualMachines: {
      list: jest.fn().mockImplementation(() => iter(vms)),
      listAll: jest.fn().mockImplementation(() => iter(vms)),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

const account = (scopeRg?: string | null): AccountRef =>
  ({ subscriptionId: 's1', tenantId: 't1', source: 'sp', spClientId: 'c1', scopeRg }) as AccountRef;

describe('AzureComputeService — the stored scope drives the VM list (list(rg) vs listAll)', () => {
  it('scopeRg present → lists the RESOURCE GROUP, never subscription-wide', async () => {
    const { svc, client } = svcWith([managedVm('v1', 'rg-spot')]);
    const refs = await svc.listManagedVmRefsWithTags(account('rg-spot'));
    expect(client.virtualMachines.list).toHaveBeenCalledWith('rg-spot');
    expect(client.virtualMachines.listAll).not.toHaveBeenCalled();
    expect(refs).toHaveLength(1);
  });

  it('scopeRg absent/null → subscription-wide listAll (the pre-Round-3 behavior, unchanged)', async () => {
    const { svc, client } = svcWith([managedVm('v1', 'rgA')]);
    await svc.listManagedVmRefsWithTags(account(null));
    await svc.listManagedVmRefsWithTags(account(undefined));
    expect(client.virtualMachines.listAll).toHaveBeenCalledTimes(2);
    expect(client.virtualMachines.list).not.toHaveBeenCalled();
  });

  it('the lightweight listManagedVmRefs honors the SAME scope seam (one contract for every consumer)', async () => {
    const { svc, client } = svcWith([managedVm('v1', 'rg-spot')]);
    await svc.listManagedVmRefs(account('rg-spot'));
    expect(client.virtualMachines.list).toHaveBeenCalledWith('rg-spot');
    expect(client.virtualMachines.listAll).not.toHaveBeenCalled();
  });

  it('the managedBy tag gate still applies inside a scoped list (isolation is app-side, scope is Azure-side)', async () => {
    const { svc } = svcWith([managedVm('v1', 'rg-spot'), { id: '/subscriptions/s1/resourceGroups/rg-spot/providers/Microsoft.Compute/virtualMachines/foreign', name: 'foreign', tags: {} }]);
    const refs = await svc.listManagedVmRefsWithTags(account('rg-spot'));
    expect(refs.map((r) => r.name)).toEqual(['v1']);
  });

  // GAP-CONN A2: unmanaged DISCOVERY obeys the same stored scope — an RG-scoped grant must never 403 on
  // discovery because the code insisted on a subscription-wide listAll (the pre-A2 defect).
  it('listUnmanagedVms honors scopeRg (list(rg), never listAll)', async () => {
    const unmanaged = { id: '/subscriptions/s1/resourceGroups/rg-spot/providers/Microsoft.Compute/virtualMachines/old-vm', name: 'old-vm', location: 'westeurope', tags: {}, hardwareProfile: { vmSize: 'Standard_D2s_v3' } };
    const { svc, client } = svcWith([unmanaged, managedVm('v1', 'rg-spot')]);
    const out = await svc.listUnmanagedVms(account('rg-spot'));
    expect(client.virtualMachines.list).toHaveBeenCalledWith('rg-spot');
    expect(client.virtualMachines.listAll).not.toHaveBeenCalled();
    expect(out.map((v) => v.name)).toEqual(['old-vm']); // the managed VM is excluded, the unmanaged one returned
  });

  it('listUnmanagedVms without scopeRg stays subscription-wide (listAll)', async () => {
    const { svc, client } = svcWith([]);
    await svc.listUnmanagedVms(account(null));
    expect(client.virtualMachines.listAll).toHaveBeenCalledTimes(1);
    expect(client.virtualMachines.list).not.toHaveBeenCalled();
  });
});
