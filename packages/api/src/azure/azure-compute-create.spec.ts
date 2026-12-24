import { AzureComputeService } from './azure-compute.service';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const params = {
  rg: 'prov-rg', name: 'spot-new', region: 'eastus', size: 'Standard_F8s_v2',
  image: { publisher: 'Canonical', offer: 'ubuntu', sku: '22_04-lts', version: 'latest' },
  nicId: '/subscriptions/s/resourceGroups/net/providers/Microsoft.Network/networkInterfaces/spot-new-nic',
  adminUsername: 'azureuser', sshPublicKey: 'ssh-rsa AAAA', maxPrice: -1, tags: { [TAG.project]: 'orion' },
};

function svcWith(createResult: unknown | Error) {
  const svc = new AzureComputeService();
  const client = {
    virtualMachines: {
      beginCreateOrUpdate: jest.fn(async (_rg: string, _name: string, body: unknown) => {
        (svcWith as unknown as { lastBody?: unknown }).lastBody = body;
        if (createResult instanceof Error) throw createResult;
        return { pollUntilDone: async () => createResult };
      }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

/**
 * These exercise the create path against a MOCKED SDK, so they must pass the money gate (R5) to reach the logic
 * they are about. Enabling the flag here is safe and is the point of the gate's design: it stands between a run and
 * a REAL create, not between a test and its own mock. Restored afterwards so no other suite inherits it — a
 * leaked-on money gate would be worse than none, since it would read as protection while protecting nothing.
 */
const PREV_CREATE_FLAG = process.env.ALLOW_LIVE_VM_CREATE;
beforeAll(() => { process.env.ALLOW_LIVE_VM_CREATE = 'true'; });
afterAll(() => {
  if (PREV_CREATE_FLAG === undefined) delete process.env.ALLOW_LIVE_VM_CREATE;
  else process.env.ALLOW_LIVE_VM_CREATE = PREV_CREATE_FLAG;
});

describe('AzureComputeService.createSpotVm — spot-only enforced at the SDK boundary', () => {
  it('always sets priority Spot + Deallocate + maxPrice (a created VM can NEVER be on-demand)', async () => {
    const { svc, client } = svcWith({ id: '/subscriptions/s/.../virtualMachines/spot-new' });
    const made = await svc.createSpotVm(account, params);
    expect(made.id).toMatch(/spot-new$/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = client.virtualMachines.beginCreateOrUpdate.mock.calls[0][2] as any;
    expect(body).toMatchObject({ priority: 'Spot', evictionPolicy: 'Deallocate', billingProfile: { maxPrice: -1 } });
    expect(body.tags[TAG.managedBy]).toBe(MANAGED_BY_VALUE); // worker adopts it
    expect(body.tags[TAG.project]).toBe('orion');
    expect(body.osProfile.linuxConfiguration.disablePasswordAuthentication).toBe(true); // SSH-key only, no password
    expect(body.storageProfile.imageReference).toMatchObject({ publisher: 'Canonical', sku: '22_04-lts' });
  });

  it('passes the rendered cloud-init through as osProfile.customData (WATCHER=WIRE, 2026-10-27) — and omits the key without it', async () => {
    const { svc, client } = svcWith({ id: '/subscriptions/s/.../virtualMachines/spot-new' });
    await svc.createSpotVm(account, { ...params, customData: 'I2Nsb3VkLWNvbmZpZw==' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = client.virtualMachines.beginCreateOrUpdate.mock.calls[0][2] as any;
    expect(body.osProfile.customData).toBe('I2Nsb3VkLWNvbmZpZw==');
    const bare = svcWith({ id: '/subscriptions/s/.../virtualMachines/spot-new' });
    await bare.svc.createSpotVm(account, params);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect('customData' in (bare.client.virtualMachines.beginCreateOrUpdate.mock.calls[0][2] as any).osProfile).toBe(false);
  });

  it('LIFE-1 P1: returns the instance id and OS-disk id from the CREATE\'s own answer (never null-faked as something else)', async () => {
    const osDisk = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/spot-new-osdisk';
    const { svc } = svcWith({ id: '/subscriptions/s/.../virtualMachines/spot-new', vmId: 'vm-guid-7', storageProfile: { osDisk: { managedDisk: { id: osDisk } } } });
    expect(await svc.createSpotVm(account, params)).toEqual({ id: '/subscriptions/s/.../virtualMachines/spot-new', vmId: 'vm-guid-7', osDiskId: osDisk });
    const bare = svcWith({ id: '/subscriptions/s/.../virtualMachines/spot-new' });
    expect(await bare.svc.createSpotVm(account, params)).toEqual({ id: '/subscriptions/s/.../virtualMachines/spot-new', vmId: null, osDiskId: null });
  });

  it('propagates a create error (sanitized)', async () => {
    const { svc } = svcWith(new Error('QuotaExceeded'));
    await expect(svc.createSpotVm(account, params)).rejects.toThrow(/create VM failed/i);
  });

  it('passes osDiskGb through as diskSizeGB when given (create-box wizard), omits it otherwise', async () => {
    const { svc, client } = svcWith({ id: '/subscriptions/s/.../virtualMachines/spot-new' });
    await svc.createSpotVm(account, { ...params, osDiskGb: 128 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let body = client.virtualMachines.beginCreateOrUpdate.mock.calls[0][2] as any;
    expect(body.storageProfile.osDisk.diskSizeGB).toBe(128);
    await svc.createSpotVm(account, params); // no osDiskGb → Azure image default, field absent
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    body = client.virtualMachines.beginCreateOrUpdate.mock.calls[1][2] as any;
    expect(body.storageProfile.osDisk.diskSizeGB).toBeUndefined();
  });
});
