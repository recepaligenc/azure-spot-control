import { AzureNetworkService } from './azure-network.service';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';

// Unit-tests the GATED public-IP attach mutation by injecting a fake NetworkManagementClient via the
// private clientFor seam — no live Azure. Focus: the codex-found side-effects (compensating delete on a
// failed association so an IP never orphans + bills; the managedBy ownership tag on the created IP).
describe('AzureNetworkService.attachPublicIp', () => {
  const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
  const privateNic = { ipConfigurations: [{ primary: true, publicIPAddress: undefined }] };

  function fakeClient(nicUpdateFails: boolean) {
    return {
      networkInterfaces: {
        get: jest.fn().mockResolvedValue(JSON.parse(JSON.stringify(privateNic))),
        beginCreateOrUpdateAndWait: nicUpdateFails
          ? jest.fn().mockRejectedValue(new Error('NIC update boom'))
          : jest.fn().mockResolvedValue({}),
      },
      publicIPAddresses: {
        get: jest.fn().mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 })), // anti-adoption preflight: no pre-existing PIP
        beginCreateOrUpdateAndWait: jest.fn().mockResolvedValue({ id: '/pip/vm1-pip' }),
        beginDeleteAndWait: jest.fn().mockResolvedValue({}),
      },
    };
  }

  function svcWith(client: ReturnType<typeof fakeClient>) {
    const svc = new AzureNetworkService();
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    return svc;
  }

  it('tags the created IP managedBy=spot-gatekeeper (ownership — never adopts a stale orphan)', async () => {
    const client = fakeClient(false);
    await svcWith(client).attachPublicIp(account, 'rg', 'nic1', 'eastus', 'vm1-pip');
    const spec = client.publicIPAddresses.beginCreateOrUpdateAndWait.mock.calls[0][2];
    expect(spec).toMatchObject({ sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static' });
    expect(spec.tags[TAG.managedBy]).toBe(MANAGED_BY_VALUE);
    expect(client.publicIPAddresses.beginDeleteAndWait).not.toHaveBeenCalled(); // success → no cleanup
  });

  it('COMPENSATING DELETE: if the NIC association fails after the IP was created, deletes the orphan + rethrows', async () => {
    const client = fakeClient(true);
    await expect(svcWith(client).attachPublicIp(account, 'rg', 'nic1', 'eastus', 'vm1-pip')).rejects.toThrow(/attach public ip failed/i);
    // the just-created IP is best-effort deleted so it can't orphan + bill (§3.2)
    expect(client.publicIPAddresses.beginDeleteAndWait).toHaveBeenCalledWith('rg', 'vm1-pip');
  });

  it('idempotent no-op when the NIC already has a public IP (creates nothing, deletes nothing)', async () => {
    const client = fakeClient(false);
    client.networkInterfaces.get.mockResolvedValue({ ipConfigurations: [{ primary: true, publicIPAddress: { id: '/pip/existing' } }] });
    await svcWith(client).attachPublicIp(account, 'rg', 'nic1', 'eastus', 'vm1-pip');
    expect(client.publicIPAddresses.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
    expect(client.networkInterfaces.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });
});

describe('AzureNetworkService.bastionHostsForVnet', () => {
  const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
  const VNET = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet1';
  const bastion = (name: string, vnet: string, rg = 'hub-rg') => ({ name, id: `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.Network/bastionHosts/${name}`, ipConfigurations: [{ subnet: { id: `${vnet}/subnets/AzureBastionSubnet` } }] });
  async function* gen(items: unknown[]) { for (const i of items) yield i; }
  const groupOf = (b: { id?: string }) => (b.id ?? '').split('/')[4] ?? '';
  function svcWith(hosts: Array<{ id?: string }> | Error) {
    const svc = new AzureNetworkService();
    const client = { bastionHosts: {
      list: jest.fn(() => { if (hosts instanceof Error) throw hosts; return gen(hosts); }),
      // per group, the way Azure answers it — a fake that cannot return another group's host
      listByResourceGroup: jest.fn((rg: string) => { if (hosts instanceof Error) throw hosts; return gen(hosts.filter((h) => groupOf(h).toLowerCase() === rg.toLowerCase())); }),
    } };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    return { svc, client };
  }

  it('matches Bastions on the VM VNet SUBSCRIPTION-wide; excludes a Bastion on a DIFFERENT VNet (codex)', async () => {
    const otherVnet = '/subscriptions/s1/resourceGroups/other/providers/Microsoft.Network/virtualNetworks/vnet2';
    const { svc, client } = svcWith([bastion('hub-bastion', VNET), bastion('unrelated', otherVnet)]);
    // hub Bastion found in another RG; other-VNet excluded; the answer says the whole subscription was searched
    expect(await svc.bastionHostsForVnet(account, VNET)).toEqual({ names: ['hub-bastion'], searched: { kind: 'subscription' } });
    expect(client.bastionHosts.list).toHaveBeenCalled(); // subscription-wide, not by RG
    expect(client.bastionHosts.listByResourceGroup).not.toHaveBeenCalled();
  });

  it('empty when no Bastion serves this VNet; and a blank vnetId short-circuits (no call)', async () => {
    expect(await svcWith([bastion('x', '/other')]).svc.bastionHostsForVnet(account, VNET)).toEqual({ names: [], searched: { kind: 'subscription' } });
    const blank = svcWith([bastion('x', VNET)]);
    expect((await blank.svc.bastionHostsForVnet(account, '')).names).toEqual([]);
    expect(blank.client.bastionHosts.list).not.toHaveBeenCalled();
  });

  it('propagates a read error (sanitized)', async () => {
    await expect(svcWith(new Error('Forbidden')).svc.bastionHostsForVnet(account, VNET)).rejects.toThrow(/list bastion hosts failed/i);
  });

  /**
   * GRANT-1 AC3: an express account bound to `rg` searches that group alone. The hub Bastion that serves this VNet from
   * `hub-rg` is invisible to it — and the answer must SAY "searched rg", so the screen can write "none found in rg;
   * other resource groups are not visible to this connection" instead of "no Bastion exists".
   */
  describe('resource-group-bound express account (GRANT-1 AC3)', () => {
    const bound = { id: 'a1', subscriptionId: 's1', source: 'sp', listingPolicy: { kind: 'resource-group', resourceGroup: 'rg' } } as never;

    it('searches the bound group only (listByResourceGroup), never the subscription', async () => {
      const { svc, client } = svcWith([bastion('local-bastion', VNET, 'rg'), bastion('hub-bastion', VNET, 'hub-rg')]);
      expect(await svc.bastionHostsForVnet(bound, VNET)).toEqual({ names: ['local-bastion'], searched: { kind: 'resource-group', resourceGroup: 'rg' } });
      expect(client.bastionHosts.listByResourceGroup).toHaveBeenCalledWith('rg');
      expect(client.bastionHosts.list).not.toHaveBeenCalled();
    });

    it('"none in <rg>" is distinguishable from "none exists": same empty names, different searched scope', async () => {
      const hubOnly = [bastion('hub-bastion', VNET, 'hub-rg')];
      const inGroup = await svcWith(hubOnly).svc.bastionHostsForVnet(bound, VNET);
      const nowhere = await svcWith([]).svc.bastionHostsForVnet(account, VNET);
      expect(inGroup).toEqual({ names: [], searched: { kind: 'resource-group', resourceGroup: 'rg' } }); // none in rg; others not visible
      expect(nowhere).toEqual({ names: [], searched: { kind: 'subscription' } }); // none in the subscription
    });

    it('REGRESSION: the same hub host is still found subscription-wide for an account without the policy', async () => {
      const { svc } = svcWith([bastion('hub-bastion', VNET, 'hub-rg')]);
      expect((await svc.bastionHostsForVnet(account, VNET)).names).toEqual(['hub-bastion']);
    });
  });
});

// The FQDN read (dnsSettings.fqdn) + the FQDN-preferring ssh endpoint. A minimal client (NIC has a public-IP but no
// NSG/subnet → the NSG/vnet legs are skipped) so only the two calls the fqdn depends on need mocking.
describe('AzureNetworkService.describe — public FQDN', () => {
  const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
  const NIC_ID = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/nic1';
  const PIP_ID = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/pip1';
  function svcWithPip(pip: { ipAddress?: string | null; dnsSettings?: { fqdn?: string } }) {
    const client = {
      networkInterfaces: { get: jest.fn().mockResolvedValue({ ipConfigurations: [{ primary: true, name: 'ipc', privateIPAddress: '10.0.0.4', publicIPAddress: { id: PIP_ID } }] }) },
      publicIPAddresses: { get: jest.fn().mockResolvedValue(pip) },
    };
    const svc = new AzureNetworkService();
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    return svc;
  }

  it('surfaces the public IP DNS name (fqdn) and PREFERS it in the ssh endpoint (stable across IP changes)', async () => {
    const { network } = await svcWithPip({ ipAddress: '20.1.2.3', dnsSettings: { fqdn: 'box.eastus.cloudapp.azure.com' } }).describe(account, NIC_ID);
    expect(network.publicIp).toBe('20.1.2.3');
    expect(network.publicFqdn).toBe('box.eastus.cloudapp.azure.com');
    expect(network.sshEndpoint).toBe('ssh azureuser@box.eastus.cloudapp.azure.com'); // fqdn preferred over the numeric IP
  });

  it('leaves publicFqdn null when the IP has NO DNS label → ssh falls back to the IP', async () => {
    const { network } = await svcWithPip({ ipAddress: '20.1.2.3', dnsSettings: undefined }).describe(account, NIC_ID);
    expect(network.publicFqdn).toBeNull();
    expect(network.sshEndpoint).toBe('ssh azureuser@20.1.2.3');
  });

  it('never surfaces a DNS name WITHOUT an allocated IP (a pip with an fqdn but no ipAddress → both null)', async () => {
    const { network } = await svcWithPip({ ipAddress: null, dnsSettings: { fqdn: 'ghost.eastus.cloudapp.azure.com' } }).describe(account, NIC_ID);
    expect(network.publicIp).toBeNull();
    expect(network.publicFqdn).toBeNull(); // codex: publicFqdn-without-publicIp is an inconsistent state — refuse it
  });
});
