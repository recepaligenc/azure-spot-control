process.env.COST_SNAPSHOT_DISABLED = '1';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore, type CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { StopPolicyStore } from '../src/mt-events/stop-runtime/policy-store';
import { StopRuntimeWorker } from '../src/mt-events/stop-runtime/runtime-worker';
import { ProjectionInputStore } from '../src/mt-events/stop-runtime/projection-input';
import { StopPublicationStore, type StopPublication } from '../src/mt-events/stop-runtime/publication-store';
import { causeDigest, defaultPolicy } from '../src/mt-events/stop-runtime/normalization';
import { assertMongoIfRequired } from './mongo-guard';

const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/policy';
describe('Stop policy changes — real Mongo timeline, bounded fanout and publication fencing', () => {
  let mongo: MongoService, store: OrgStore, causes: DurableCauseStore, policies: StopPolicyStore, serial = 0;
  const context = (): OrgContext => { const orgId = 'policy' + (++serial); return { orgId, userId: orgId, role: 'org-admin', subtreeIds: [orgId] }; };
  const rules = (version: string) => ({ ...defaultPolicy(), policyVersion: version,
    allowList: [...defaultPolicy().allowList, { reason: 'test-preemption', confirmed: true }] });
  async function drain(ctx: OrgContext) {
    for (let i = 0; i < 300; i++) {
      const result = await new StopRuntimeWorker(store, mongo).drain(ctx, 'policy-test', { maxSteps: 8, maxDurationMs: 10000 });
      if (result.outcome === 'idle') return;
      expect(result.outcome).toBe('budget-exhausted');
    }
    throw Error('Policy runtime did not finish');
  }
  const group = (ctx: OrgContext, id: string) => store.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: id });
  async function seed(ctx: OrgContext, bound = true) {
    if (bound) await causes.observe(ctx, { accountId: 'account', resourceId, observationId: 'initial', vmId: 'vm-policy',
      at: new Date('2026-11-01T00:00:00Z'), ownership: 'owned', priority: 'spot' });
    const stop = await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'stop',
      facts: { kind: 'worker', occurredAt: '2026-11-01T00:00:01Z', worker: { transition: 'running->down' } } });
    if (bound) await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'health',
      facts: { kind: 'health', occurredAt: '2026-11-01T00:00:01Z', health: { reason: 'test-preemption', reasonType: null, summary: null } } });
    await drain(ctx); return stop.event.groupId;
  }
  beforeAll(async () => {
    mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); causes = new DurableCauseStore(store, mongo); policies = new StopPolicyStore(store, mongo);
  }, 60000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });

  it('appends a policy event and recomputes without changing evidence or the prior publication', async () => {
    const ctx = context(), id = await seed(ctx), before = await group(ctx, id);
    const evidence = await store.for(ctx.orgId).collection('stop_evidence').find({}).sort({ _id: 1 }).toArray();
    const change = await policies.apply(ctx, 'account', resourceId, 'change1', rules('policy-v2'));
    expect(change.appliedAt).toBeInstanceOf(Date);
    await drain(ctx);
    const after = await group(ctx, id); expect(after?.generation).toBe(before!.generation + 1);
    const publication = await store.for(ctx.orgId).collection<StopPublication>('stop_publications').findOne({ _id: after!.publicationId });
    expect(publication?.policyDigest).toBe(change.digest); expect(publication?.previousId).toBe(before!.publicationId);
    const fact = await store.for(ctx.orgId).collection('stop_effects').findOne({ sourceId: publication!._id, kind: 'stop-revision' });
    const revision = await store.for(ctx.orgId).collection('stop_revisions').findOne({ epoch: fact!.snapshotRef.epoch,
      key: fact!.snapshotRef.key, seq: fact!.snapshotRef.revision });
    expect(revision?.snapshot.class).toBe('evicted'); expect(fact?.durableRevision).toBe(2);
    expect(await store.for(ctx.orgId).collection('stop_evidence').find({}).sort({ _id: 1 }).toArray()).toEqual(evidence);
    expect(await store.for(ctx.orgId).collection('stop_timeline').countDocuments({ kind: 'policy', groupId: id })).toBe(1);
    expect(await store.for(ctx.orgId).collection('stop_publications').countDocuments({ groupId: id })).toBe(2);
  });
  it('resumes one group at a time and blocks old generation publication during and after fanout', async () => {
    const ctx = context(), id = await seed(ctx, false);
    await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'second',
      facts: { kind: 'worker', occurredAt: '2026-11-01T00:00:02Z', worker: { transition: 'running->down' } } });
    const input = new ProjectionInputStore(store, mongo);
    // Make the original group pending, but retain its old publication until the new one commits.
    await store.for(ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: id }, { $inc: { generation: 1 }, $set: { pending: true } });
    const lease = (await input.claim(ctx, id, 'old-worker'))!;
    await input.begin(ctx, lease);
    await policies.apply(ctx, 'account', resourceId, 'bounded', rules('bounded-v2'));
    await expect(input.begin(ctx, lease)).rejects.toThrow();
    await expect(new StopPublicationStore(store, input).candidate(ctx, lease)).rejects.toThrow();
    expect(await policies.step(ctx, 'account', resourceId)).toBe('progress');
    expect(await store.for(ctx.orgId).collection('stop_timeline').countDocuments({ kind: 'policy' })).toBe(1);
    await input.release(ctx, lease); await drain(ctx);
    await expect(input.begin(ctx, lease)).rejects.toThrow('superseded');
    expect(await store.for(ctx.orgId).collection('stop_timeline').countDocuments({ kind: 'policy' })).toBe(2);
  });
  it('retries commands exactly, rejects changed request/version facts and preserves the resource pointer', async () => {
    const ctx = context(); await seed(ctx);
    const first = await policies.apply(ctx, 'account', resourceId, 'retry', rules('immutable-v2'));
    expect((await policies.apply(ctx, 'account', resourceId, 'retry', rules('immutable-v2')))._id).toBe(first._id);
    await expect(policies.apply(ctx, 'account', resourceId, 'retry', rules('changed'))).rejects.toThrow('different rules');
    await drain(ctx);
    await expect(policies.apply(ctx, 'account', resourceId, 'next', { ...rules('immutable-v2'), latenessMs: 123 })).rejects.toThrow('version reused');
    const head = await store.for(ctx.orgId).collection('stop_resource_heads').findOne({ _id: causeDigest(['account', resourceId]) } as never);
    expect(head?.policyId).toBe(first._id); expect(head?.policyPending).toBe(false);
  });
  it('rolls back a crash after the policy insert together with resource pending state and version registration', async () => {
    const ctx = context(); await seed(ctx);
    const original = store.for.bind(store);
    const fault = jest.spyOn(store, 'for').mockImplementation(orgId => {
      const tenant = original(orgId), collection = tenant.collection.bind(tenant);
      return Object.assign(Object.create(tenant), { collection: (name: Parameters<typeof collection>[0]) => {
        const c = collection(name); if (name !== 'stop_policy_changes') return c;
        return Object.assign(Object.create(c), { insertOne: async (...args: Parameters<typeof c.insertOne>) => {
          await c.insertOne(...args); throw Error('policy crash');
        } });
      } });
    });
    try { await expect(policies.apply(ctx, 'account', resourceId, 'crash', rules('crash-v2'))).rejects.toThrow('policy crash'); }
    finally { fault.mockRestore(); }
    expect(await store.for(ctx.orgId).collection('stop_policy_changes').countDocuments({})).toBe(0);
    expect(await store.for(ctx.orgId).collection('stop_policy_versions').countDocuments({})).toBe(0);
    const head = await store.for(ctx.orgId).collection('stop_resource_heads').findOne({ _id: causeDigest(['account', resourceId]) } as never);
    expect(head?.policyPending).toBeUndefined();
    await policies.apply(ctx, 'account', resourceId, 'crash', rules('crash-v2')); await drain(ctx);
  });
  it('isolates tenants and rejects invalid or oversized policy commands without writes', async () => {
    const ctx = context(), other = context(); await seed(ctx);
    await expect(policies.apply(other, 'account', resourceId, 'foreign', rules('foreign-v2'))).rejects.toThrow('trusted resource');
    await expect(policies.apply(ctx, 'account', resourceId, 'bad', { ...rules('bad'), mergeGapMs: -1 })).rejects.toThrow();
    await expect(policies.apply(ctx, 'account', resourceId, 'large', rules('x'.repeat(257)))).rejects.toThrow('storage bound');
    expect(await store.for(ctx.orgId).collection('stop_policy_changes').countDocuments({})).toBe(0);
  });
});
