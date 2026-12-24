process.env.COST_SNAPSHOT_DISABLED = '1';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { StopRuntimeWorker } from '../src/mt-events/stop-runtime/runtime-worker';
import { StopRetentionCheckpoints } from '../src/mt-events/stop-runtime/retention-checkpoint';
import { MongoEventRecordsRepo } from '../src/mt-events/event-store';
import { assertMongoIfRequired } from './mongo-guard';

const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/retention';
describe('Retention checkpoints — actual Mongo server-time boundary and explicit no-deletion lag', () => {
  let mongo: MongoService, store: OrgStore, causes: DurableCauseStore, checkpoints: StopRetentionCheckpoints, serial = 0;
  const context = (): OrgContext => { const orgId = 'retention' + (++serial); return { orgId, userId: orgId, role: 'org-admin', subtreeIds: [orgId] }; };
  beforeAll(async () => {
    mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); causes = new DurableCauseStore(store, mongo); checkpoints = new StopRetentionCheckpoints(store, mongo);
  }, 60000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });
  async function seed(old = false) {
    const ctx = context(), receipt = new Date(Date.now() - (old ? 91 : 1) * 86400000);
    const saved = await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'stop',
      facts: { kind: 'worker', occurredAt: receipt.toISOString(), worker: { transition: 'running->down' } } });
    // Seed the immutable arrival tuple as if this test database had received the record in the past.
    await store.for(ctx.orgId).collection('stop_evidence').updateOne({ _id: saved.event._id } as never,
      { $set: { receivedAt: receipt, 'item.ingestedAt': receipt.toISOString() } });
    await store.for(ctx.orgId).collection('stop_assignments').updateOne({ _id: saved.event._id } as never,
      { $set: { arrivalAt: receipt } });
    for (let i = 0; i < 200; i++) {
      const result = await new StopRuntimeWorker(store, mongo).drain(ctx, 'retention-test', { maxSteps: 8, maxDurationMs: 10000 });
      if (result.outcome === 'idle') return { ctx, groupId: saved.event.groupId };
      expect(result.outcome).toBe('budget-exhausted');
    }
    throw Error('Retention fixture projection did not finish');
  }
  it('uses exactly90days of server time and deduplicates repeated unchanged daily checks', async () => {
    const { ctx, groupId } = await seed(); const first = await checkpoints.inspect(ctx, groupId);
    expect(first.checkedAt.getTime() - first.horizon.getTime()).toBe(90 * 86400000);
    expect(first).toMatchObject({ status: 'no-expired-input', deletionEligible: false });
    expect((await checkpoints.inspect(ctx, groupId))._id).toBe(first._id);
    expect(await store.for(ctx.orgId).collection('stop_retention_checkpoints').countDocuments({})).toBe(1);
  });
  it('checkpoints expired context and pending effects without deleting referenced data or acknowledging work', async () => {
    const { ctx, groupId } = await seed(true);
    const before = await store.for(ctx.orgId).collection('stop_evidence').find({}).toArray();
    const first = await checkpoints.inspect(ctx, groupId);
    expect(first.status).toBe('retention-lag');
    expect(first.blockers).toEqual(expect.arrayContaining(['effects-pending', 'immutable-snapshot-references', 'horizon-cutover-required']));
    expect(first.publicationDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.deletionEligible).toBe(false);
    expect(await store.for(ctx.orgId).collection('stop_evidence').find({}).toArray()).toEqual(before);
    expect(await store.for(ctx.orgId).collection('stop_effects').countDocuments({ state: 'pending' })).toBeGreaterThan(0);
  });
  it('records a changed blocker state as a distinct checkpoint while preserving the older checkpoint', async () => {
    const { ctx, groupId } = await seed(true), first = await checkpoints.inspect(ctx, groupId);
    await store.for(ctx.orgId).collection('stop_effects').updateMany({ groupId }, { $set: { state: 'applied' } }); // local effect-port fixture only
    const second = await checkpoints.inspect(ctx, groupId);
    expect(second._id).not.toBe(first._id); expect(second.blockers).not.toContain('effects-pending');
    expect(second.blockers).toContain('horizon-cutover-required'); expect(second.deletionEligible).toBe(false);
    expect(await store.for(ctx.orgId).collection('stop_retention_checkpoints').countDocuments({})).toBe(2);
  });
  it('preserves pending projection/transfer/capture blockers and does not expose raw provider facts', async () => {
    const { ctx, groupId } = await seed(true);
    await store.for(ctx.orgId).collection('stop_groups').updateOne({ _id: groupId } as never,
      { $set: { pending: true, transferPending: true } });
    await new MongoEventRecordsRepo(mongo).insert(ctx.orgId, { _id: 'pending-capture', orgId: ctx.orgId,
      accountId: 'account', vmAzureId: resourceId.toUpperCase(), stopCapturePending: true } as never);
    const row = await checkpoints.inspect(ctx, groupId);
    expect(row.blockers).toEqual(expect.arrayContaining(['projection-pending', 'history-or-transfer-pending', 'capture-pending']));
    expect(JSON.stringify(row)).not.toMatch(/normalized|providerEventId|worker|transition/);
  });
  it('refuses another tenant group and never creates a cross-tenant checkpoint', async () => {
    const { groupId } = await seed(true), other = context();
    await expect(checkpoints.inspect(other, groupId)).rejects.toThrow('Missing retention group');
    expect(await store.for(other.orgId).collection('stop_retention_checkpoints').countDocuments({})).toBe(0);
  });
});
