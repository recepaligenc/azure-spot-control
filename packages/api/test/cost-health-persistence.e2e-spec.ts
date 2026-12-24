import { MongoClient, Db } from 'mongodb';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { assertMongoIfRequired } from './mongo-guard';

describe('cost throttle health — real Mongo atomicity and isolation', () => {
  let client: MongoClient;
  let db: Db;
  let repo: MongoAccountsRepo;
  let connected = false;
  const ctx: OrgContext = { userId: 'u', orgId: 'costrepairtest', role: 'org-admin', subtreeIds: ['costrepairtest'] };
  const other: OrgContext = { ...ctx, orgId: 'othercostrepair', subtreeIds: ['othercostrepair'] };
  const retryAt = new Date('2099-01-01T00:00:00Z');
  const guard = { credentialGeneration: 2, scopeRg: 'non-prod' };
  const throttle = { lastError: null, lastCostError: '$literal-safe-throttle', lastCostErrorCategory: 'transient' as const, lastCostRetryAt: retryAt };
  const coll = () => db.collection('o_costrepairtest_accounts');
  beforeAll(async () => {
    if (process.env.MONGO_URI) {
      client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
      try { await client.connect(); connected = true; } catch { /* guard below fails when required */ }
    }
    assertMongoIfRequired(connected);
    if (!connected) return;
    db = client.db(`${process.env.MONGO_DB}_costhealth`);
    repo = new MongoAccountsRepo(new OrgStore({ tenantDbForOrgStore: () => db } as never));
  });
  beforeEach(async () => {
    if (!connected) return;
    await db.dropDatabase();
    await coll().insertOne({ _id: 'a', orgId: ctx.orgId, ...guard, subscriptionId: 's', createdAt: new Date() } as never);
  });
  afterAll(async () => { if (connected) await db.dropDatabase(); await client?.close(); });

  it.each(['forbidden', 'unauthorized'])('a throttle preserves current %s denial and acknowledgment, then actual success clears both', async category => {
    if (!connected) return;
    const ack = category === 'unauthorized' ? new Date(0) : null;
    // This denial is written AFTER the caller could have read its probe snapshot.
    await coll().updateOne({ _id: 'a' } as never, { $set: { lastCostError: 'current denial', lastCostErrorCategory: category, costAcknowledgedAt: ack } });
    const paused = await repo.setHealth(ctx, 'a', throttle, guard);
    expect(paused).toMatchObject({ lastCostError: 'current denial', lastCostErrorCategory: category, costAcknowledgedAt: ack, lastCostRetryAt: retryAt });
    const ok = await repo.setHealth(ctx, 'a', { lastError: null, lastCostOkAt: new Date(), lastCostError: null, lastCostErrorCategory: null, lastCostRetryAt: null }, guard);
    expect(ok).toMatchObject({ lastCostError: null, lastCostErrorCategory: null, lastCostRetryAt: null, costAcknowledgedAt: null });
  });

  it('a first throttle prevents old success from being current proof and stores literal text', async () => {
    if (!connected) return;
    const old = new Date(0);
    await coll().updateOne({ _id: 'a' } as never, { $set: { lastCostOkAt: old, lastCostError: null } });
    const row = await repo.setHealth(ctx, 'a', throttle, guard);
    expect(row).toMatchObject({ lastCostOkAt: old, lastCostError: '$literal-safe-throttle', lastCostErrorCategory: 'transient', lastCostRetryAt: retryAt });
  });

  it('a concurrent denial and throttle cannot finish with the denial erased', async () => {
    if (!connected) return;
    await Promise.all([
      repo.setHealth(ctx, 'a', throttle, guard),
      repo.setHealth(ctx, 'a', { lastError: null, lastCostError: 'denied now', lastCostErrorCategory: 'forbidden', lastCostRetryAt: null }, guard),
    ]);
    expect(await repo.get(ctx, 'a')).toMatchObject({ lastCostError: 'denied now', lastCostErrorCategory: 'forbidden' });
  });

  it('rotated credentials, changed scopes and other orgs cannot receive stale retry metadata', async () => {
    if (!connected) return;
    expect(await repo.setHealth(ctx, 'a', throttle, { ...guard, credentialGeneration: 1 })).toBeNull();
    expect(await repo.setHealth(ctx, 'a', throttle, { ...guard, scopeRg: 'other' })).toBeNull();
    expect(await repo.setHealth(other, 'a', throttle, guard)).toBeNull();
    expect(await repo.get(ctx, 'a')).not.toHaveProperty('lastCostRetryAt');
  });
});
