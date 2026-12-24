import { AzureNetworkService } from './azure-network.service';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const NS = 's1';
const VNET = `/subscriptions/${NS}/resourceGroups/net-rg/providers/Microsoft.Network/virtualNetworks/vnet1`;
const NSG = `/subscriptions/${NS}/resourceGroups/net-rg/providers/Microsoft.Network/networkSecurityGroups/nsg1`;
const OURS = 'n' + 'a'.repeat(24);

function spy(svc: AzureNetworkService, client: unknown) {
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
}
const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 });

describe('AzureNetworkService.describe — surfaces the NSG + VNet org claims (multi-tenant gate inputs)', () => {
  it('reads nsgOrgNonce from the NSG tags and vnetOrgNonce from the VNet tags', async () => {
    const svc = new AzureNetworkService();
    // NSG attaches at the NIC level (Azure: NIC- or subnet-scoped, never per-ipConfig)
    const nic = { networkSecurityGroup: { id: NSG }, ipConfigurations: [{ primary: true, privateIPAddress: '10.0.0.4', name: 'ipc', subnet: { id: `${VNET}/subnets/default` } }] };
    const client = {
      networkInterfaces: { get: jest.fn().mockResolvedValue(nic) },
      networkSecurityGroups: { get: jest.fn().mockResolvedValue({ tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS }, securityRules: [] }) },
      virtualNetworks: { get: jest.fn().mockResolvedValue({ tags: { [TAG.spotOrg]: OURS } }) },
    };
    spy(svc, client);
    const { refs } = await svc.describe(account, `/subscriptions/${NS}/resourceGroups/net-rg/providers/Microsoft.Network/networkInterfaces/nic1`);
    expect(refs.nsgScope).toBe('nic');
    expect(refs.nsgManaged).toBe(true);
    expect(refs.nsgOrgNonce).toBe(OURS);
    expect(refs.vnetOrgNonce).toBe(OURS);
  });

  it('vnetOrgNonce is undefined (fails closed for the Bastion gate) when the VNet read fails', async () => {
    const svc = new AzureNetworkService();
    const nic = { ipConfigurations: [{ primary: true, name: 'ipc', subnet: { id: `${VNET}/subnets/default` } }] };
    const client = {
      networkInterfaces: { get: jest.fn().mockResolvedValue(nic) },
      subnets: { get: jest.fn().mockResolvedValue({ networkSecurityGroup: undefined }) }, // no subnet NSG → no NSG path
      networkSecurityGroups: { get: jest.fn() },
      virtualNetworks: { get: jest.fn().mockRejectedValue(new Error('Forbidden')) }, // VNet unreadable → fail closed
    };
    spy(svc, client);
    const { refs } = await svc.describe(account, `/subscriptions/${NS}/resourceGroups/net-rg/providers/Microsoft.Network/networkInterfaces/nic1`);
    expect(refs.vnetOrgNonce).toBeUndefined();
  });
});

describe('AzureNetworkService.attachPublicIp — anti-adoption + org stamp', () => {
  const privateNic = { ipConfigurations: [{ primary: true, publicIPAddress: undefined }] };
  it('REFUSES to reuse a same-name public IP that is not owned by this org (no upsert)', async () => {
    const svc = new AzureNetworkService();
    const client = {
      networkInterfaces: { get: jest.fn().mockResolvedValue(JSON.parse(JSON.stringify(privateNic))) },
      publicIPAddresses: {
        get: jest.fn().mockResolvedValue({ tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'n' + 'b'.repeat(24) } }), // FOREIGN org
        beginCreateOrUpdateAndWait: jest.fn(),
      },
    };
    spy(svc, client);
    await expect(svc.attachPublicIp(account, 'rg', 'nic1', 'eastus', 'vm1-pip', OURS)).rejects.toThrow(/not owned by this organization/i);
    expect(client.publicIPAddresses.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });

  it('STAMPS the org nonce on the created IP when none pre-exists (404)', async () => {
    const svc = new AzureNetworkService();
    const client = {
      networkInterfaces: { get: jest.fn().mockResolvedValue(JSON.parse(JSON.stringify(privateNic))), beginCreateOrUpdateAndWait: jest.fn().mockResolvedValue({}) },
      publicIPAddresses: { get: jest.fn().mockRejectedValue(notFound()), beginCreateOrUpdateAndWait: jest.fn().mockResolvedValue({ id: '/pip/vm1-pip' }), beginDeleteAndWait: jest.fn() },
    };
    spy(svc, client);
    await svc.attachPublicIp(account, 'rg', 'nic1', 'eastus', 'vm1-pip', OURS);
    const body = client.publicIPAddresses.beginCreateOrUpdateAndWait.mock.calls[0][2] as { tags: Record<string, string> };
    expect(body.tags[TAG.spotOrg]).toBe(OURS);
  });
});

describe('AzureNetworkService.provisionBastionHost — anti-adoption', () => {
  const P = { vnetId: VNET, bastionName: 'spot-1-bastion', subnetPrefix: '10.0.255.0/26', region: 'eastus' };
  it('REFUSES a same-name Bastion host owned by another org (no provision)', async () => {
    const svc = new AzureNetworkService();
    const client = {
      virtualNetworks: { get: jest.fn().mockResolvedValue({ addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [] }) },
      bastionHosts: { get: jest.fn().mockResolvedValue({ tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'n' + 'c'.repeat(24) } }) }, // FOREIGN
      publicIPAddresses: { get: jest.fn().mockRejectedValue(notFound()) },
      subnets: { beginCreateOrUpdateAndWait: jest.fn() },
    };
    spy(svc, client);
    await expect(svc.provisionBastionHost(account, P, OURS)).rejects.toThrow(/not owned by this organization/i);
    expect(client.subnets.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });

  it('REFUSES a same-name Bastion PUBLIC IP owned by another org (no provision)', async () => {
    const svc = new AzureNetworkService();
    const client = {
      virtualNetworks: { get: jest.fn().mockResolvedValue({ addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [] }) },
      bastionHosts: { get: jest.fn().mockRejectedValue(notFound()) }, // no host
      publicIPAddresses: { get: jest.fn().mockResolvedValue({ tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'n' + 'c'.repeat(24) } }) }, // FOREIGN pip
      subnets: { beginCreateOrUpdateAndWait: jest.fn() },
    };
    spy(svc, client);
    await expect(svc.provisionBastionHost(account, P, OURS)).rejects.toThrow(/bastion public ip.*not owned by this organization/i);
    expect(client.subnets.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });

  it('STAMPS the org nonce on BOTH the Bastion host and its public IP on create', async () => {
    const svc = new AzureNetworkService();
    const client = {
      virtualNetworks: { get: jest.fn().mockResolvedValue({ addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [] }) },
      bastionHosts: { get: jest.fn().mockRejectedValue(notFound()), beginCreateOrUpdateAndWait: jest.fn(async (_rg: string, name: string, body: unknown) => ({ id: `/bastions/${name}`, _body: body })) },
      publicIPAddresses: { get: jest.fn().mockRejectedValue(notFound()), beginCreateOrUpdateAndWait: jest.fn(async (_rg: string, name: string, body: unknown) => ({ id: `/pip/${name}`, _body: body })), beginDeleteAndWait: jest.fn() },
      subnets: { beginCreateOrUpdateAndWait: jest.fn(async () => ({ id: '/subnets/AzureBastionSubnet' })) },
    };
    spy(svc, client);
    await svc.provisionBastionHost(account, P, OURS);
    const pipBody = client.publicIPAddresses.beginCreateOrUpdateAndWait.mock.calls[0][2] as { tags: Record<string, string> };
    const hostBody = client.bastionHosts.beginCreateOrUpdateAndWait.mock.calls[0][2] as { tags: Record<string, string> };
    expect(pipBody.tags[TAG.spotOrg]).toBe(OURS);
    expect(hostBody.tags[TAG.spotOrg]).toBe(OURS);
  });
});
