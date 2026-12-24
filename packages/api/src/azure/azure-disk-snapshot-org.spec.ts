import { AzureDiskService } from './azure-disk.service';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const OURS = 'n' + 'a'.repeat(24);
const OTHER = 'n' + 'b'.repeat(24);
const M = 'spot-gatekeeper';

/** A subscription-wide snapshot listing with snapshots from THIS org, ANOTHER org, and an UNCLAIMED (no-nonce) one —
 *  all sharing the same rg + spot-vm tag (the shared-subscription collision codex flagged). */
function svcWithSnapshots() {
  const svc = new AzureDiskService();
  const snaps = [
    { id: '/snap/ours', name: 'ours', tags: { managedBy: M, 'spot-vm': 'box', 'spot-rg': 'rg', 'spot-disk': 'os', spotOrg: OURS }, provisioningState: 'Succeeded' },
    { id: '/snap/other', name: 'other', tags: { managedBy: M, 'spot-vm': 'box', 'spot-rg': 'rg', 'spot-disk': 'os', spotOrg: OTHER }, provisioningState: 'Succeeded' },
    { id: '/snap/unclaimed', name: 'unclaimed', tags: { managedBy: M, 'spot-vm': 'box', 'spot-rg': 'rg', 'spot-disk': 'os' }, provisioningState: 'Succeeded' },
  ];
  const created: { name: string; body: { tags?: Record<string, string> } }[] = [];
  const client = {
    snapshots: {
      list: jest.fn(() => (async function* () { for (const s of snaps) yield s; })()),
      get: jest.fn(async () => { throw Object.assign(new Error('NotFound'), { statusCode: 404 }); }), // name preflight (LIFE-1 Part P)
      beginCreateOrUpdateAndWait: jest.fn(async (_rg: string, name: string, body: unknown) => { created.push({ name, body: body as never }); return {}; }),
    },
    virtualMachines: { get: jest.fn().mockResolvedValue({ location: 'eastus', storageProfile: { osDisk: { managedDisk: { id: '/disks/os' } }, dataDisks: [] } }) },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, created };
}

describe('AzureDiskService snapshots — per-org isolation (codex blocker: shared-subscription cross-org access)', () => {
  it('listSnapshots WITHOUT a nonce returns all managed snapshots for the VM (single-tenant behavior preserved)', async () => {
    const { svc } = svcWithSnapshots();
    const out = await svc.listSnapshots(account, 'rg', 'box');
    expect(out.map((s) => s.name).sort()).toEqual(['other', 'ours', 'unclaimed']);
  });

  it('listSnapshots WITH this org\'s nonce returns ONLY this org\'s snapshots — fails closed on other-org AND unclaimed', async () => {
    const { svc } = svcWithSnapshots();
    const out = await svc.listSnapshots(account, 'rg', 'box', OURS);
    expect(out.map((s) => s.name)).toEqual(['ours']); // 'other' (foreign) and 'unclaimed' (no tag) are excluded
  });

  it('createSnapshot STAMPS the org nonce so the snapshot is later isolable to this org', async () => {
    const { svc, created } = svcWithSnapshots();
    await svc.createSnapshot(account, 'rg', 'box', 'os', 'box-os-x', OURS);
    expect(created[0].body.tags).toMatchObject({ managedBy: M, 'spot-vm': 'box', 'spot-rg': 'rg', 'spot-disk': 'os', spotOrg: OURS });
  });

  it('createSnapshot WITHOUT a nonce omits the spotOrg tag (single-tenant behavior preserved)', async () => {
    const { svc, created } = svcWithSnapshots();
    await svc.createSnapshot(account, 'rg', 'box', 'os', 'box-os-x');
    expect(created[0].body.tags).not.toHaveProperty('spotOrg');
  });
});

/**
 * GRANT-1 AC3 (approved 2026-10-08) — snapshot listing for an express account bound to a resource group asks about THAT
 * group only. A small fake ARM holds snapshots in two groups: `list()` answers subscription-wide, `listByResourceGroup`
 * and `get` answer per group, the way Azure does — so "ignored" and "not a clash" are properties of the code under
 * test, not of a mock that was told what to return.
 */
describe('AzureDiskService snapshots — resource-group-bound express listing (GRANT-1 AC3)', () => {
  const BOUND = 'spot-rg';
  const tags = (org: string) => ({ managedBy: M, 'spot-vm': 'box', 'spot-rg': BOUND, 'spot-disk': 'os', spotOrg: org });
  const snap = (rg: string, name: string, org: string) => ({
    id: `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.Compute/snapshots/${name}`, name, tags: tags(org), provisioningState: 'Succeeded',
  });
  const STORE = [
    snap(BOUND, 'box-os-1', OURS),
    snap(BOUND, 'foreign-in-bound', OTHER), // another org's snapshot INSIDE the bound group
    snap('elsewhere-rg', 'box-os-1', OURS), // same name, same tags, OTHER group (e.g. moved there)
    snap('elsewhere-rg', 'moved-away', OURS), // a name that exists ONLY in the other group
  ];
  const groupOf = (s: { id: string }) => s.id.split('/')[4];
  const notFound = () => Object.assign(new Error('NotFound'), { statusCode: 404 });

  function fakeArm() {
    const svc = new AzureDiskService();
    const created: string[] = [];
    const client = {
      snapshots: {
        list: jest.fn(() => (async function* () { for (const s of STORE) yield s; })()),
        listByResourceGroup: jest.fn((rg: string) => (async function* () { for (const s of STORE) if (groupOf(s).toLowerCase() === rg.toLowerCase()) yield s; })()),
        get: jest.fn(async (rg: string, name: string) => {
          const hit = STORE.find((s) => groupOf(s).toLowerCase() === rg.toLowerCase() && s.name === name);
          if (!hit) throw notFound();
          return hit;
        }),
        beginCreateOrUpdateAndWait: jest.fn(async (rg: string, name: string) => { created.push(`${rg}/${name}`); return {}; }),
      },
      virtualMachines: { get: jest.fn().mockResolvedValue({ location: 'eastus', storageProfile: { osDisk: { managedDisk: { id: '/disks/os' } }, dataDisks: [] } }) },
    };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    return { svc, client, created };
  }
  const expressBound = { subscriptionId: 's1', source: 'sp', listingPolicy: { kind: 'resource-group', resourceGroup: BOUND } } as never;
  const unbound = { subscriptionId: 's1', source: 'sp' } as never; // subscription-scoped express, or any non-express account

  it('lists the BOUND group only: the same-name snapshot in another group is ignored, and list() is never called', async () => {
    const { svc, client } = fakeArm();
    const out = await svc.listSnapshots(expressBound, BOUND, 'box', OURS);
    expect(client.snapshots.listByResourceGroup).toHaveBeenCalledWith(BOUND);
    expect(client.snapshots.list).not.toHaveBeenCalled();
    expect(out.map((s) => s.id)).toEqual([STORE[0].id]); // not the elsewhere-rg copy
  });

  it('a foreign snapshot INSIDE the bound group is still filtered by the org nonce', async () => {
    const { svc } = fakeArm();
    const out = await svc.listSnapshots(expressBound, BOUND, 'box', OURS);
    expect(out.map((s) => s.name)).not.toContain('foreign-in-bound');
  });

  it('a same-name snapshot in ANOTHER group is not a clash: create checks its exact destination and proceeds', async () => {
    const { svc, client, created } = fakeArm();
    await svc.createSnapshot(expressBound, BOUND, 'box', 'os', 'moved-away', OURS);
    expect(client.snapshots.get).toHaveBeenCalledWith(BOUND, 'moved-away');
    expect(created).toEqual([`${BOUND}/moved-away`]);
  });

  it('a same-name snapshot in the SAME group is still refused, never overwritten (LIFE-1 Part P unchanged)', async () => {
    const { svc, created } = fakeArm();
    await expect(svc.createSnapshot(expressBound, BOUND, 'box', 'os', 'box-os-1', OURS)).rejects.toThrow(/already exists/);
    expect(created).toEqual([]);
  });

  it('REGRESSION: an account without the policy keeps the subscription-wide list and its results', async () => {
    const { svc, client } = fakeArm();
    const out = await svc.listSnapshots(unbound, BOUND, 'box', OURS);
    expect(client.snapshots.list).toHaveBeenCalled();
    expect(client.snapshots.listByResourceGroup).not.toHaveBeenCalled();
    expect(out.map((s) => s.id)).toEqual([STORE[0].id, STORE[2].id, STORE[3].id]); // today's answer includes the moved copies
  });
});
