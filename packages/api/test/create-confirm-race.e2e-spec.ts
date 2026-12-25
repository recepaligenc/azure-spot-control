import { Collection, type DeleteOptions, type Document, type Filter } from 'mongodb';
import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgStore } from '../src/org/org-store';
import { MongoVmsRepo, type VmDoc } from '../src/org/repos/vms.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * L03 — confirming a created server against the REAL unique `azureId` index.
 *
 * This suite exists because the defect is invisible without that index. The create-saga unit test stubs
 * `markProvisioned` and passes whether or not the write would be accepted, which is why a create that succeeded
 * at Azure could strand its own reservation for as long as it did. The independent review of 2026-09-10 named
 * "a mirror-before-confirm test under a real unique index" as the acceptance criterion, and this is it.
 *
 * The race: the reconcile worker passes in the window between Azure returning the id and the confirm writing it,
 * finds a live VM no row claims, and inserts its own mirror keyed `_id = azureId`. The confirm then collides.
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_test?directConnection=true';
const ORG = 'oL03';
const ctx = { orgId: ORG } as OrgContext;
const REAL_ID = '/subscriptions/sub-l03/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box-l03';

function doc(over: Partial<VmDoc>): Omit<VmDoc, 'orgId'> {
  return {
    _id: 'v-res', accountId: 'acc-l03', azureId: 'pending:v-res', name: 'box-l03', resourceGroup: 'rg',
    region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot', maxPrice: -1, powerState: 'creating',
    desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date(), lastActionAt: null,
    ...over,
  } as Omit<VmDoc, 'orgId'>;
}

describe('create-confirm under the real unique azureId index (L03)', () => {
  let mongo: MongoService;
  let repo: MongoVmsRepo;
  let available = true;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // Derived, never fixed: scripts/e2e.sh gives each RUN its own database and jest-e2e.setup.ts each WORKER its
    // own. A hard-coded name escapes both, and this suite drops what it uses.
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_l03`;
    mongo = new MongoService();
    try {
      await mongo.onModuleInit();
      if (!mongo.isConnected()) available = false;
    } catch {
      available = false;
    }
    assertMongoIfRequired(available);
    if (!available) return;
    repo = new MongoVmsRepo(new OrgStore(mongo));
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
    /**
     * A FRESH store per test, and this is not tidiness — it is what makes the suite mean anything.
     *
     * `OrgStore` memoises which orgs it has provisioned (`org-store.ts:126`). Dropping the database does not
     * clear that Set, so a reused store believes the org is still provisioned and never recreates the unique
     * index. Every test after the first would then run WITHOUT the index it exists to exercise — and pass.
     * Caught here by two rows sharing one azureId in a suite whose whole subject is that they cannot.
     */
    repo = new MongoVmsRepo(new OrgStore(mongo));
  });

  const maybe = () => (available ? it : it.skip);

  maybe()('the unique index is REALLY there — otherwise everything below proves nothing', async () => {
    // ASKED OF THE DATABASE, not inferred from behaviour. The first version of this test upserted the same
    // azureId twice and asserted one row — which an upsert satisfies by MATCHING, index or no index. It passed
    // on a database that had none.
    await repo.upsertByAzureId(ctx, 'pending:v-res', doc({}));
    const indexes = await mongo.tenantDbForOrgStore().collection(`o_${ORG}_vms`).listIndexes().toArray();
    const azure = indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ azureId: 1 }));
    expect(azure).toBeDefined();
    expect(azure?.unique).toBe(true);

    // And it really refuses: a DIRECT insert of a second row with the same azureId must be rejected by Mongo.
    await expect(
      mongo.tenantDbForOrgStore().collection(`o_${ORG}_vms`).insertOne({ ...doc({ _id: 'v-other' }), orgId: ORG }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  maybe()('a worker row discovered BEFORE the confirm does not strand the reservation', async () => {
    await repo.upsertByAzureId(ctx, 'pending:v-res', doc({}));
    // The worker passes first: it sees a live VM no row claims and inserts its own mirror keyed _id = azureId.
    const CREATED = new Date('2026-11-05T20:33:00.000Z');
    await repo.upsertByAzureId(ctx, REAL_ID, doc({ _id: REAL_ID, azureId: REAL_ID, powerState: 'running', cloudCreatedAt: CREATED }));

    await expect(repo.markProvisioned(ctx, 'v-res', REAL_ID)).resolves.toBeUndefined();

    // The RESERVATION keeps its identity — a client already holds `v-res` — and now carries the real id.
    const reservation = await repo.getByAzureId(ctx, REAL_ID);
    expect(reservation).toMatchObject({ _id: 'v-res', azureId: REAL_ID, powerState: 'running' });
    // ...and the cloud creation time the worker read moves with it (codex 2026-11-14, disk-ay-basi-hatasi).
    expect(reservation?.cloudCreatedAt).toEqual(CREATED);
    // And exactly one row describes the machine: the discovered one yielded rather than surviving beside it.
    const rows = await repo.listByAccount(ctx, 'acc-l03');
    expect(rows).toHaveLength(1);
  });

  maybe()('the ordinary confirm, with no worker row, is unchanged', async () => {
    await repo.upsertByAzureId(ctx, 'pending:v-res', doc({}));
    await expect(repo.markProvisioned(ctx, 'v-res', REAL_ID)).resolves.toBeUndefined();
    expect(await repo.getByAzureId(ctx, REAL_ID)).toMatchObject({ _id: 'v-res', powerState: 'starting' });
  });

  maybe()('a conflict that is NOT a worker-discovered row is raised, never quietly deleted', async () => {
    // Two reservations claiming one machine is a DIFFERENT defect. Resolving it here would destroy a row this
    // method has no standing to judge, so it refuses loudly instead.
    await repo.upsertByAzureId(ctx, 'pending:v-res', doc({}));
    await repo.upsertByAzureId(ctx, REAL_ID, doc({ _id: 'v-another-reservation', azureId: REAL_ID }));

    await expect(repo.markProvisioned(ctx, 'v-res', REAL_ID)).rejects.toThrow(/must not remove/);

    // Nothing was destroyed: both rows still stand for whoever has to look at them.
    const rows = await repo.listByAccount(ctx, 'acc-l03');
    expect(rows).toHaveLength(2);
  });

  maybe()('a reservation that vanished before the confirm still fails explicitly', async () => {
    await expect(repo.markProvisioned(ctx, 'v-gone', REAL_ID)).rejects.toThrow(/vanished before confirm/);
  });
});

// Durable observation state is not reconstructible from the next read alone:
// its version must remain aligned with the independently persisted evidence head.
describe('create-confirm durable observation handoff regression', () => {
  let mongo: MongoService;
  let repo: MongoVmsRepo;
  let store: OrgStore;
  let available = true;
  beforeAll(async () => {
    mongo = new MongoService();
    try { await mongo.onModuleInit(); available = mongo.isConnected(); } catch { available = false; }
    assertMongoIfRequired(available);
    if (available) { store = new OrgStore(mongo); repo = new MongoVmsRepo(store); }
  }, 60_000);
  afterAll(async () => { if (available) await mongo.onApplicationShutdown?.(); });
  beforeEach(async () => { if (available) await store.for('oConfirmDurable').collection('vms').deleteMany({}); });
  it('retains the discovered observation version so the next trusted worker write can advance', async () => {
    if (!available) return;
    const raceCtx = { orgId: 'oConfirmDurable' } as OrgContext;
    const instanceId = 'instance-confirm-durable';
    await repo.upsertByAzureId(raceCtx, 'pending:v-res', doc({}));
    await repo.upsertByAzureId(raceCtx, REAL_ID, doc({ _id: REAL_ID, azureId: REAL_ID,
      powerState: 'starting', vmId: instanceId, observedPowerVersion: 1,
      observedPowerState: 'starting', vmIdSeenAt: new Date('2026-11-05T00:00:00Z'),
    }));
    await repo.recordCreationIdentity(raceCtx, 'v-res', { createdVmId: instanceId, createdOsDiskId: null });
    await repo.markProvisioned(raceCtx, 'v-res', REAL_ID);
    expect(await repo.get(raceCtx, 'v-res')).toMatchObject({ observedPowerVersion: 1, vmId: instanceId });
    const now = new Date();
    const advanced = await mongo.withTransaction(session => repo.mirrorPowerObservation(raceCtx,
      doc({ azureId: REAL_ID, powerState: 'running' }),
      { vmId: instanceId, powerVersion: 2, readStartedAt: now, observedAt: now }, session));
    expect(advanced).toBe(true);
  });
  async function seeded(over: Partial<VmDoc> = {}, identity = 'vm-one') {
    const raceCtx = { orgId: 'oConfirmDurable' } as OrgContext;
    await repo.upsertByAzureId(raceCtx, 'pending:v-res', doc({ createRequestId: 'req-keep', payloadHash: 'hash-keep' }));
    await repo.upsertByAzureId(raceCtx, REAL_ID, doc({ _id: REAL_ID, azureId: REAL_ID, vmId: 'vm-one',
      observedPowerVersion: 1, observedPowerState: 'starting', stopMarkerVersion: 9,
      stopPublicationId: 'publication-one', stopClass: 'confirmed', ...over }));
    expect(await repo.markQuarantinedIfUnchanged(raceCtx, REAL_ID, 'not-found', 0)).toBe(true);
    if (identity) await repo.recordCreationIdentity(raceCtx, 'v-res', { createdVmId: identity, createdOsDiskId: 'disk-created' });
    return raceCtx;
  }
  it('moves complete observation/marker pairs while preserving the immutable create journal', async () => {
    if (!available) return; const raceCtx = await seeded(); await repo.markProvisioned(raceCtx, 'v-res', REAL_ID);
    expect(await repo.get(raceCtx, 'v-res')).toMatchObject({ vmId: 'vm-one', observedPowerVersion: 1,
      stopMarkerVersion: 9, stopPublicationId: 'publication-one', stopClass: 'confirmed',
      quarantinedAt: expect.any(Date), quarantineVersion: 1,
      createId: 'v-res', createdVmId: 'vm-one', createdOsDiskId: 'disk-created',
      createRequestId: 'req-keep', payloadHash: 'hash-keep' });
    expect(await repo.get(raceCtx, REAL_ID)).toBeNull();
  });
  it.each([
    { accountId: 'foreign-account' }, { vmId: 'foreign-incarnation' }, { deleting: 'delete-in-flight' },
  ])('refuses a foreign account/incarnation or active delete without losing either row (%j)', async over => {
    if (!available) return; const raceCtx = await seeded(over);
    await expect(repo.markProvisioned(raceCtx, 'v-res', REAL_ID)).rejects.toThrow(/must not remove/);
    expect(await repo.get(raceCtx, 'v-res')).toMatchObject({ azureId: 'pending:v-res' });
    expect(await repo.get(raceCtx, REAL_ID)).not.toBeNull();
  });
  it('can retain observed identity with a matching create tag without inventing creation ownership', async () => {
    if (!available) return; const raceCtx = await seeded({ tagsJson: { spotCreateId: 'v-res' } }, '');
    await repo.markProvisioned(raceCtx, 'v-res', REAL_ID);
    const row = await repo.get(raceCtx, 'v-res'); expect(row).toMatchObject({ observedPowerVersion: 1, vmId: 'vm-one' });
    expect(row?.createdVmId).toBeUndefined(); expect(row?.createdOsDiskId).toBeUndefined();
  });
  it('refuses conflicting create-tag aliases when the recorded creation identity is unavailable', async () => {
    if (!available) return;
    const raceCtx = await seeded({ tagsJson: { spotCreateId: 'v-res', SpotCreateId: 'foreign' } }, '');
    await expect(repo.markProvisioned(raceCtx, 'v-res', REAL_ID)).rejects.toThrow(/must not remove/);
    expect(await repo.get(raceCtx, REAL_ID)).not.toBeNull();
  });
  it('refuses ambiguous incarnation linkage when both recorded create identity and create tag are absent', async () => {
    if (!available) return; const raceCtx = await seeded({}, '');
    await expect(repo.markProvisioned(raceCtx, 'v-res', REAL_ID)).rejects.toThrow(/must not remove/);
    expect(await repo.get(raceCtx, REAL_ID)).not.toBeNull();
  });
  it('an aborted confirmation rolls back both the source removal and reservation update', async () => {
    if (!available) return; const raceCtx = await seeded(), original = store.withTransaction.bind(store);
    const fault = jest.spyOn(store, 'withTransaction').mockImplementationOnce(fn => original(async session => {
      await fn(session); throw Error('confirmation crash before commit');
    }));
    try { await expect(repo.markProvisioned(raceCtx, 'v-res', REAL_ID)).rejects.toThrow(/crash before commit/); }
    finally { fault.mockRestore(); }
    expect(await repo.get(raceCtx, 'v-res')).toMatchObject({ azureId: 'pending:v-res' });
    expect(await repo.get(raceCtx, REAL_ID)).toMatchObject({ observedPowerVersion: 1, stopMarkerVersion: 9 });
  });
  it('a confirmation retry preserves a newer worker observation instead of resetting it to starting', async () => {
    if (!available) return; const raceCtx = await seeded(); await repo.markProvisioned(raceCtx, 'v-res', REAL_ID);
    await repo.applyManualIntent(raceCtx, 'v-res', { powerState: 'running' });
    await repo.markProvisioned(raceCtx, 'v-res', REAL_ID);
    expect(await repo.get(raceCtx, 'v-res')).toMatchObject({ powerState: 'running', observedPowerVersion: 1 });
  });
  it('retries a real concurrent source update and moves its latest version and marker together', async () => {
    if (!available) return; const raceCtx = await seeded(), original = Collection.prototype.deleteOne; let injected = false;
    const race = jest.spyOn(Collection.prototype, 'deleteOne').mockImplementation(async function(this: Collection<Document>, filter: Filter<Document> = {}, options?: DeleteOptions) {
      if (!injected && this.collectionName === 'o_oConfirmDurable_vms' && options?.session && String(filter._id) === REAL_ID) {
        injected = true;
        await this.updateOne({ _id: REAL_ID } as never, { $set: { observedPowerVersion: 2, stopMarkerVersion: 10 } });
      }
      return original.call(this, filter, options);
    });
    try { await repo.markProvisioned(raceCtx, 'v-res', REAL_ID); } finally { race.mockRestore(); }
    expect(injected).toBe(true);
    expect(await repo.get(raceCtx, 'v-res')).toMatchObject({ observedPowerVersion: 2, stopMarkerVersion: 10 });
  });

});
