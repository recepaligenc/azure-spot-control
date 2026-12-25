import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgStore, tenantCollectionName } from '../src/org/org-store';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * A list that SHOWS the fact time also ORDERS and CUTS by it (same-model falsification T9, 2026-09-22).
 *
 * The box timeline and the eviction history display `occurredAt ?? createdAt`, but sorted by `createdAt` — so an
 * event delivered late was shown out of order, and the "newest N" was chosen by when we heard of it. Asked of the
 * DATABASE, because the sort is an aggregation expression a mocked repo cannot evaluate.
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_test?directConnection=true';
const ORG = 'oFactOrd';
const ctx = { orgId: ORG, userId: 'system:test' } as OrgContext;
const VM = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
const at = (h: number) => new Date(Date.UTC(2026, 8, 20, h));

describe('audit lists that show the fact time order by it (T9)', () => {
  let mongo: MongoService;
  let available = true;
  let repo: MongoAuditRepo;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // Derived, never fixed (scripts/e2e.sh gives each run its own database; jest-e2e.setup.ts each worker).
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_factord`;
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
    const store = new OrgStore(mongo);
    await store.provision(ORG);
    repo = new MongoAuditRepo(store);
    // LATE: recorded last (10:00) but happened first (01:00). PLAIN: no provider time — its fact time is its record
    // time. ON-TIME: happened 07:00, recorded 08:00.
    await mongo.tenantDbForOrgStore().collection(tenantCollectionName(ORG, 'audit')).insertMany([
      { _id: 'late', orgId: ORG, actorUserId: 'system:event-ingest', action: 'evicted', vmAzureId: VM, createdAt: at(10), occurredAt: at(1) },
      { _id: 'plain', orgId: ORG, actorUserId: 'u1', action: 'capacity-blocked', vmAzureId: VM, createdAt: at(5) },
      { _id: 'ontime', orgId: ORG, actorUserId: 'system:event-ingest', action: 'recovered', vmAzureId: VM, createdAt: at(8), occurredAt: at(7) },
    ] as never);
  });
  const maybe = () => (available ? it : it.skip);

  maybe()('the box timeline is newest-first by when it HAPPENED (was: late, ontime, plain)', async () => {
    const rows = await repo.listByVmAzureId(ctx, VM, 50);
    expect(rows.map((r) => r._id)).toEqual(['ontime', 'plain', 'late']);
    expect((rows[0] as unknown as Record<string, unknown>).__factAt).toBeUndefined(); // the sort key does not leak
  });

  maybe()('the top-N cut is by fact time too: a late, old event does not push a newer one off the page', async () => {
    expect((await repo.listByVmAzureId(ctx, VM, 2)).map((r) => r._id)).toEqual(['ontime', 'plain']);
  });

  maybe()('the eviction history orders and cuts the same way', async () => {
    const kinds = ['evicted', 'recovered', 'capacity-blocked'];
    expect((await repo.listRecentByActions(ctx, kinds, 200)).map((r) => r._id)).toEqual(['ontime', 'plain', 'late']);
    expect((await repo.listRecentByActions(ctx, kinds, 1)).map((r) => r._id)).toEqual(['ontime']);
  });

  maybe()('another org\'s box with the same id is not read', async () => {
    const other = { orgId: 'oFactOther', userId: 'system:test' } as OrgContext;
    const store = new OrgStore(mongo);
    await store.provision(other.orgId);
    expect(await new MongoAuditRepo(store).listByVmAzureId(other, VM, 50)).toEqual([]);
  });
});
