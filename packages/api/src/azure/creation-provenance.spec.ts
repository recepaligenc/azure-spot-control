import { AzureDiskService } from './azure-disk.service';
import { AzureNetworkService } from './azure-network.service';
import { creationMarkerTags, isAppDataDisk, provenCreatedByApp } from './creation-provenance';
import { orgClaimTags } from './spot-org-gate';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';

/**
 * "NOTHING THE APP DID NOT CREATE MAY BE DELETED" (owner, 2026-10-07; LIFE-1 Part P). These pin the creation marker,
 * the two live violations found while planning (BOX-PROV-01, BOX-PROV-02), and that adoption never writes a marker.
 * The SDK is faked; nothing reaches Azure.
 */
const NONCE = 'n' + 'a'.repeat(24);
const OTHER = 'n' + 'b'.repeat(24);
const account = { id: 'a1', subscriptionId: 's1', source: 'sp' } as never;
const ours = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE };

describe('provenCreatedByApp — the one rule every delete path asks', () => {
  it('accepts the new marker and the create-box marker for this org only', () => {
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreatedBy]: NONCE }, NONCE)).toEqual({ createdByApp: true });
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreateId]: 'v1' }, NONCE)).toEqual({ createdByApp: true });
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreateId]: 'v1' }, NONCE, 'v1')).toEqual({ createdByApp: true });
  });
  it('rejects adopted resources (isolation tags only), other orgs, another box, and missing managedBy', () => {
    expect(provenCreatedByApp(ours, NONCE).createdByApp).toBe(false); // adoption stamps exactly these
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreatedBy]: OTHER }, NONCE).createdByApp).toBe(false);
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreateId]: 'v1' }, NONCE, 'v2').createdByApp).toBe(false);
    expect(provenCreatedByApp({ [TAG.spotCreatedBy]: NONCE }, NONCE).createdByApp).toBe(false);
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreateId]: 'v1', [TAG.spotOrg]: OTHER }, NONCE).createdByApp).toBe(false);
    // W23-03: a resource made by another box's create never counts, even if it also carries the new marker
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreateId]: 'box-A', [TAG.spotCreatedBy]: NONCE }, NONCE, 'box-B').createdByApp).toBe(false);
    // a later app-made resource (marker only, no create id) still counts for any box of this org
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreatedBy]: NONCE }, NONCE, 'box-B').createdByApp).toBe(true);
    expect(provenCreatedByApp(undefined, NONCE).createdByApp).toBe(false);
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreatedBy]: NONCE }, undefined).createdByApp).toBe(false);
  });
  it('the marker helper writes nothing without an org', () => {
    expect(creationMarkerTags(NONCE)).toEqual({ [TAG.spotCreatedBy]: NONCE });
    expect(creationMarkerTags(undefined)).toEqual({});
  });
});

describe('adoption never writes a creation marker', () => {
  const markers = [TAG.spotCreatedBy, TAG.spotCreateId];
  it('orgClaimTags (the VM adoption stamp) carries no marker', () => {
    expect(Object.keys(orgClaimTags(NONCE)).filter((k) => markers.includes(k as never))).toEqual([]);
  });
  it('the disk re-stamp writes no marker', async () => {
    process.env.ALLOW_LIVE_TAG_WRITES = 'true';
    try {
      const svc = new AzureDiskService();
      const beginUpdateAndWait = jest.fn(); // records what the disk update was asked to write
      let diskTags: Record<string, string> = {};
      const donePoller = { isDone: () => true, toString: () => '{}', getOperationState: () => ({ status: 'succeeded' }), pollUntilDone: async () => ({}) };
      jest.spyOn(svc as never, 'clientFor').mockReturnValue({ disks: {
        get: jest.fn(async () => ({ tags: diskTags })), // stateful: the verification read after the write sees the write
        beginUpdate: async (rg: string, name: string, body: { tags: Record<string, string> }) => { beginUpdateAndWait(rg, name, body); diskTags = body.tags; return donePoller; },
      } } as never);
      jest.spyOn(svc, 'listDisks').mockResolvedValue([{ id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/d0', name: 'd0', role: 'data' } as never]);
      await svc.stampOrgOnVmDisks(account, 'rg', 'vm1', NONCE, { subscriptionId: 's1', resourceGroup: null }, testOnlyLedgerToken());
      const written = JSON.stringify(beginUpdateAndWait.mock.calls);
      for (const m of markers) expect(written).not.toContain(m);
    } finally { delete process.env.ALLOW_LIVE_TAG_WRITES; }
  });
});

describe('BOX-PROV-01 — detach-and-delete never deletes a disk the app did not create', () => {
  function svcWith(diskTags: Record<string, string>) {
    const svc = new AzureDiskService();
    const diskId = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/adopted-data';
    const client = {
      virtualMachines: {
        get: jest.fn(async () => ({ storageProfile: { dataDisks: [{ lun: 0, managedDisk: { id: diskId } }] } })),
        beginUpdateAndWait: jest.fn(async () => ({})),
      },
      disks: { get: jest.fn(async () => ({ id: diskId, tags: diskTags })), beginDeleteAndWait: jest.fn(async () => undefined) },
    };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    return { svc, client, diskId };
  }
  it('an adopted disk (isolation tags only) is detached and KEPT, with the reason', async () => {
    const { svc, client, diskId } = svcWith(ours);
    const result = await svc.detachDisk(account, 'rg', 'vm1', diskId, true, NONCE);
    expect(client.virtualMachines.beginUpdateAndWait).toHaveBeenCalled(); // detached as asked
    expect(client.disks.beginDeleteAndWait).not.toHaveBeenCalled(); // but never deleted
    expect(result).toMatchObject({ deleted: false });
  });
  it('a disk the app created is deleted when asked', async () => {
    const { svc, client, diskId } = svcWith({ ...ours, [TAG.spotCreatedBy]: NONCE });
    const result = await svc.detachDisk(account, 'rg', 'vm1', diskId, true, NONCE);
    expect(client.disks.beginDeleteAndWait).toHaveBeenCalledWith('rg', 'adopted-data');
    expect(result).toMatchObject({ deleted: true });
  });
});

describe('BOX-PROV-02 — a failed "add public IP" never deletes an IP it did not create', () => {
  function svcWith(existingIp: { tags: Record<string, string>; id: string } | null, nicUpdateFails: boolean) {
    const svc = new AzureNetworkService();
    const nic = { ipConfigurations: [{ name: 'ipconfig1', primary: true }] };
    const notFound = Object.assign(new Error('NotFound'), { statusCode: 404 });
    const client = {
      networkInterfaces: {
        get: jest.fn(async () => JSON.parse(JSON.stringify(nic))),
        beginCreateOrUpdateAndWait: jest.fn(async () => { if (nicUpdateFails) throw Object.assign(new Error('Conflict'), { statusCode: 409 }); return {}; }),
      },
      publicIPAddresses: {
        get: jest.fn(async () => { if (!existingIp) throw notFound; return existingIp; }),
        beginCreateOrUpdateAndWait: jest.fn(async (_rg: string, name: string, body: { tags: Record<string, string> }) => ({ id: `/x/${name}`, tags: body.tags })),
        beginDeleteAndWait: jest.fn(async () => undefined),
      },
    };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    return { svc, client };
  }
  it('an existing org-tagged (possibly adopted) IP survives a failed NIC update', async () => {
    const { svc, client } = svcWith({ tags: ours, id: '/x/box-pip' }, true);
    await expect(svc.attachPublicIp(account, 'rg', 'box-nic', 'eastus', 'box-pip', NONCE)).rejects.toThrow();
    expect(client.publicIPAddresses.beginDeleteAndWait).not.toHaveBeenCalled();
  });
  it('a reused IP is not rewritten and gets no creation marker', async () => {
    const { svc, client } = svcWith({ tags: ours, id: '/x/box-pip' }, false);
    await svc.attachPublicIp(account, 'rg', 'box-nic', 'eastus', 'box-pip', NONCE);
    expect(client.publicIPAddresses.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });
  it('an IP the call just created carries the marker, and is cleaned up if the NIC update fails', async () => {
    const { svc, client } = svcWith(null, true);
    await expect(svc.attachPublicIp(account, 'rg', 'box-nic', 'eastus', 'box-pip', NONCE)).rejects.toThrow();
    const body = (client.publicIPAddresses.beginCreateOrUpdateAndWait.mock.calls[0] as unknown[])[2] as { tags: Record<string, string> };
    expect(body.tags[TAG.spotCreatedBy]).toBe(NONCE);
    expect(client.publicIPAddresses.beginDeleteAndWait).toHaveBeenCalledWith('rg', 'box-pip');
  });
});

describe('BOX-PROV-02 (Bastion) — a failed Bastion deploy never deletes an IP it did not create', () => {
  it('an existing org-tagged Bastion IP survives a failed host create', async () => {
    const svc = new AzureNetworkService();
    const notFound = Object.assign(new Error('NotFound'), { statusCode: 404 });
    const vnetId = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/spot-vnet';
    const client = {
      bastionHosts: {
        get: jest.fn(async () => { throw notFound; }),
        beginCreateOrUpdateAndWait: jest.fn(async () => { throw Object.assign(new Error('Conflict'), { statusCode: 409 }); }),
      },
      publicIPAddresses: {
        get: jest.fn(async () => ({ id: '/x/bas-pip', tags: ours })),
        beginCreateOrUpdateAndWait: jest.fn(async () => ({ id: '/x/bas-pip' })),
        beginDeleteAndWait: jest.fn(async () => undefined),
      },
      virtualNetworks: { get: jest.fn(async () => ({ addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'AzureBastionSubnet', id: `${vnetId}/subnets/AzureBastionSubnet` }] })) },
      subnets: { beginCreateOrUpdateAndWait: jest.fn() },
    };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    await expect(svc.provisionBastionHost(account, { vnetId: `${vnetId}/subnets/default`, bastionName: 'bas', subnetPrefix: '10.0.1.0/26', region: 'eastus' }, NONCE)).rejects.toThrow();
    expect(client.publicIPAddresses.beginDeleteAndWait).not.toHaveBeenCalled();
  });
});

describe('creation paths stamp the marker only on what they create', () => {
  it('a new data disk carries the marker; a name collision is refused, never overwritten', async () => {
    const notFound = Object.assign(new Error('NotFound'), { statusCode: 404 });
    function fake(nameTaken: boolean) {
      const svc = new AzureDiskService();
      let attached = false;
      let createdDisk = false;
      const client = {
        virtualMachines: {
          get: jest.fn(async () => ({ location: 'eastus', storageProfile: { dataDisks: attached ? [{ lun: 0, managedDisk: { id: '/x/d' } }] : [] } })),
          beginUpdateAndWait: jest.fn(async () => { attached = true; return {}; }),
        },
        disks: {
          get: jest.fn(async () => { if (nameTaken || createdDisk) return { id: '/x/d' }; throw notFound; }),
          beginCreateOrUpdateAndWait: jest.fn(async () => { createdDisk = true; return {}; }),
          beginDeleteAndWait: jest.fn(async () => undefined),
        },
      };
      jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
      return { svc, client };
    }
    const fresh = fake(false);
    await fresh.svc.attachDisk(account, 'rg', 'vm1', 32, 'Premium_LRS', NONCE);
    const body = (fresh.client.disks.beginCreateOrUpdateAndWait.mock.calls[0] as unknown[])[2] as { tags: Record<string, string> };
    expect(body.tags[TAG.spotCreatedBy]).toBe(NONCE);
    const taken = fake(true);
    await expect(taken.svc.attachDisk(account, 'rg', 'vm1', 32, 'Premium_LRS', NONCE)).rejects.toThrow(/already exists/);
    expect(taken.client.disks.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
    expect(taken.client.disks.beginDeleteAndWait).not.toHaveBeenCalled(); // the cleanup never reaches a pre-existing disk
  });

  it('snapshot create and restore refuse an existing name and mark what they create', async () => {
    const svc = new AzureDiskService();
    const notFound = Object.assign(new Error('NotFound'), { statusCode: 404 });
    const snaps = { get: jest.fn(async () => { throw notFound; }), beginCreateOrUpdateAndWait: jest.fn(async () => ({})) };
    const disks = { get: jest.fn(), beginCreateOrUpdateAndWait: jest.fn(async () => ({})) };
    const client = {
      virtualMachines: { get: jest.fn(async () => ({ location: 'eastus', storageProfile: { osDisk: { managedDisk: { id: '/x/os' } } } })) },
      snapshots: snaps, disks,
    };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    await svc.createSnapshot(account, 'rg', 'vm1', 'os', 'snap1', NONCE);
    expect(((snaps.beginCreateOrUpdateAndWait.mock.calls[0] as unknown[])[2] as { tags: Record<string, string> }).tags[TAG.spotCreatedBy]).toBe(NONCE);
    snaps.get.mockImplementationOnce(async () => ({ id: '/x/snap1' }) as never);
    await expect(svc.createSnapshot(account, 'rg', 'vm1', 'os', 'snap1', NONCE)).rejects.toThrow(/already exists/);

    disks.get.mockImplementationOnce(async () => { throw notFound; }).mockImplementationOnce(async () => ({ id: '/x/restored' }));
    await svc.restoreSnapshot(account, 'rg', 'eastus', '/x/snap1', 'restored', NONCE);
    expect(((disks.beginCreateOrUpdateAndWait.mock.calls[0] as unknown[])[2] as { tags: Record<string, string> }).tags[TAG.spotCreatedBy]).toBe(NONCE);
    disks.get.mockImplementationOnce(async () => ({ id: '/x/restored' }));
    await expect(svc.restoreSnapshot(account, 'rg', 'eastus', '/x/snap1', 'restored', NONCE)).rejects.toThrow(/already exists/);
  });

  it('a snapshot without the marker is refused for delete; a marked one is deleted', async () => {
    const svc = new AzureDiskService();
    const snaps = { get: jest.fn(async () => ({ tags: ours })), beginDeleteAndWait: jest.fn(async () => undefined) };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ snapshots: snaps } as never);
    await expect(svc.deleteSnapshot(account, 'rg', 'old-snap', NONCE)).rejects.toThrow(/not created by the app/);
    expect(snaps.beginDeleteAndWait).not.toHaveBeenCalled();
    snaps.get.mockImplementationOnce(async () => ({ tags: { ...ours, [TAG.spotCreatedBy]: NONCE } }));
    await svc.deleteSnapshot(account, 'rg', 'new-snap', NONCE);
    expect(snaps.beginDeleteAndWait).toHaveBeenCalledWith('rg', 'new-snap');
  });
});

describe('isAppDataDisk — the ONE data-disk rule the delete and the delete dialog share (LIFE-1 W6)', () => {
  const id = (sub: string, rg: string) => `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Compute/disks/d1`;
  const scope = { subscriptionId: 'S1', rg: 'Spot-RG' };
  const made = { ...ours, [TAG.spotCreatedBy]: NONCE };
  it('an app-created disk inside the account scope is the app\'s, whatever the casing', () => {
    expect(isAppDataDisk(made, id('s1', 'spot-rg'), NONCE, scope)).toBe(true);
  });
  it('a kept disk re-used by another box still counts (no create-id binding)', () => {
    expect(isAppDataDisk({ ...ours, [TAG.spotCreateId]: 'box-A' }, id('s1', 'spot-rg'), NONCE, scope)).toBe(true);
  });
  it('outside the scope, adopted, another org, or no org → not the app\'s', () => {
    expect(isAppDataDisk(made, id('s1', 'other-rg'), NONCE, scope)).toBe(false);
    expect(isAppDataDisk(made, id('s2', 'spot-rg'), NONCE, scope)).toBe(false);
    expect(isAppDataDisk(ours, id('s1', 'spot-rg'), NONCE, scope)).toBe(false);
    expect(isAppDataDisk(made, id('s1', 'spot-rg'), OTHER, scope)).toBe(false);
    expect(isAppDataDisk(made, id('s1', 'spot-rg'), undefined, scope)).toBe(false);
    expect(isAppDataDisk(made, 'not-an-id', NONCE, scope)).toBe(false);
  });
});
