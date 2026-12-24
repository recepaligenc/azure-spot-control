import { MongoVmsRepo } from './vms.repo';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';

function fakeStore() {
  const store: Record<string, Record<string, unknown>[]> = {};
  const inserts: Array<{ doc: Record<string, unknown>; opts: unknown }> = [];
  const provider = {
    tenantDbForOrgStore: () => ({
      collection: (name: string) => {
        store[name] ??= [];
        return {
          createIndex: async () => undefined,
          createIndexes: async () => [],
          dropIndex: async () => { throw Object.assign(new Error('index not found'), { code: 27 }); }, // a fresh org has no old index — Mongo's IndexNotFound
          find: () => ({ toArray: async () => store[name] }),
          findOne: async (q: Record<string, unknown>) => store[name].find((d) => Object.entries(q).every(([k, v]) => d[k] === v)) ?? null,
          updateOne: async (q: { azureId?: string; _id?: string }, upd: { $set: Record<string, unknown>; $setOnInsert?: Record<string, unknown> }, o?: { upsert?: boolean }) => {
            const found = store[name].find((d) => (q.azureId !== undefined ? d.azureId === q.azureId : d._id === q._id));
            // honor Mongo semantics: $setOnInsert applies ONLY when inserting; $set never touches _id on an existing row,
            // and nothing is inserted unless the caller asked for an upsert
            if (found) Object.assign(found, upd.$set);
            else if (o?.upsert) store[name].push({ ...upd.$setOnInsert, ...upd.$set });
            return { matchedCount: found ? 1 : 0, upsertedCount: found || !o?.upsert ? 0 : 1 };
          },
          insertOne: async (d: Record<string, unknown>, o?: unknown) => { inserts.push({ doc: d, opts: o }); store[name].push(d); return { insertedId: d._id }; },
        };
      },
    }),
  };
  return { orgStore: new OrgStore(provider as never), store, inserts };
}

const ctx = (orgId: string): OrgContext => ({ userId: 'u', orgId, role: 'operator', subtreeIds: [orgId] });
const vm = (azureId: string, name: string) => ({ _id: 'v' + name, accountId: 'a1', azureId, name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date() });

describe('MongoVmsRepo — per-org isolation; azureId identity is WITHIN the org (codex B2)', () => {
  it('the SAME Azure VM id mirrored under two orgs lives in two separate collections (no collision)', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    const shared = '/subscriptions/s/.../virtualMachines/box1';
    await repo.upsertByAzureId(ctx('oeng'), shared, vm(shared, 'eng-box'));
    await repo.upsertByAzureId(ctx('osales'), shared, vm(shared, 'sales-box'));

    expect(Object.keys(store).every((k) => k.startsWith('o_oeng_') || k.startsWith('o_osales_'))).toBe(true); // physically separate, no other org
    expect(store).toHaveProperty('o_oeng_vms');
    expect(store).toHaveProperty('o_osales_vms');
    expect((await repo.getByAzureId(ctx('oeng'), shared))?.name).toBe('eng-box');
    expect((await repo.getByAzureId(ctx('osales'), shared))?.name).toBe('sales-box'); // no collision
    expect((await repo.getByAzureId(ctx('oeng'), shared))?.orgId).toBe('oeng'); // org-stamped
  });

  it('a re-sync NEVER mutates _id (codex): a confirmed pending row keeps its original _id, not the azureId', async () => {
    const { orgStore } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    const azureId = '/subscriptions/s/.../virtualMachines/confirmed';
    // a pending-create row already exists with _id='v-pending' and the now-confirmed azureId
    await repo.upsertByAzureId(ctx('oeng'), azureId, { ...vm(azureId, 'box'), _id: 'v-pending' });
    // the worker's mirror passes _id=azureId — Mongo would reject a $set on _id; the upsert must leave _id alone
    await repo.upsertByAzureId(ctx('oeng'), azureId, { ...vm(azureId, 'box-updated'), _id: azureId });
    const row = await repo.getByAzureId(ctx('oeng'), azureId);
    expect(row?._id).toBe('v-pending'); // immutable — NOT overwritten to the azureId
    expect(row?.name).toBe('box-updated'); // mutable mirror fields still updated
  });

  it('list returns only the caller org\'s VMs', async () => {
    const { orgStore } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    await repo.upsertByAzureId(ctx('oeng'), '/x/a', vm('/x/a', 'a'));
    expect(await repo.list(ctx('osales'))).toEqual([]); // sales sees nothing
    expect((await repo.list(ctx('oeng'))).map((v) => v.name)).toEqual(['a']);
  });
});

describe('MongoVmsRepo — an accepted start is dropped when the start stops being wanted', () => {
  const azureId = '/subscriptions/s/.../virtualMachines/accepted';
  async function acceptedRow() {
    const { orgStore } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    await repo.upsertByAzureId(ctx('oeng'), azureId, { ...vm(azureId, 'box'), powerState: 'deallocated' });
    await repo.recordStartAccepted(ctx('oeng'), azureId, new Date());
    expect((await repo.getByAzureId(ctx('oeng'), azureId))?.startAcceptedAt).toBeInstanceOf(Date);
    return repo;
  }

  it("recordAction('deallocate') nulls startAcceptedAt", async () => {
    const repo = await acceptedRow();
    await repo.recordAction(ctx('oeng'), azureId, 'deallocate', new Date());
    expect((await repo.getByAzureId(ctx('oeng'), azureId))?.startAcceptedAt).toBeNull();
  });

  it('clearStartAccepted nulls startAcceptedAt only — the failure class, count and cooldown stamps stay', async () => {
    const repo = await acceptedRow();
    await repo.recordStartFailure(ctx('oeng'), azureId, 'capacity', 3, new Date());
    await repo.recordStartAccepted(ctx('oeng'), azureId, new Date());
    await repo.clearStartAccepted(ctx('oeng'), azureId);
    const row = await repo.getByAzureId(ctx('oeng'), azureId);
    expect(row?.startAcceptedAt).toBeNull();
    expect(row?.lastStartError).toBe('capacity');
    expect(row?.spotStartFailures).toBe(3);
    expect(row?.lastAction).toBe('start');
  });

  it("applyManualIntent with a deallocate action nulls startAcceptedAt; a start action or a tags-only change does not", async () => {
    const repo = await acceptedRow();
    const id = (await repo.getByAzureId(ctx('oeng'), azureId))!._id;
    await repo.applyManualIntent(ctx('oeng'), id, { tagsJson: { a: 'b' } });
    await repo.applyManualIntent(ctx('oeng'), id, { powerState: 'starting', action: 'start' });
    expect((await repo.getByAzureId(ctx('oeng'), azureId))?.startAcceptedAt).toBeInstanceOf(Date);
    await repo.applyManualIntent(ctx('oeng'), id, { powerState: 'deallocating', desiredState: 'stopped', action: 'deallocate' });
    expect((await repo.getByAzureId(ctx('oeng'), azureId))?.startAcceptedAt).toBeNull();
  });
});

describe('MongoVmsRepo — the worker\'s two mirror paths (design §13.7)', () => {
  const ID = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';

  it('updateByAzureId updates an existing row and says so', async () => {
    const { orgStore } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    await repo.upsertByAzureId(ctx('oeng'), ID, vm(ID, 'before'));
    expect(await repo.updateByAzureId(ctx('oeng'), ID, { ...vm(ID, 'after'), _id: ID })).toBe(true);
    expect((await repo.getByAzureId(ctx('oeng'), ID))?.name).toBe('after');
  });

  it('updateByAzureId on a missing row returns false and inserts NOTHING (never an upsert)', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    expect(await repo.updateByAzureId(ctx('oeng'), ID, { ...vm(ID, 'box'), _id: ID })).toBe(false);
    expect(store['o_oeng_vms'] ?? []).toEqual([]);
  });

  it('updateByAzureId never writes the quarantine marker (the marker writers own it) and never writes _id', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    await repo.upsertByAzureId(ctx('oeng'), ID, { ...vm(ID, 'box'), _id: 'v-pending' });
    store['o_oeng_vms'][0].quarantineVersion = 4;
    await repo.updateByAzureId(ctx('oeng'), ID, { ...vm(ID, 'box'), _id: ID, quarantinedAt: new Date(), quarantineReason: 'x', quarantineVersion: 0 } as never);
    expect(store['o_oeng_vms'][0]).toMatchObject({ _id: 'v-pending', quarantineVersion: 4 });
    expect(store['o_oeng_vms'][0].quarantinedAt).toBeUndefined();
  });

  it('insertMirrorFenced inserts the row INSIDE the registry fence\'s session, only after the fence accepted, and passes the observation through', async () => {
    const { orgStore, store, inserts } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    const session = { id: 's1' };
    const fence = jest.fn(async (_f: unknown, write: (s: unknown) => Promise<void>) => { expect(inserts).toHaveLength(0); await write(session); return 'written' as const; });
    const readAt = new Date();
    const out = await repo.insertMirrorFenced(ctx('oeng'), { ...vm(ID, 'box'), _id: ID, quarantinedAt: new Date(), quarantineVersion: 3 } as never, { fenceObservation: fence as never }, { claim: null, readAt });
    expect(out).toBe('written');
    expect(fence.mock.calls[0][0]).toMatchObject({ orgId: 'oeng', accountId: 'a1', observed: null, readAt, azure: { resourceId: ID.toLowerCase(), subscriptionId: 's', resourceGroup: 'rg', name: 'box' } });
    expect(inserts).toHaveLength(1);
    expect(inserts[0].opts).toEqual({ session });
    expect(store['o_oeng_vms'][0]).toMatchObject({ _id: ID, azureId: ID, orgId: 'oeng' });
    expect(store['o_oeng_vms'][0].quarantineVersion).toBeUndefined(); // an inserted row starts unmarked
  });

  it.each(['refused', 'raced'] as const)('insertMirrorFenced inserts nothing when the fence is %s', async (outcome) => {
    const { orgStore, store, inserts } = fakeStore();
    const repo = new MongoVmsRepo(orgStore);
    const out = await repo.insertMirrorFenced(ctx('oeng'), { ...vm(ID, 'box'), _id: ID }, { fenceObservation: (async () => outcome) as never }, { claim: null, readAt: new Date() });
    expect(out).toBe(outcome);
    expect(inserts).toHaveLength(0);
    expect(store['o_oeng_vms'] ?? []).toEqual([]);
  });
});
