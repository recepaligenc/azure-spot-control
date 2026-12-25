import { BillingAdmissionRepo } from '../src/billing/billing-admission.repo';
import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { BillingService } from '../src/billing/billing.service';
import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgService } from '../src/org/org.service';
import { OrgStore } from '../src/org/org-store';
import { MongoAccountsRepo, type AccountDoc } from '../src/org/repos/accounts.repo';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { WorkerHeartbeatRepo } from '../src/org/worker-heartbeat/worker-heartbeat.repo';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { BoxActivityRegistry } from '../src/org/mt-vms/box-activity-registry';
import { MongoBoxOperationsRepo } from '../src/org/repos/box-operations.repo';
import { AzureSeamFactory } from '../src/providers/azure/azure-seam-factory';
import { MANAGED_BY_VALUE, TAG, type ManagedVm } from '../src/azure/vm-tags';

// Live Mongo REPLICA SET — proves the MT reconcile WORKER physically isolates per org end-to-end (real per-org
// o_<orgId>_vms collections + the spotOrg-nonce gate), not just with unit mocks. Azure + the credential factory are
// mocked (no live Azure / no real cred decryption); Mongo is REAL. Skips cleanly if the replica set isn't reachable.
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_mt_test?replicaSet=rs0&directConnection=true';

const managed = (nonce: string, extra: Record<string, string> = {}) => ({ [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: nonce, ...extra });
// SEAM REWIRE (Step 5): the worker's fresh per-box read now routes through the Azure provider-seam adapter, which
// re-parses the canonical ARM id (`armIdToLocator`) and gates it (well-formed grammar + the embedded subscription must
// equal the account scope — the cross-account IDOR refusal, BLOCKER #1). So the fixture must carry a WELL-FORMED ARM id
// whose subscription is the SHARED subscription both accounts use (`shared-sub`), not a synthetic `/sub/shared/<name>`
// (which the grammar gate rejects → `malformed_id` → nothing mirrored). The `name` segment matches the mocked
// `getManagedVm(_, _, name)` lookup; `resourceGroup` stays `rg`.
const SHARED_SUB = 'shared-sub';
function mkVm(name: string, tags: Record<string, string>): ManagedVm {
  const azureId = `/subscriptions/${SHARED_SUB}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${name}`;
  return { azureId, name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot', powerState: 'deallocated', tags };
}

describe('MtReconcileService — per-org PHYSICAL isolation (live replica set, Azure mocked)', () => {
  let mongo: MongoService;
  let orgs: OrgService;
  let vmsRepo: MongoVmsRepo;
  let worker: MtReconcileService;
  let available = true;
  // a SHARED subscription holding BOTH orgs' VMs — the only thing keeping them apart is the spotOrg nonce gate
  let world: ManagedVm[] = [];

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    /**
     * A SEPARATE NAMESPACE, but not a SHARED one (2026-09-08).
     *
     * This line used to read `= 'idlezero_mt_test'`, a fixed name — and that made this suite escape BOTH layers of
     * database isolation: `scripts/e2e.sh` gives each RUN its own database, and `jest-e2e.setup.ts` gives each
     * WORKER its own, and a hard-coded name ignores both. Since this suite calls `dropDatabase()` to prove
     * isolation from a clean slate, every other worker and every concurrent run sharing that fixed name could
     * have its collections deleted mid-create — which is exactly the failure observed today:
     * `Cannot create collection … - database is in the process of being dropped`.
     *
     * Deriving from `MONGO_DB` keeps the intent (a namespace of this suite's own, separate from the main one)
     * without keeping the collision.
     */
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_mt`;
    mongo = new MongoService();
    try {
      await mongo.onModuleInit();
      if (!mongo.isConnected()) available = false;
    } catch {
      available = false;
    }
    // required-but-disconnected ⇒ fail LOUDLY here, never silent-skip to a false-green (requiredness = pristine
    // operator intent, snapshot at guard-module load BEFORE this beforeAll self-set process.env.MONGO_URI above).
    assertMongoIfRequired(available);
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('Mongo replica set not reachable — skipping MT worker isolation e2e (start spotctl-mongo to run)');
      return;
    }
    const store = new OrgStore(mongo);
    orgs = new OrgService(mongo);
    const accountsRepo = new MongoAccountsRepo(store);
    vmsRepo = new MongoVmsRepo(store);
    const auditRepo = new MongoAuditRepo(store);
    const vmsService = new MtVmsService(vmsRepo, accountsRepo, {} as never, auditRepo, {} as never); // syncFromAzure only touches the vms repo (provisioner stub unused here)
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();

    // two orgs, each with its own account (auto-minted spOrgNonce); the worker iterates them
    const orgA = await orgs.createOrg({ name: 'Org A' }, 'userA');
    const orgB = await orgs.createOrg({ name: 'Org B' }, 'userB');
    const sharedSub = SHARED_SUB; // the ARM-id subscription (mkVm) MUST equal the account scope — else the seam's cross-account IDOR gate refuses the read
    const acctA = await accountsRepo.create({ userId: 'userA', orgId: orgA._id, role: 'org-admin', subtreeIds: [orgA._id] }, {
      name: 'a', subscriptionId: sharedSub, azureTenantId: 't', source: 'sp-secret', spClientId: 'c', spSecretEnc: 'enc', isDefault: true,
    }, 1);
    const acctB = await accountsRepo.create({ userId: 'userB', orgId: orgB._id, role: 'org-admin', subtreeIds: [orgB._id] }, {
      name: 'b', subscriptionId: sharedSub, azureTenantId: 't', source: 'sp-secret', spClientId: 'c', spSecretEnc: 'enc', isDefault: true,
    }, 1);

    // the SHARED subscription lists BOTH orgs' VMs (a-vm tagged with A's nonce, b-vm with B's) + a foreign one
    world = [
      mkVm('a-vm', managed(acctA.spOrgNonce)),
      mkVm('b-vm', managed(acctB.spOrgNonce)),
      mkVm('untagged', { [TAG.managedBy]: MANAGED_BY_VALUE }), // managed but unclaimed → neither org
    ];

    // SEAM REWIRE (Step 5): the worker reads inventory/power/session through the per-context provider seam. Mock the
    // Azure SDK surface the adapter DELEGATES to (compute/inventory) + the decrypt factory; everything else is REAL —
    // the live Mongo `accountsRepo.get` is the ctx-bound resolver, so the secretless-ref → AccountDoc resolution +
    // the per-org isolation are exercised end-to-end against the real replica set, not a unit fake.
    const compute = {
      getManagedVm: async (_ref: unknown, _rg: string, name: string) => world.find((v) => v.name === name) ?? null,
      start: async () => undefined,
      deallocate: async () => undefined,
      casOverrideTag: async () => ({ written: true }), // present for the port; the worker never calls it (read-only on intent)
    };
    const inventory = {
      listManagedVmRefsWithTags: async () => world.map((v) => ({ azureId: v.azureId, name: v.name, resourceGroup: v.resourceGroup, tags: v.tags })),
    };
    // the decrypt factory the adapter mints through (checkSession = "try to mint, catch"); a dummy TokenCredential —
    // the mocked compute ignores creds, so no live Azure call is made. Reached only via the real ctx-bound resolver.
    const credentialFactory = { credentialFor: (_doc: AccountDoc) => ({ getToken: async () => ({ token: 'x', expiresOnTimestamp: Date.now() + 3_600_000 }) }) as never };
    const seams = new AzureSeamFactory({
      compute: compute as never,
      cost: { subscriptionTotal: async () => { throw new Error('worker reads no cost'); }, monthToDate: async () => { throw new Error('worker reads no cost'); } } as never,
      inventory: inventory as never,
      credentialFactory: credentialFactory as never,
      accountLookup: (lookupCtx, id) => accountsRepo.get(lookupCtx, id),
    });
    const scheduler = { doesExist: () => false, deleteInterval: () => undefined } as never;
    // Wave-1 added the projection deps (idle workload port + rates). The projection pass is best-effort + secondary to
    // this ISOLATION test, so fakes suffice: workload mirrors a default; rates return null (unknown → never $0). They
    // never throw, so the worker converges normally and the per-org isolation assertions are unaffected.
    const idle = { getEffectiveWorkloadForMirror: async () => 'interactive' } as never;
    const rates = { getHourlyRate: async () => null, getDiskMonthly: async () => null, getPublicIpHourly: async () => null } as never;
    // The worker reads the org-default schedule tz for schedule-driven power decisions (TZ-4). This isolation test
    // doesn't exercise schedules, so a fake returning the deployment default suffices (never throws).
    const settingsRepo = { load: async () => ({ scheduleTzDefault: 'Europe/London' }) } as never;
    worker = new MtReconcileService(mongo, orgs, accountsRepo, vmsRepo, auditRepo, vmsService, seams, scheduler, idle, rates, settingsRepo, new BillingAdmissionService(new BillingAdmissionRepo(mongo), new BillingService(mongo), orgs, store),
      new BoxActivityRegistry(), new MongoBoxOperationsRepo(store, mongo),
      // the per-org heartbeat store the worker persists its liveness to (added 2026-10-17; this hand-built worker was
      // never given it, so the whole isolation suite stopped compiling — found 2026-10-21)
      new WorkerHeartbeatRepo(mongo),
      new OwnershipRepo(mongo));

    await worker.runOnce();
  });

  afterAll(async () => {
    if (available) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  const ctx = (orgId: string) => ({ userId: 'system', orgId, role: 'system', subtreeIds: [orgId] });

  it('each org mirrors ONLY its own VM into its OWN collection — the foreign VM never crosses (shared subscription)', async () => {
    if (!available) return;
    const [orgA, orgB] = (await orgs.listActiveOrgIds());
    const aVms = await vmsRepo.list(ctx(orgA));
    const bVms = await vmsRepo.list(ctx(orgB));
    // org A's collection has a-vm and NOT b-vm (or the untagged one); org B vice-versa
    expect(aVms.map((v) => v.name).sort()).toEqual(['a-vm']);
    expect(bVms.map((v) => v.name).sort()).toEqual(['b-vm']);
    // physically isolated: each row is org-stamped to its own collection
    expect(aVms[0].orgId).toBe(orgA);
    expect(bVms[0].orgId).toBe(orgB);
  });

  it('the pass is clean and counts only the gated VMs (the untagged + cross-org ones are rejected, not mirrored)', async () => {
    if (!available) return;
    const status = worker.getStatus();
    expect(status.lastRunOk).toBe(true);
    // 2 orgs, 1 account each, exactly 1 claimed VM each → 2 mirrored; the untagged VM and each org's foreign VM are gated out
    expect(status.vms).toBe(2);
    expect(status.orgs).toBe(2);
  });
});
