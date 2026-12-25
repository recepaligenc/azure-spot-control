import { AzureNetworkService } from './azure-network.service';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';

const account = { id: 'a1', subscriptionId: 's1', source: 'sp' } as never;
const NONCE = 'naaaaaaaaaaaaaaaaaaaaaaaa';

/** A fake NetworkManagementClient covering just the vnet/subnet surface ensureVnetSubnet touches. */
function svcWith(opts: { vnet?: { tags?: Record<string, string> } | null; subnet?: { id: string } | null }) {
  const svc = new AzureNetworkService();
  const notFound = () => Object.assign(new Error('NotFound'), { statusCode: 404 });
  const client = {
    virtualNetworks: {
      get: jest.fn(async () => {
        if (!opts.vnet) throw notFound();
        return opts.vnet;
      }),
      beginCreateOrUpdateAndWait: jest.fn(async (_rg: string, _name: string, body: { tags?: Record<string, string> }) => body),
    },
    subnets: {
      get: jest.fn(async () => {
        if (!opts.subnet) throw notFound();
        return opts.subnet;
      }),
      beginCreateOrUpdateAndWait: jest.fn(async () => ({ id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/spot-vnet/subnets/default' })),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

describe('AzureNetworkService.ensureVnetSubnet — create-box network plumbing (design §3.2.4)', () => {
  it('creates spot-vnet + default subnet when absent, tagged managedBy + org nonce', async () => {
    const { svc, client } = svcWith({ vnet: null, subnet: null });
    const subnetId = await svc.ensureVnetSubnet(account, 'rg', 'eastus', NONCE);
    expect(subnetId).toMatch(/subnets\/default$/);
    const vnetBody = client.virtualNetworks.beginCreateOrUpdateAndWait.mock.calls[0][2] as { tags?: Record<string, string> };
    expect(vnetBody.tags?.[TAG.managedBy]).toBe(MANAGED_BY_VALUE);
    expect(vnetBody.tags?.[TAG.spotOrg]).toBe(NONCE);
    expect(client.subnets.beginCreateOrUpdateAndWait).toHaveBeenCalled();
  });

  it('reuses OUR existing vnet/subnet without recreating anything', async () => {
    const { svc, client } = svcWith({
      vnet: { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE } },
      subnet: { id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/spot-vnet/subnets/default' },
    });
    const subnetId = await svc.ensureVnetSubnet(account, 'rg', 'eastus', NONCE);
    expect(subnetId).toMatch(/subnets\/default$/);
    expect(client.virtualNetworks.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
    expect(client.subnets.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });

  it('REFUSES a same-name vnet that is not ours (anti-adoption — never touch a foreign vnet)', async () => {
    const { svc } = svcWith({ vnet: { tags: { owner: 'someone-else' } }, subnet: null });
    await expect(svc.ensureVnetSubnet(account, 'rg', 'eastus', NONCE)).rejects.toThrow(/not managed by this tool/i);
  });

  it("REFUSES another org's vnet (cross-tenant isolation — nonce mismatch)", async () => {
    const { svc } = svcWith({ vnet: { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'nbbbbbbbbbbbbbbbbbbbbbbbb' } }, subnet: null });
    await expect(svc.ensureVnetSubnet(account, 'rg', 'eastus', NONCE)).rejects.toThrow(/another organization/i);
  });

  it('creates the missing default subnet inside OUR existing vnet', async () => {
    const { svc, client } = svcWith({
      vnet: { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE } },
      subnet: null,
    });
    const subnetId = await svc.ensureVnetSubnet(account, 'rg', 'eastus', NONCE);
    expect(subnetId).toMatch(/subnets\/default$/);
    expect(client.subnets.beginCreateOrUpdateAndWait).toHaveBeenCalled();
  });
});
