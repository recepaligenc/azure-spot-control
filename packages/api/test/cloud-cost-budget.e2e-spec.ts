import { randomBytes } from 'node:crypto';
import type { AwsCostSnapshot } from '../src/providers/aws/aws-cost-snapshot';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import type { CloudConnectionDoc } from '../src/org/mt-cloud-connections/cloud-connections.repo';
import { CloudCostBudgetRepo, type CloudCostBudget, type CloudCostQueryReservation } from '../src/org/mt-cloud-connections/cloud-cost-budget.repo';
import { isIsolatedTestMongo } from './mongo-guard';

describe('durable paid-query allowance, actual isolated Mongo, no AWS client', () => {
  let mongo: MongoService, store: OrgStore, repo: CloudCostBudgetRepo, connection: CloudConnectionDoc;
  const ctx = { orgId: 'costbudgeta', userId: 'owner', role: 'org-admin' } as OrgContext;
  const foreign = { ...ctx, orgId: 'costbudgetb' };
  const nonce = 'n' + 'a'.repeat(24), query = 'c'.repeat(64), id = () => randomBytes(16).toString('hex');
  const expiry = () => new Date(Date.now() + 60_000);
  beforeAll(async () => {
    if (!isIsolatedTestMongo()) throw new Error('Use an isolated local or explicit CI Mongo worker');
    process.env.MONGO_DB = process.env.MONGO_DB + '_costbudget';
    mongo = new MongoService(); await mongo.onModuleInit();
    if (!mongo.isConnected()) throw new Error('Actual isolated Mongo is required');
  });
  afterAll(async () => { if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase(); await mongo?.onApplicationShutdown(); });
  beforeEach(async () => {
    await mongo.tenantDbForOrgStore().dropDatabase(); store = new OrgStore(mongo); repo = new CloudCostBudgetRepo(store);
    connection = { _id: 'cc' + 'a'.repeat(24), orgId: ctx.orgId, provider: 'aws', status: 'connected', scopeId: '123456789012', generation: 1, regions: ['eu-west-1'] } as CloudConnectionDoc;
    await store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections').insertOne(connection);
  });
  const budgets = () => store.for(ctx.orgId).collection<CloudCostBudget>('cloud_cost');
  const requests = () => store.for(ctx.orgId).collection<CloudCostQueryReservation>('cloud_cost');
  it('limits concurrent requests from independent replicas to the persisted allowance', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 1, expiry());
    const second = new CloudCostBudgetRepo(store);
    const outcomes = await Promise.allSettled([repo.reserve(ctx, connection, budget._id, id(), query), second.reserve(ctx, connection, budget._id, id(), query)]);
    expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await budgets().findOne({ _id: budget._id }))!.consumed).toBe(1);
    expect(await requests().countDocuments({ _id: { $regex: '^request:' } })).toBe(1);
  });
  it('returns the same reservation after restart without consuming another paid slot', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 1, expiry()), requestId = id();
    const first = await repo.reserve(ctx, connection, budget._id, requestId, query);
    const replay = await new CloudCostBudgetRepo(store).reserve(ctx, connection, budget._id, requestId, query);
    expect(first.fresh).toBe(true); expect(replay.fresh).toBe(false); expect(replay.reservation._id).toBe(first.reservation._id);
    expect((await budgets().findOne({ _id: budget._id }))!.consumed).toBe(1);
    await expect(repo.reserve(ctx, connection, budget._id, requestId, 'd'.repeat(64))).rejects.toThrow('another query');
  });
  it('deduplicates concurrent approval retries and preserves the first expiration', async () => {
    const approvalId = id();
    const rows = await Promise.all([repo.authorize(ctx, connection, nonce, 2, expiry(), approvalId), new CloudCostBudgetRepo(store).authorize(ctx, connection, nonce, 2, new Date(Date.now() + 120_000), approvalId)]);
    expect(rows[0]._id).toBe(rows[1]._id); expect(rows[0].expiresAt).toEqual(rows[1].expiresAt);
    expect(await budgets().countDocuments({ _id: { $regex: '^budget:' } })).toBe(1);
    await expect(repo.authorize(ctx, connection, nonce, 3, expiry(), approvalId)).rejects.toThrow('different terms');
    await repo.revoke(ctx, connection._id, rows[0]._id);
    expect((await repo.authorize(ctx, connection, nonce, 2, expiry(), approvalId)).status).toBe('revoked');
  });
  it('allows a reservation to cross the dispatch boundary only once', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 1, expiry());
    const { reservation } = await repo.reserve(ctx, connection, budget._id, id(), query);
    await repo.fence(ctx, connection, reservation);
    await expect(repo.fence(ctx, connection, reservation)).rejects.toThrow('already dispatched');
    expect((await budgets().findOne({ _id: budget._id }))!.dispatchFence).toBe(1);
    expect((await store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections').findOne({ _id: connection._id }))!.costQueryFence).toBe(1);
    expect((await requests().findOne({ _id: reservation._id }))!.state).toBe('dispatching');
  });
  it('revocation blocks a reserved query and never refunds its conservative allowance', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 1, expiry());
    const { reservation } = await repo.reserve(ctx, connection, budget._id, id(), query);
    await repo.revoke(ctx, connection._id, budget._id);
    await expect(repo.fence(ctx, connection, reservation)).rejects.toThrow('expired or was revoked');
    expect((await budgets().findOne({ _id: budget._id }))!.consumed).toBe(1);
    expect((await requests().findOne({ _id: reservation._id }))!.fencedAt).toBeNull();
  });
  it('expiry and connection-generation changes each block dispatch', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 2, expiry());
    const { reservation } = await repo.reserve(ctx, connection, budget._id, id(), query);
    await budgets().updateOne({ _id: budget._id }, { $set: { expiresAt: new Date(0) } });
    await expect(repo.fence(ctx, connection, reservation)).rejects.toThrow('expired or was revoked');
    await store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections').updateOne({ _id: connection._id }, { $inc: { generation: 1 } });
    await expect(repo.fence(ctx, connection, reservation)).rejects.toThrow('connection changed');
  });
  it('another tenant cannot consume or revoke the allowance', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 1, expiry());
    await expect(repo.reserve(foreign, connection, budget._id, id(), query)).rejects.toThrow('connection changed');
    await repo.revoke(foreign, connection._id, budget._id);
    expect((await budgets().findOne({ _id: budget._id }))!.status).toBe('active');
  });
  it('atomically rolls back both allowance consumption and request insertion', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 1, expiry());
    const failing = Object.create(store) as OrgStore;
    failing.withTransaction = async fn => store.withTransaction(async session => { await fn(session); throw new Error('abort before commit'); });
    await expect(new CloudCostBudgetRepo(failing).reserve(ctx, connection, budget._id, id(), query)).rejects.toThrow('abort before commit');
    expect((await budgets().findOne({ _id: budget._id }))!.consumed).toBe(0);
    expect(await requests().countDocuments({ _id: { $regex: '^request:' } })).toBe(0);
  });
  it('keeps the newest result when older queries finish last, without another paid reservation', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 2, expiry());
    const a = (await repo.reserve(ctx, connection, budget._id, id(), query)).reservation;
    const b = (await repo.reserve(ctx, connection, budget._id, id(), query)).reservation;
    expect(b.sequence).toBeGreaterThan(a.sequence);
    const snapshot: AwsCostSnapshot = { status: 'available', code: 'tagged-slice-coverage-unverified', scope: 'tagged-usage-slice',
      accountId: connection.scopeId, window: { start: '2026-11-01', endExclusive: '2026-11-05' }, amount: '2.00', currency: 'USD',
      collectedAt: '2026-11-06T00:00:00.000Z', estimated: true, providerDataThrough: null, coverage: 'unverified', completeAccountBill: false };
    await expect(repo.finish(ctx, a, { state: 'finished', snapshot })).rejects.toThrow('not dispatched');
    await repo.fence(ctx, connection, a); await repo.fence(ctx, connection, b);
    await repo.finish(ctx, b, { state: 'finished', snapshot });
    await repo.finish(ctx, a, { state: 'finished', snapshot: { ...snapshot, amount: '1.00' } });
    const cached = await new CloudCostBudgetRepo(store).cached(ctx, connection);
    expect(cached.latest?.requestId).toBe(b.requestId); expect(cached.result?.snapshot?.amount).toBe('2.00');
    await expect(repo.finish(ctx, a, { state: 'finished', snapshot })).rejects.toThrow('already settled');
    expect((await budgets().findOne({ _id: budget._id }))!.consumed).toBe(2);
    expect((await repo.cached(foreign, connection)).result).toBeNull();
    expect((await repo.cached(ctx, { ...connection, generation: 2 })).result).toBeNull();
  });
  it('preserves unknown dispatch outcomes and preflight failures without enabling another send', async () => {
    const budget = await repo.authorize(ctx, connection, nonce, 2, expiry());
    const a = (await repo.reserve(ctx, connection, budget._id, id(), query)).reservation;
    await repo.finish(ctx, a, { state: 'failed', code: 'cost-preflight-failed' });
    await expect(repo.fence(ctx, connection, a)).rejects.toThrow('already dispatched');
    const b = (await repo.reserve(ctx, connection, budget._id, id(), query)).reservation;
    await repo.fence(ctx, connection, b);
    await repo.finish(ctx, b, { state: 'outcome-unknown', code: 'cost-query-outcome-unknown' });
    const cached = await repo.cached(ctx, connection);
    expect(cached.latest?.state).toBe('outcome-unknown'); expect(cached.result).toBeNull();
    expect((await budgets().findOne({ _id: budget._id }))!.consumed).toBe(2);
    await expect(repo.reserve(ctx, connection, budget._id, id(), query)).rejects.toThrow('exhausted');
  });
  it('refuses unbounded, stale or missing-scope authorization before reserving anything', async () => {
    for (const limit of [0, -1, 101, 1.5]) await expect(repo.authorize(ctx, connection, nonce, limit, expiry())).rejects.toThrow('Invalid bounded');
    await expect(repo.authorize(ctx, connection, '', 1, expiry())).rejects.toThrow('Invalid bounded');
    await expect(repo.authorize(ctx, connection, nonce, 1, new Date(0))).rejects.toThrow('Invalid bounded');
    expect(await budgets().countDocuments({})).toBe(0);
  });
});
