import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgService } from '../src/org/org.service';
import { OrgStore } from '../src/org/org-store';
import { makeIdleStore } from '../src/org/mt-idle/mt-idle.module';
import type { IdlePolicyDoc, IdleSignalDoc, IdleStateDoc } from '../src/org/mt-idle/idle-store';

/**
 * Live-Mongo PHYSICAL isolation for the M9 idle fact-layer — the test that would have caught the
 * TENANT_COLLECTIONS gap (the M8-class blocker). It drives the REAL production `makeIdleStore` adapter over the
 * REAL `OrgStore` against real Mongo, so it exercises the runtime whitelist (`tenantCollectionName`) the fake-store
 * unit specs bypassed. BEFORE the fix (`idle_policy`/`idle_state`/`idle_signals` not in `TENANT_COLLECTIONS`), the
 * very first `repo.state().insertOne(...)` here threw "unknown tenant collection" → a real 500. Now it round-trips
 * into the org's own `o_<orgId>_idle_*` namespaces and proves two orgs are physically isolated.
 *
 * Mirrors mongo-isolation.e2e-spec.ts: needs MONGO_URI (directConnection=true — CLAUDE.md DoD); skips cleanly if
 * Mongo isn't reachable so the unit-style no-Mongo run stays green (mongo-required-guard.e2e fails loudly when a
 * Mongo run was intended but the connection didn't establish).
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_mt_test?replicaSet=rs0&directConnection=true';

describe('Mongo per-org PHYSICAL isolation — mt-idle fact-layer (live)', () => {
  let mongo: MongoService;
  let orgs: OrgService;
  let store: OrgStore;
  let available = true;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // Derived, not fixed — see mt-reconcile-isolation.e2e-spec.ts for why a shared name broke this.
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
      console.warn('Mongo replica set not reachable — skipping live mt-idle isolation e2e (start spotctl-mongo to run)');
      return;
    }
    orgs = new OrgService(mongo);
    store = new OrgStore(mongo);
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();
  });

  afterAll(async () => {
    if (available) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  const stateDoc = (orgId: string, vmId: string): IdleStateDoc => ({
    _id: vmId, orgId, vmId, workload: 'interactive', lastActiveAtMs: 1, lastSignalReceivedAtMs: 1,
    lastSignalSeq: 1, lastBecameRunningAtMs: 1, idleStateVersion: 1, protectedJob: null, trafficPresent: false,
    health: 'up', idleSuppressedUntilMs: null, signalSource: 'agent',
  });
  const policyDoc = (orgId: string): IdlePolicyDoc => ({
    _id: 'org-default', orgId, scope: 'org', enabled: true, idleThresholdMin: 30, graceMin: 5, bootGraceMin: 5,
    signalFreshnessSec: 900, idleOverridesSticky: false, enabledWorkloads: ['interactive'], allowCoarse: false,
  });
  const signalDoc = (orgId: string, vmId: string, seq: number): IdleSignalDoc => ({
    _id: `${vmId}-s${seq}`, orgId, vmId, seq, receivedAtMs: Date.now(), signalSource: 'agent', correlationId: 'c',
  });

  it('idle policy/state/signals WRITE then READ round-trips through OrgStore.for (would 500 before the whitelist fix)', async () => {
    if (!available) return;
    const orgA = await orgs.createOrg({ name: 'Idle A' }, 'idleA');
    await store.ensureProvisioned(orgA._id); // self-heals indexes; also proves provision() accepts the idle names
    const idleA = makeIdleStore(store).for(orgA._id);

    await idleA.policy().insertOne(policyDoc(orgA._id));
    await idleA.state().insertOne(stateDoc(orgA._id, 'vmA'));
    await idleA.signals().insertOne(signalDoc(orgA._id, 'vmA', 1));

    expect((await idleA.policy().findOne({ _id: 'org-default' }))?.orgId).toBe(orgA._id);
    expect((await idleA.state().findOne({ _id: 'vmA' }))?.vmId).toBe('vmA');
    const timeline = await idleA.signals().find({ vmId: 'vmA' }).sort({ seq: -1 }).limit(10).toArray();
    expect(timeline.map((s) => s.seq)).toEqual([1]);

    // physical namespaces exist, named from the org id
    const names = (await mongo.tenantDbForOrgStore().listCollections().toArray()).map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining([
      `o_${orgA._id}_idle_policy`, `o_${orgA._id}_idle_state`, `o_${orgA._id}_idle_signals`,
    ]));
  });

  it('two orgs are PHYSICALLY isolated — neither can read the other org idle state via its own repo', async () => {
    if (!available) return;
    const orgA = await orgs.createOrg({ name: 'Idle A2' }, 'a2');
    const orgB = await orgs.createOrg({ name: 'Idle B2' }, 'b2');
    const idle = makeIdleStore(store);

    await idle.for(orgA._id).state().insertOne(stateDoc(orgA._id, 'shared-vm-id'));
    await idle.for(orgB._id).state().insertOne(stateDoc(orgB._id, 'shared-vm-id'));

    // each org reads ONLY its own doc, even with a colliding _id — they live in different physical collections
    expect((await idle.for(orgA._id).state().findOne({ _id: 'shared-vm-id' }))?.orgId).toBe(orgA._id);
    expect((await idle.for(orgB._id).state().findOne({ _id: 'shared-vm-id' }))?.orgId).toBe(orgB._id);

    // org B's repo can never surface org A's signal (separate namespace)
    await idle.for(orgA._id).signals().insertOne(signalDoc(orgA._id, 'shared-vm-id', 7));
    expect(await idle.for(orgB._id).signals().findOne({ _id: 'shared-vm-id-s7' })).toBeNull();
    expect(await idle.for(orgA._id).signals().findOne({ _id: 'shared-vm-id-s7' })).not.toBeNull();
  });

  it('the idle_signals timeline lookup index is provisioned (per-VM ordered read is indexed)', async () => {
    if (!available) return;
    const org = await orgs.createOrg({ name: 'Idle Idx' }, 'ix');
    await store.ensureProvisioned(org._id);
    const idx = await mongo.tenantDbForOrgStore().collection(`o_${org._id}_idle_signals`).indexes();
    // { vmId: 1, seq: -1 } lookup index exists; NO unique _id index was declared (would break index-reconciliation)
    expect(idx.some((i) => i.key && (i.key as Record<string, number>).vmId === 1 && (i.key as Record<string, number>).seq === -1)).toBe(true);
    const idIdx = idx.find((i) => i.name === '_id_');
    expect(idIdx?.unique).toBeFalsy(); // the implicit _id index is NOT declared unique by us (M11 regression guard)
  });
});
