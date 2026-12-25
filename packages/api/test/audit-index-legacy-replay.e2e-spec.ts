import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgStore, tenantCollectionName } from '../src/org/org-store';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * The per-org `audit` collection gets real indexes, and an event-derived append finds a row the OLD code wrote
 * (2026-09-19 — findings `audit-collection-has-no-index` and L02).
 *
 * Both halves are asked of the DATABASE: the indexes by `listIndexes`, the lookup by `explain`. A behavioural test
 * alone would pass on a collection scan — the whole point of the index is that the lookup is not one.
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_test?directConnection=true';
const ORG = 'oAudIdx';
const ctx = { orgId: ORG, userId: 'system:test' } as OrgContext;
const VM = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';

describe('audit indexes + legacy replay (L02)', () => {
  let mongo: MongoService;
  let available = true;
  let store: OrgStore;
  let repo: MongoAuditRepo;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // Derived, never fixed (scripts/e2e.sh gives each run its own database; jest-e2e.setup.ts each worker).
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_audidx`;
    mongo = new MongoService();
    try { await mongo.onModuleInit(); if (!mongo.isConnected()) available = false; } catch { available = false; }
    assertMongoIfRequired(available);
  }, 60_000);
  afterAll(async () => {
    if (available) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.onApplicationShutdown?.(); }
  });
  beforeEach(async () => {
    if (!available) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
    store = new OrgStore(mongo); // fresh: OrgStore memoises provisioning, and a dropped DB loses its indexes
    await store.provision(ORG);
    repo = new MongoAuditRepo(store);
  });
  const maybe = () => (available ? it : it.skip);
  const raw = () => mongo.tenantDbForOrgStore().collection(tenantCollectionName(ORG, 'audit'));

  maybe()('provisioning declares one index per real query shape, and the replay one is partial', async () => {
    const idx = await raw().listIndexes().toArray();
    const keys = idx.map((i) => JSON.stringify(i.key));
    expect(keys).toEqual(expect.arrayContaining([
      '{"createdAt":-1}', '{"vmAzureId":1,"createdAt":-1}', '{"action":1,"createdAt":-1}',
      '{"providerEventId":1,"action":1,"vmAzureId":1}',
    ]));
    const replay = idx.find((i) => JSON.stringify(i.key) === '{"providerEventId":1,"action":1,"vmAzureId":1}');
    expect(replay?.partialFilterExpression).toEqual({ providerEventId: { $exists: true } });
    expect(replay?.unique).toBeUndefined(); // a legacy duplicate must not break provisioning
  });

  maybe()('a replay of a fact the OLD code recorded under a random id writes nothing new (was 1 → 2)', async () => {
    await raw().insertOne({
      _id: 'e' + '1'.repeat(24), orgId: ORG, createdAt: new Date('2026-09-01T00:00:00Z'), actorUserId: 'system:event-ingest',
      action: 'evicted', vmAzureId: VM, providerEventId: 'legacy-evt', confirmedByApi: true,
    } as never);
    const got = await repo.append(ctx, { actorUserId: 'system:event-ingest', action: 'evicted', vmAzureId: VM, providerEventId: 'legacy-evt' });
    expect(got._id).toBe('e' + '1'.repeat(24)); // the stored row is the truth, not the retry
    expect(await raw().countDocuments({ providerEventId: 'legacy-evt' })).toBe(1);
  });

  maybe()('an absent and an empty vmAzureId are one value, exactly as the id hash treats them', async () => {
    await raw().insertOne({ _id: 'eLegacyNoVm', orgId: ORG, createdAt: new Date(), actorUserId: 'x', action: 'account-note', providerEventId: 'p-novm' } as never);
    await repo.append(ctx, { actorUserId: 'x', action: 'account-note', vmAzureId: '', providerEventId: 'p-novm' });
    expect(await raw().countDocuments({ providerEventId: 'p-novm' })).toBe(1);
  });

  maybe()('the lookup is a seek on the fact, even for a VM with a long history', async () => {
    // ONE VM, fifty evictions — the realistic shape. A per-VM index alone would walk all fifty; the fact index
    // examines one. (The first version of this test used fifty different VMs, and passed with the fact index
    // removed, because the per-VM index then happened to be just as selective.)
    for (let i = 0; i < 50; i++) {
      await repo.append(ctx, { actorUserId: 'x', action: 'evicted', vmAzureId: VM, providerEventId: `e-${i}` });
    }
    const plan = await raw().find({ providerEventId: 'e-7', action: 'evicted', vmAzureId: VM }).explain('executionStats');
    const stats = (plan as { executionStats: { totalDocsExamined: number } }).executionStats;
    expect(JSON.stringify((plan as { queryPlanner: unknown }).queryPlanner)).toContain('IXSCAN');
    expect(stats.totalDocsExamined).toBe(1);
  });

  maybe()('a user ACTION is never deduplicated: two identical actions stay two rows', async () => {
    await repo.append(ctx, { actorUserId: 'u1', action: 'start', vmAzureId: VM });
    await repo.append(ctx, { actorUserId: 'u1', action: 'start', vmAzureId: VM });
    expect(await raw().countDocuments({ action: 'start', vmAzureId: VM })).toBe(2);
  });

  maybe()('a different fact for the same event id is its own row (action is part of the fact)', async () => {
    await repo.append(ctx, { actorUserId: 'x', action: 'evicted', vmAzureId: VM, providerEventId: 'same' });
    await repo.append(ctx, { actorUserId: 'x', action: 'event-superseded', vmAzureId: VM, providerEventId: 'same' });
    expect(await raw().countDocuments({ providerEventId: 'same' })).toBe(2);
  });
});
