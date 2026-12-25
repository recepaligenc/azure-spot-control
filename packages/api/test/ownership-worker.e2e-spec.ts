import { BillingAdmissionRepo } from '../src/billing/billing-admission.repo';
import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { BillingService } from '../src/billing/billing.service';
import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgService } from '../src/org/org.service';
import { OrgStore } from '../src/org/org-store';
import { MongoAccountsRepo, type AccountDoc } from '../src/org/repos/accounts.repo';
import { OwnershipRepo, REGISTRY_RETENTION_MS } from '../src/org/ownership/ownership.repo';
import { azureRefFromId } from '../src/org/ownership/ownership-record';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { WorkerHeartbeatRepo } from '../src/org/worker-heartbeat/worker-heartbeat.repo';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { BoxActivityRegistry } from '../src/org/mt-vms/box-activity-registry';
import { MongoBoxOperationsRepo } from '../src/org/repos/box-operations.repo';
import { AzureSeamFactory } from '../src/providers/azure/azure-seam-factory';
import { MANAGED_BY_VALUE, TAG, type ManagedVm } from '../src/azure/vm-tags';

/**
 * The reconcile worker's observation generation (design §13.7, AC6) against a LIVE Mongo replica set; Azure and the
 * credential factory are mocked, the registry (`vm_claims`) and the per-org mirror collection are real.
 *
 * The worker is "paused between its read and its insert" by a hook the mocked Azure read runs: the registry document
 * is read BEFORE that fresh read (§13.7), so whatever the hook does to the document happens after the worker's read and
 * before its write — exactly the window the fence closes.
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_mt_test?replicaSet=rs0&directConnection=true';
const SUB = 'ow-sub';
const NAME = 'ow-vm';
const ARM_ID = `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${NAME}`;
const REG_ID = ARM_ID.toLowerCase();
const DAY = 24 * 60 * 60 * 1000;

describe('MtReconcileService — observation generation / ownership fence (live replica set, Azure mocked)', () => {
  let mongo: MongoService;
  let orgId: string;
  let accountId: string;
  let vmsRepo: MongoVmsRepo;
  let ownership: OwnershipRepo;
  let worker: MtReconcileService;
  let available = true;
  let world: ManagedVm[] = [];
  /** Runs inside the mocked fresh Azure read — i.e. after the worker's registry read and before its write. */
  let onFreshRead: (() => Promise<void>) | null = null;

  const claims = () => mongo.registryCollection('vm_claims');
  const ctx = () => ({ userId: 'system', orgId, role: 'system', subtreeIds: [orgId] });
  const confirmedDoc = (gen: number) => ({
    _id: REG_ID, orgId, accountId, azure: azureRefFromId(REG_ID), state: 'confirmed', gen, nonce: 'none', claimedAt: new Date(), receipts: [],
  });

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // derive a namespace from the run's own database (never a fixed name — see mt-reconcile-isolation.e2e-spec.ts)
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_ow`;
    mongo = new MongoService();
    try {
      await mongo.onModuleInit();
      if (!mongo.isConnected()) available = false;
    } catch {
      available = false;
    }
    assertMongoIfRequired(available);
    if (!available) {
      console.warn('Mongo replica set not reachable — skipping ownership worker e2e (start spotctl-mongo to run)');
      return;
    }
    const store = new OrgStore(mongo);
    const orgs = new OrgService(mongo);
    const accountsRepo = new MongoAccountsRepo(store);
    vmsRepo = new MongoVmsRepo(store);
    ownership = new OwnershipRepo(mongo);
    const auditRepo = new MongoAuditRepo(store);
    const vmsService = new MtVmsService(vmsRepo, accountsRepo, {} as never, auditRepo, {} as never);
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();

    const org = await orgs.createOrg({ name: 'Org OW' }, 'userOW');
    orgId = org._id;
    const acct = await accountsRepo.create({ userId: 'userOW', orgId, role: 'org-admin', subtreeIds: [orgId] }, {
      name: 'ow', subscriptionId: SUB, azureTenantId: 't', source: 'sp-secret', spClientId: 'c', spSecretEnc: 'enc', isDefault: true,
    }, 1);
    accountId = acct._id;
    world = [{
      azureId: ARM_ID, name: NAME, resourceGroup: 'rg', region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot', powerState: 'deallocated',
      tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: acct.spOrgNonce },
    }];

    const compute = {
      getManagedVm: async (_ref: unknown, _rg: string, name: string) => {
        if (onFreshRead) await onFreshRead();
        return world.find((v) => v.name === name) ?? null;
      },
      start: async () => undefined,
      deallocate: async () => undefined,
      casOverrideTag: async () => ({ written: true }),
    };
    const inventory = { listManagedVmRefsWithTags: async () => world.map((v) => ({ azureId: v.azureId, name: v.name, resourceGroup: v.resourceGroup, tags: v.tags })) };
    const credentialFactory = { credentialFor: (_doc: AccountDoc) => ({ getToken: async () => ({ token: 'x', expiresOnTimestamp: Date.now() + 3_600_000 }) }) as never };
    const seams = new AzureSeamFactory({
      compute: compute as never,
      cost: { subscriptionTotal: async () => { throw new Error('worker reads no cost'); }, monthToDate: async () => { throw new Error('worker reads no cost'); } } as never,
      inventory: inventory as never,
      credentialFactory: credentialFactory as never,
      accountLookup: (lookupCtx, id) => accountsRepo.get(lookupCtx, id),
    });
    const scheduler = { doesExist: () => false, deleteInterval: () => undefined } as never;
    const idle = { getEffectiveWorkloadForMirror: async () => 'interactive' } as never;
    const rates = { getHourlyRate: async () => null, getDiskMonthly: async () => null, getPublicIpHourly: async () => null } as never;
    const settingsRepo = { load: async () => ({ scheduleTzDefault: 'Europe/London' }) } as never;
    worker = new MtReconcileService(mongo, orgs, accountsRepo, vmsRepo, auditRepo, vmsService, seams, scheduler, idle, rates, settingsRepo,
      new BillingAdmissionService(new BillingAdmissionRepo(mongo), new BillingService(mongo), orgs, store),
      new BoxActivityRegistry(), new MongoBoxOperationsRepo(store, mongo), new WorkerHeartbeatRepo(mongo), ownership);
  });

  beforeEach(async () => {
    if (!available) return;
    onFreshRead = null;
    await claims().deleteMany({ _id: REG_ID } as never);
    for (const row of await vmsRepo.list(ctx())) await vmsRepo.remove(ctx(), row._id);
  });

  afterAll(async () => {
    if (available) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  const startAdopt = async () => {
    const r = await ownership.begin({ orgId, accountId, azure: azureRefFromId(REG_ID)!, request: 'adopt', opId: 'op-1', attempt: 'att-1', actor: 'test' });
    expect(['started', 'taken-over']).toContain(r.action);
    return r;
  };

  describe('creating a row', () => {
    it('with no registry document: the row is created together with an `unclaimed` observation fence', async () => {
      if (!available) return;
      await worker.runOnce();

      const row = await vmsRepo.getByAzureId(ctx(), ARM_ID);
      expect(row?.name).toBe(NAME);
      const doc = await claims().findOne({ _id: REG_ID } as never);
      expect(doc).toMatchObject({ state: 'unclaimed', gen: 0, orgId, accountId });
      expect(doc?.lastObservedAt).toBeInstanceOf(Date);
    });

    it('with a confirmed document: the row is created and the document only gains `lastObservedAt` (same generation)', async () => {
      if (!available) return;
      await claims().insertOne(confirmedDoc(2) as never);

      await worker.runOnce();

      expect((await vmsRepo.getByAzureId(ctx(), ARM_ID))?.name).toBe(NAME);
      const doc = await claims().findOne({ _id: REG_ID } as never);
      expect(doc).toMatchObject({ state: 'confirmed', gen: 2 });
      expect(doc?.lastObservedAt).toBeInstanceOf(Date);
    });

    it('AC6: a worker paused between its read and its insert does NOT recreate a row a release removed', async () => {
      if (!available) return;
      await claims().insertOne(confirmedDoc(2) as never); // the worker reads gen 2 ...
      onFreshRead = async () => { // ... then a release completes: tombstone, gen + 1
        await claims().updateOne({ _id: REG_ID } as never, { $set: { state: 'released', gen: 3, releasedAt: new Date() } } as never);
      };

      await worker.runOnce();

      expect(await vmsRepo.getByAzureId(ctx(), ARM_ID)).toBeNull(); // no row came back
      const doc = await claims().findOne({ _id: REG_ID } as never);
      expect(doc).toMatchObject({ state: 'released', gen: 3 }); // the tombstone is untouched
      expect(doc?.lastObservedAt).toBeUndefined();
      expect(worker.getStatus().lastRunOk).toBe(true);
    });

    it('AC6: it does not create a row while an operation runs on the document', async () => {
      if (!available) return;
      const started = await startAdopt();

      await worker.runOnce();

      expect(await vmsRepo.getByAzureId(ctx(), ARM_ID)).toBeNull();
      const doc = await claims().findOne({ _id: REG_ID } as never);
      expect(doc).toMatchObject({ state: 'op', gen: started.action === 'started' || started.action === 'taken-over' ? started.doc.gen : -1 });
    });

    it('AC6: an operation that starts after the read (document absent at the read) also blocks the insert', async () => {
      if (!available) return;
      onFreshRead = async () => { await startAdopt(); };

      await worker.runOnce();

      expect(await vmsRepo.getByAzureId(ctx(), ARM_ID)).toBeNull();
      expect(await claims().findOne({ _id: REG_ID } as never)).toMatchObject({ state: 'op' });
    });

    it('AC6: an operation that starts after the read (document confirmed at the read) moves the generation and blocks the insert', async () => {
      if (!available) return;
      await claims().insertOne(confirmedDoc(2) as never);
      onFreshRead = async () => { await startAdopt(); };

      await worker.runOnce();

      expect(await vmsRepo.getByAzureId(ctx(), ARM_ID)).toBeNull();
      expect(await claims().findOne({ _id: REG_ID } as never)).toMatchObject({ state: 'op', gen: 3 });
    });

    it('a released tombstone older than the read is not a reason to refuse: the row is created', async () => {
      if (!available) return;
      await claims().insertOne({ ...confirmedDoc(4), state: 'released', releasedAt: new Date(Date.now() - 60_000) } as never);

      await worker.runOnce();

      expect((await vmsRepo.getByAzureId(ctx(), ARM_ID))?.name).toBe(NAME);
      expect(await claims().findOne({ _id: REG_ID } as never)).toMatchObject({ state: 'released', gen: 4 });
    });
  });

  describe('an existing row', () => {
    it('costs no registry read and is updated in place', async () => {
      if (!available) return;
      const old = new Date('2026-01-01T00:00:00Z');
      await vmsRepo.upsertByAzureId(ctx(), ARM_ID, {
        _id: ARM_ID, accountId, azureId: ARM_ID, name: NAME, resourceGroup: 'rg', region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot',
        maxPrice: null, powerState: 'running', desiredState: null, project: null, tagsJson: null, lastSeenAt: old,
      });
      const spy = jest.spyOn(ownership, 'get');
      try {
        await worker.runOnce();
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      const row = await vmsRepo.getByAzureId(ctx(), ARM_ID);
      expect(row?.powerState).toBe('deallocated'); // updated from the fresh read
      expect(row!.lastSeenAt.getTime()).toBeGreaterThan(old.getTime());
      expect(await claims().findOne({ _id: REG_ID } as never)).toBeNull(); // and no registry document was written for it
    });

    it('AC6: an update that matches nothing never upserts (the row was removed after the worker read it)', async () => {
      if (!available) return;
      await vmsRepo.upsertByAzureId(ctx(), ARM_ID, {
        _id: ARM_ID, accountId, azureId: ARM_ID, name: NAME, resourceGroup: 'rg', region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot',
        maxPrice: null, powerState: 'running', desiredState: null, project: null, tagsJson: null, lastSeenAt: new Date(),
      });
      onFreshRead = async () => { await vmsRepo.remove(ctx(), ARM_ID); }; // a release removes the mirror row mid-pass

      await worker.runOnce();

      expect(await vmsRepo.getByAzureId(ctx(), ARM_ID)).toBeNull();
      expect(await claims().findOne({ _id: REG_ID } as never)).toBeNull();
      expect(worker.getStatus().lastRunOk).toBe(true);
    });

    it('MongoVmsRepo.updateByAzureId returns false and writes nothing when no row exists', async () => {
      if (!available) return;
      const wrote = await vmsRepo.updateByAzureId(ctx(), ARM_ID, {
        _id: ARM_ID, accountId, azureId: ARM_ID, name: NAME, resourceGroup: 'rg', region: 'eastus', size: 's', priority: 'spot',
        maxPrice: null, powerState: 'running', desiredState: null, project: null, tagsJson: null, lastSeenAt: new Date(),
      });
      expect(wrote).toBe(false);
      expect(await vmsRepo.list(ctx())).toEqual([]);
    });
  });

  describe('retention sweep (design §13.3)', () => {
    const A = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/a';
    const doc = (id: string, over: Record<string, unknown>) => ({
      _id: id, orgId, accountId, azure: azureRefFromId(id), state: 'released', gen: 1, nonce: 'none', claimedAt: new Date(Date.now() - 30 * DAY), receipts: [], ...over,
    });
    const idOf = (n: string) => A.replace(/\/a$/, `/${n}`);

    it('removes an unlisted tombstone older than 7 days, keeps a listed one, a recent one, a confirmed one and another organization\'s', async () => {
      if (!available) return;
      const ids = ['old-unlisted', 'old-listed', 'recent', 'confirmed-old', 'other-org-old', 'old-unclaimed', 'recent-unclaimed'].map(idOf);
      await claims().deleteMany({ _id: { $in: ids } } as never);
      await claims().insertMany([
        doc(idOf('old-unlisted'), { releasedAt: new Date(Date.now() - 8 * DAY) }),
        doc(idOf('old-listed'), { releasedAt: new Date(Date.now() - 8 * DAY) }),
        doc(idOf('recent'), { releasedAt: new Date(Date.now() - 1 * DAY) }),
        doc(idOf('confirmed-old'), { state: 'confirmed', releasedAt: undefined, claimedAt: new Date(Date.now() - 30 * DAY) }),
        doc(idOf('other-org-old'), { orgId: 'some-other-org', releasedAt: new Date(Date.now() - 8 * DAY) }),
        doc(idOf('old-unclaimed'), { state: 'unclaimed', gen: 0, lastObservedAt: new Date(Date.now() - 8 * DAY) }),
        doc(idOf('recent-unclaimed'), { state: 'unclaimed', gen: 0, lastObservedAt: new Date(Date.now() - 2 * DAY) }),
      ] as never);

      const removed = await ownership.sweepStale(orgId, [idOf('Old-Listed')]); // a listed id is matched case-insensitively

      expect(removed).toBe(2);
      const left = (await claims().find({ _id: { $in: ids } } as never).toArray()).map((d) => d._id).sort();
      expect(left).toEqual(['old-listed', 'recent', 'confirmed-old', 'other-org-old', 'recent-unclaimed'].map(idOf).sort());
      expect(REGISTRY_RETENTION_MS).toBe(7 * DAY);
      await claims().deleteMany({ _id: { $in: ids } } as never);
    });

    it('a document with no usable timestamp is never removed', async () => {
      if (!available) return;
      const id = idOf('no-times');
      await claims().deleteMany({ _id: id } as never);
      await claims().insertOne({ _id: id, orgId, state: 'released', gen: 1, nonce: 'none' } as never);
      expect(await ownership.sweepStale(orgId, [])).toBe(0);
      expect(await claims().findOne({ _id: id } as never)).not.toBeNull();
      await claims().deleteMany({ _id: id } as never);
    });
  });
});
