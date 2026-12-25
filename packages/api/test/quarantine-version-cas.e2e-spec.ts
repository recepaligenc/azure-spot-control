import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgStore } from '../src/org/org-store';
import { MongoVmsRepo, type VmDoc } from '../src/org/repos/vms.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * A quarantine decision is applied only if no one changed the marker since the observation it rests on.
 *
 * The reconcile worker decides from a provider list it took earlier in its pass; an admin's re-adopt can clear the
 * marker in between. The guard is a per-row `quarantineVersion` that EVERY marker write bumps, and the worker's
 * mark/clear are compare-and-set on it. The guard IS the query filter, so this runs against REAL Mongo — a fake that
 * ignored the filter would pass every assertion below while the database refused none of them.
 *
 * The rows here are written WITHOUT the field, because that is what every row already in production looks like: the
 * representative case is "baseline 0 must match a MISSING `quarantineVersion`", which a fresh-collection test with
 * the field always present would never exercise.
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_test?directConnection=true';
const ORG = 'oQuarVer';
const ctx = { orgId: ORG } as OrgContext;
const VM = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
const OTHER = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/other';

function doc(azureId: string, accountId: string, name: string): Omit<VmDoc, 'orgId'> {
  // deliberately NO quarantineVersion / quarantinedAt / quarantineReason: an existing, pre-change row
  return {
    _id: `v-${name}`, accountId, azureId, name, resourceGroup: 'rg',
    region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot', maxPrice: -1, powerState: 'running',
    desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date(), lastActionAt: null,
  } as Omit<VmDoc, 'orgId'>;
}

describe('quarantineVersion — compare-and-set against EXISTING rows that have no such field', () => {
  let mongo: MongoService;
  let repo: MongoVmsRepo;
  let store: OrgStore;
  let available = true;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // Derived, never fixed: e2e.sh gives each RUN its own database and jest-e2e.setup.ts each WORKER its own.
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_quarver`;
    mongo = new MongoService();
    try {
      await mongo.onModuleInit();
      if (!mongo.isConnected()) available = false;
    } catch {
      available = false;
    }
    assertMongoIfRequired(available);
    if (!available) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
  }, 60_000);

  afterAll(async () => {
    if (available) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.onApplicationShutdown?.();
    }
  });

  beforeEach(async () => {
    if (!available) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
    // A FRESH store per test: OrgStore memoises which orgs it provisioned, so a reused one would skip index
    // creation after the drop and every test but the first would run against a different database shape.
    store = new OrgStore(mongo);
    repo = new MongoVmsRepo(store);
    await repo.upsertByAzureId(ctx, VM, doc(VM, 'acc-1', 'box'));
    await repo.upsertByAzureId(ctx, OTHER, doc(OTHER, 'acc-2', 'other'));
  });

  const maybe = () => (available ? it : it.skip);
  const read = async () => repo.getByAzureId(ctx, VM);
  // raw handle to the org's vms collection, to plant a state the repo itself never writes (an explicit null version)
  const vmsRaw = () => store.for(ORG).collection<any>('vms'); // eslint-disable-line @typescript-eslint/no-explicit-any

  maybe()('the existing row really has no quarantineVersion field (the case under test)', async () => {
    expect(await read()).not.toHaveProperty('quarantineVersion');
  });

  maybe()('snapshot reads a missing field as 0, and only for the requested account', async () => {
    const snap = await repo.snapshotQuarantineVersions(ctx, 'acc-1');
    expect([...snap.entries()]).toEqual([[VM, 0]]);
  });

  maybe()('mark-if-unchanged with baseline 0 APPLIES to a row with no version field, and bumps it', async () => {
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'not-found', 0)).toBe(true);
    const row = await read();
    expect(row?.quarantinedAt).toBeInstanceOf(Date);
    expect(row?.quarantineReason).toBe('not-found');
    expect(row?.quarantineVersion).toBe(1);
  });

  maybe()('a second mark with the STALE baseline does not apply — not even after a re-adopt left the row unmarked', async () => {
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'not-found', 0)).toBe(true);
    // the admin re-adopts: the marker is clear again, so only the VERSION can tell the worker's old observation is stale
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 1)).toBe(true);
    expect((await read())?.quarantinedAt).toBeNull();

    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'not-found', 0)).toBe(false);

    const row = await read();
    expect(row?.quarantinedAt).toBeNull(); // the repaired box stays repaired
    expect(row?.quarantineVersion).toBe(2); // and the refused write did not bump anything
    // a worker holding the CURRENT version still can mark (the guard orders writes, it does not freeze the marker)
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 2)).toBe(true);
    expect((await read())?.quarantineVersion).toBe(3);
  });

  maybe()('mark-if-unchanged refuses a row that is already marked, whatever the baseline', async () => {
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 0)).toBe(true); // version 1
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'not-found', 1)).toBe(false);
    expect((await read())?.quarantineReason).toBe('tag-drift');
  });

  maybe()('clear-if-unchanged applies at the current version and refuses a stale one (a marker set after the snapshot survives)', async () => {
    // the worker's snapshot saw version 0 / unmarked; before it judges the box live, someone quarantines it
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 0)).toBe(true); // version 1
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 0)).toBe(false);
    expect((await read())?.quarantinedAt).toBeInstanceOf(Date);
    expect((await read())?.quarantineVersion).toBe(1);

    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 1)).toBe(true);
    const row = await read();
    expect(row?.quarantinedAt).toBeNull();
    expect(row?.quarantineReason).toBeNull();
    expect(row?.quarantineVersion).toBe(2);
  });

  maybe()('clear-if-unchanged is a no-op on a row that is not marked', async () => {
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 0)).toBe(false);
    expect(await read()).not.toHaveProperty('quarantineVersion'); // refused → nothing written
  });

  maybe()('the guard is per row: another box\'s marker change does not refuse this box\'s write', async () => {
    expect(await repo.markQuarantinedIfUnchanged(ctx, OTHER, 'tag-drift', 0)).toBe(true);
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'not-found', 0)).toBe(true);
  });

  maybe()('an upsert that carries marker fields cannot move a quarantined row\'s marker or version', async () => {
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 0)).toBe(true); // version 1, marked
    const before = await read();
    // a caller (the mirror sync) hands a whole VmDoc; the marker fields must never ride along without a version bump
    await repo.upsertByAzureId(ctx, VM, {
      ...doc(VM, 'acc-1', 'box'), size: 'Standard_D4s_v5',
      quarantinedAt: null, quarantineReason: 'not-found', quarantineVersion: 99,
    } as Omit<VmDoc, 'orgId'>);
    const row = await read();
    expect(row?.size).toBe('Standard_D4s_v5'); // the upsert still wrote its ordinary fields
    expect(row?.quarantinedAt).toEqual(before?.quarantinedAt);
    expect(row?.quarantineReason).toBe('tag-drift');
    expect(row?.quarantineVersion).toBe(1);
  });

  maybe()('an upsert that INSERTS a row leaves the marker fields absent even when the doc carries them', async () => {
    const fresh = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/fresh';
    await repo.upsertByAzureId(ctx, fresh, {
      ...doc(fresh, 'acc-1', 'fresh'),
      quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: 5,
    } as Omit<VmDoc, 'orgId'>);
    const row = await repo.getByAzureId(ctx, fresh);
    expect(row).not.toHaveProperty('quarantinedAt');
    expect(row).not.toHaveProperty('quarantineReason');
    expect(row).not.toHaveProperty('quarantineVersion');
  });

  maybe()('mark-if-unchanged with baseline 0 applies to a row whose quarantineVersion is an explicit null, ending at 1', async () => {
    // a `null` version matches `$in: [0, null]`; `$inc` on a null field throws in Mongo, so the write must SET the value
    await vmsRaw().updateOne({ azureId: VM } as never, { $set: { quarantineVersion: null } } as never);
    expect((await read())?.quarantineVersion).toBeNull();
    await expect(repo.markQuarantinedIfUnchanged(ctx, VM, 'not-found', 0)).resolves.toBe(true);
    expect((await read())?.quarantineVersion).toBe(1);
  });

  maybe()('clear-if-unchanged with baseline 0 applies to a marked row whose quarantineVersion is an explicit null, ending at 1', async () => {
    await vmsRaw().updateOne({ azureId: VM } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: null } } as never);
    await expect(repo.clearQuarantineIfUnchanged(ctx, VM, 0)).resolves.toBe(true);
    const row = await read();
    expect(row?.quarantinedAt).toBeNull();
    expect(row?.quarantineVersion).toBe(1);
  });

  // The admin re-adopt writer is `clearQuarantineIfUnchanged`; both CAS writers must bump from ANY stored version shape
  // (missing, explicit null, or an existing number) to exactly baseline + 1. A wrong baseline changes nothing.
  maybe()('mark then clear on a row whose quarantineVersion is an explicit null: version 1 after the mark, 2 after the clear', async () => {
    await vmsRaw().updateOne({ azureId: VM } as never, { $set: { quarantineVersion: null } } as never);
    expect((await read())?.quarantineVersion).toBeNull();
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 0)).toBe(true);
    let row = await read();
    expect(row?.quarantineReason).toBe('tag-drift');
    expect(row?.quarantinedAt).toBeInstanceOf(Date);
    expect(row?.quarantineVersion).toBe(1);
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 1)).toBe(true);
    row = await read();
    expect(row?.quarantinedAt).toBeNull();
    expect(row?.quarantineReason).toBeNull();
    expect(row?.quarantineVersion).toBe(2);
  });

  maybe()('mark then clear on a row with NO version field: version 1 after the mark, 2 after the clear', async () => {
    expect(await read()).not.toHaveProperty('quarantineVersion');
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 0)).toBe(true);
    expect((await read())?.quarantineVersion).toBe(1);
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 1)).toBe(true);
    const row = await read();
    expect(row?.quarantinedAt).toBeNull();
    expect(row?.quarantineVersion).toBe(2);
  });

  maybe()('mark then clear on a row already at version 5: 6 after the mark, 7 after the clear', async () => {
    await vmsRaw().updateOne({ azureId: VM } as never, { $set: { quarantineVersion: 5 } } as never);
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'not-found', 5)).toBe(true);
    let row = await read();
    expect(row?.quarantineVersion).toBe(6);
    expect(row?.quarantineReason).toBe('not-found');
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 6)).toBe(true);
    row = await read();
    expect(row?.quarantineVersion).toBe(7);
    expect(row?.quarantinedAt).toBeNull();
  });

  maybe()('a WRONG baseline changes nothing and returns false, on null, missing and numeric versions alike', async () => {
    // missing field: baseline 3 does not match
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 3)).toBe(false);
    expect(await read()).not.toHaveProperty('quarantineVersion');
    expect(await read()).not.toHaveProperty('quarantinedAt');
    // explicit null: baseline 1 does not match (only 0 matches null)
    await vmsRaw().updateOne({ azureId: VM } as never, { $set: { quarantineVersion: null } } as never);
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 1)).toBe(false);
    expect((await read())?.quarantineVersion).toBeNull();
    // numeric 5, unmarked: baseline 4 and 0 do not match
    await vmsRaw().updateOne({ azureId: VM } as never, { $set: { quarantineVersion: 5 } } as never);
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 4)).toBe(false);
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 0)).toBe(false);
    let row = await read();
    expect(row?.quarantineVersion).toBe(5);
    expect(row?.quarantinedAt ?? null).toBeNull();
    // marked at 5: a clear with baseline 4 / 0 does not match either
    expect(await repo.markQuarantinedIfUnchanged(ctx, VM, 'tag-drift', 5)).toBe(true); // now 6
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 5)).toBe(false);
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 0)).toBe(false);
    row = await read();
    expect(row?.quarantineVersion).toBe(6);
    expect(row?.quarantinedAt).toBeInstanceOf(Date);
    expect(row?.quarantineReason).toBe('tag-drift');
  });

  maybe()('clear-if-unchanged with baseline 0 on a marked row with NO version field applies and ends at version 1', async () => {
    await vmsRaw().updateOne({ azureId: VM } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift' } } as never);
    expect(await read()).not.toHaveProperty('quarantineVersion');
    expect(await repo.clearQuarantineIfUnchanged(ctx, VM, 0)).toBe(true);
    const row = await read();
    expect(row?.quarantinedAt).toBeNull();
    expect(row?.quarantineVersion).toBe(1);
  });
});
