import { AzureNetworkService } from './azure-network.service';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { OutOfGrantScopeError } from '../org/capabilities/grant-scope';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const vnetId = '/subscriptions/s1/resourceGroups/net-rg/providers/Microsoft.Network/virtualNetworks/vnet1';
const P = { vnetId, bastionName: 'spot-1-bastion', subnetPrefix: '10.0.255.0/26', region: 'eastus' };

interface Cfg {
  spaces?: string[];
  subnets?: Array<{ name: string; addressPrefix?: string; id?: string }>;
  hostErr?: Error;
}

function svcWith(cfg: Cfg = {}) {
  const spaces = cfg.spaces ?? ['10.0.0.0/16'];
  const subnets = cfg.subnets ?? [{ name: 'default', addressPrefix: '10.0.0.0/24' }];
  const svc = new AzureNetworkService();
  const client = {
    virtualNetworks: { get: jest.fn(async () => ({ addressSpace: { addressPrefixes: spaces }, subnets })) },
    subnets: {
      beginCreateOrUpdateAndWait: jest.fn(async (rg: string, vnet: string, name: string) => ({ id: `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.Network/virtualNetworks/${vnet}/subnets/${name}` })),
    },
    publicIPAddresses: {
      get: jest.fn(async () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); }), // anti-adoption preflight: no pre-existing PIP
      beginCreateOrUpdateAndWait: jest.fn(async (rg: string, name: string, body: unknown) => ({ id: `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.Network/publicIPAddresses/${name}`, _body: body })),
      beginDeleteAndWait: jest.fn(async () => undefined),
    },
    bastionHosts: {
      get: jest.fn(async () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); }), // anti-adoption preflight: no pre-existing host
      beginCreateOrUpdateAndWait: jest.fn(async (rg: string, name: string, body: unknown) => {
        if (cfg.hostErr) throw cfg.hostErr;
        return { id: `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.Network/bastionHosts/${name}`, _body: body };
      }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

describe('AzureNetworkService.provisionBastionHost', () => {
  it('creates the AzureBastionSubnet, a Standard/Static public IP, then the host (all managedBy-tagged)', async () => {
    const { svc, client } = svcWith();
    const id = await svc.provisionBastionHost(account, P);
    expect(id).toMatch(/bastionHosts\/spot-1-bastion$/);
    expect(client.subnets.beginCreateOrUpdateAndWait).toHaveBeenCalledWith('net-rg', 'vnet1', 'AzureBastionSubnet', expect.objectContaining({ addressPrefix: '10.0.255.0/26' }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pipBody = client.publicIPAddresses.beginCreateOrUpdateAndWait.mock.calls[0][2] as any;
    expect(pipBody).toMatchObject({ sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static' });
    expect(pipBody.tags[TAG.managedBy]).toBe(MANAGED_BY_VALUE);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hostBody = client.bastionHosts.beginCreateOrUpdateAndWait.mock.calls[0][2] as any;
    expect(hostBody.ipConfigurations[0].subnet.id).toMatch(/AzureBastionSubnet$/);
    expect(hostBody.tags[TAG.managedBy]).toBe(MANAGED_BY_VALUE);
  });

  it('REUSES an existing AzureBastionSubnet — never rewrites its prefix (review M2)', async () => {
    const { svc, client } = svcWith({ subnets: [{ name: 'AzureBastionSubnet', addressPrefix: '10.0.9.0/26', id: '/x/subnets/AzureBastionSubnet' }] });
    await svc.provisionBastionHost(account, P);
    expect(client.subnets.beginCreateOrUpdateAndWait).not.toHaveBeenCalled(); // reused, not overwritten
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hostBody = client.bastionHosts.beginCreateOrUpdateAndWait.mock.calls[0][2] as any;
    expect(hostBody.ipConfigurations[0].subnet.id).toBe('/x/subnets/AzureBastionSubnet');
  });

  it('REFUSES a prefix outside the VNet address space — clear error, no resource created (review M1)', async () => {
    const { svc, client } = svcWith({ spaces: ['10.1.0.0/16'] }); // 10.0.255.0/26 is NOT inside
    await expect(svc.provisionBastionHost(account, P)).rejects.toThrow(/not within the VNet address space/i);
    expect(client.subnets.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
    expect(client.publicIPAddresses.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });

  it('REFUSES a prefix that overlaps an existing subnet — clear error (review M1)', async () => {
    const { svc } = svcWith({ subnets: [{ name: 'web', addressPrefix: '10.0.255.0/24' }] }); // overlaps 10.0.255.0/26
    await expect(svc.provisionBastionHost(account, P)).rejects.toThrow(/overlaps existing subnet web/i);
  });

  it('CLEANS UP the orphan public IP when the host create fails (review B1)', async () => {
    const { svc, client } = svcWith({ hostErr: new Error('AllocationFailed') });
    await expect(svc.provisionBastionHost(account, P)).rejects.toThrow(/provision Bastion failed/i);
    expect(client.publicIPAddresses.beginDeleteAndWait).toHaveBeenCalledWith('net-rg', 'spot-1-bastion-pip'); // orphan IP deleted
  });

  it('rejects a VNet id it cannot parse — never a half-built deploy', async () => {
    const { svc, client } = svcWith();
    await expect(svc.provisionBastionHost(account, { ...P, vnetId: 'garbage' })).rejects.toThrow(/resolve the VNet/i);
    expect(client.virtualNetworks.get).not.toHaveBeenCalled();
  });

  /**
   * GRANT-1 AC3: creation derives its target group from the VNet id (`net-rg` here) — host, public IP and subnet are all
   * written THERE. An express account bound to another group holds no write there, so the call is refused before any
   * Azure call, not half-way through a billable deploy.
   */
  describe('resource-group-bound express account (GRANT-1 AC3)', () => {
    const boundTo = (rg: string) => ({ subscriptionId: 's1', source: 'sp', listingPolicy: { kind: 'resource-group', resourceGroup: rg } }) as never;

    it('REFUSES a VNet outside the bound group with a typed error — no Azure call at all', async () => {
      const { svc, client } = svcWith();
      const clientFor = jest.spyOn(svc as never, 'clientFor');
      clientFor.mockClear();
      await expect(svc.provisionBastionHost(boundTo('spot-rg'), P)).rejects.toBeInstanceOf(OutOfGrantScopeError);
      expect(clientFor).not.toHaveBeenCalled();
      expect(client.bastionHosts.get).not.toHaveBeenCalled();
      expect(client.virtualNetworks.get).not.toHaveBeenCalled();
      expect(client.publicIPAddresses.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
    });

    it('a VNet INSIDE the bound group proceeds exactly as before (group names compare case-insensitively)', async () => {
      const { svc, client } = svcWith();
      await svc.provisionBastionHost(boundTo('NET-RG'), P);
      expect(client.bastionHosts.beginCreateOrUpdateAndWait).toHaveBeenCalledWith('net-rg', 'spot-1-bastion', expect.anything());
    });

    it('REGRESSION: an account without the policy is not scope-checked here (its own grant decides)', async () => {
      const { svc, client } = svcWith();
      await svc.provisionBastionHost({ subscriptionId: 's1', source: 'sp', scopeRg: 'spot-rg' } as never, P); // RG-bound NON-express
      expect(client.bastionHosts.beginCreateOrUpdateAndWait).toHaveBeenCalled();
    });
  });
});
