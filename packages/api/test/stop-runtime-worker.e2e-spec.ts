process.env.COST_SNAPSHOT_DISABLED = '1';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore, type CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { ProjectionInputStore } from '../src/mt-events/stop-runtime/projection-input';
import { StopRuntimeWorker } from '../src/mt-events/stop-runtime/runtime-worker';
import type { StopPublication } from '../src/mt-events/stop-runtime/publication-store';
import { assertMongoIfRequired } from './mongo-guard';
const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/runtime';
const budget = { maxSteps: 8, maxDurationMs: 10000 };

describe('Bounded stop runtime composition — real Mongo, no cloud or product-effect writers', () => {
  let mongo: MongoService, store: OrgStore, causes: DurableCauseStore, serial = 0;
  const context = (): OrgContext => { const orgId = 'runtime' + (++serial); return { orgId, userId: 'fixture', role: 'org-admin', subtreeIds: [orgId] }; };
  const capture = (ctx: OrgContext, id: string) => causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: id,
    facts: { kind: 'worker', occurredAt: '2026-11-01T10:00:21Z', worker: { transition: 'running->down' } } });
  const observe = (ctx: OrgContext, id: string, vmId: string, second: number) => causes.observe(ctx, {
    accountId: 'account', resourceId, observationId: id, vmId, at: new Date(Date.UTC(2026, 10, 1, 10, 0, second)),
    ownership: 'owned', priority: 'spot',
  });
  const group = (ctx: OrgContext, id: string) => store.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: id });
  async function complete(ctx: OrgContext) {
    for (let i = 0; i < 200; i++) {
      // Drop every in-memory worker after a pass: only persisted phases and cursors can make progress.
      const result = await new StopRuntimeWorker(store, mongo).drain(ctx, 'restart-' + i, budget);
      if (result.outcome === 'idle') return;
      expect(result.outcome).toBe('budget-exhausted');
    }
    throw Error('Bounded runtime fixture did not finish');
  }
  beforeAll(async () => {
    mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); causes = new DurableCauseStore(store, mongo);
  }, 60000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });

  it('step-budget exhaustion is explicit and a new worker resumes each group fairly from durable input', async () => {
    const ctx = context(), ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await capture(ctx, 'stop-' + i)).event.groupId);
    const pass = await new StopRuntimeWorker(store, mongo).drain(ctx, 'first', { maxSteps: 3, maxDurationMs: 10000 });
    expect(pass).toMatchObject({ outcome: 'budget-exhausted', steps: 3, lastWork: 'projection' });
    expect(await store.for(ctx.orgId).collection('stop_jobs').countDocuments({})).toBe(3);
    expect(await store.for(ctx.orgId).collection('stop_publications').countDocuments({})).toBe(0);
    await complete(ctx);
    for (const id of ids) expect(await group(ctx, id)).toMatchObject({ pending: false, projectedGeneration: 1 });
    expect(await store.for(ctx.orgId).collection('stop_publications').countDocuments({})).toBe(3);
    expect(await store.for(ctx.orgId).collection('audit').countDocuments({})).toBe(0);
    expect(await store.for(ctx.orgId).collection('vms').countDocuments({})).toBe(0);
  });

  it('the same bounded runner completes history rebind, both transfer candidates, atomic visibility and cleanup', async () => {
    const ctx = context(); await observe(ctx, 'old', 'vm-old', 0); const saved = (await capture(ctx, 'transfer')).event;
    await observe(ctx, 'new', 'vm-new', 20);
    await complete(ctx);
    expect(await store.for(ctx.orgId).collection('stop_resource_heads').findOne({})).toMatchObject({ rebindPending: false });
    expect(await store.for(ctx.orgId).collection('stop_transfers').findOne({})).toMatchObject({ state: 'installed' });
    expect(await store.for(ctx.orgId).collection('stop_transfer_batches').findOne({})).toMatchObject({ phase: 'cleaned', count: 2 });
    expect(await group(ctx, saved.groupId)).toMatchObject({ pending: false, transferPending: false });
    const assignment = await store.for(ctx.orgId).collection('stop_assignments').findOne({ _id: saved._id } as never);
    expect(await group(ctx, assignment!.groupId)).toMatchObject({ pending: false, transferPending: false, identity: { status: 'bound', vmId: 'vm-new' } });
    expect(await store.for(ctx.orgId).collection('stop_evidence').findOne({ _id: saved._id } as never)).toEqual(saved);
  });

  it('a held group lease returns contention without stealing work or calling a partial result complete', async () => {
    const ctx = context(), saved = (await capture(ctx, 'held')).event, input = new ProjectionInputStore(store, mongo);
    const lease = (await input.claim(ctx, saved.groupId, 'other-owner'))!;
    const pass = await new StopRuntimeWorker(store, mongo).drain(ctx, 'worker', { maxSteps: 1, maxDurationMs: 10000 });
    expect(pass).toMatchObject({ outcome: 'contended', steps: 1, lastWork: 'projection' });
    expect(await group(ctx, saved.groupId)).toMatchObject({ owner: 'other-owner', pending: true });
    await input.release(ctx, lease); await complete(ctx);
  });

  it('missing legacy scope is visibly blocked, and a trusted capture can adopt that exact opaque head', async () => {
    const ctx = context(); await observe(ctx, 'initial', 'vm-one', 0);
    await store.for(ctx.orgId).collection('stop_resource_heads').updateOne({}, { $unset: { accountId: '', resourceId: '' } });
    const worker = new StopRuntimeWorker(store, mongo);
    expect((await worker.drain(ctx, 'worker', budget)).outcome).toBe('blocked');
    expect(await store.for(ctx.orgId).collection('stop_rebind_jobs').countDocuments({})).toBe(0);
    await capture(ctx, 'trusted-adoption'); await complete(ctx);
    expect(await store.for(ctx.orgId).collection('stop_resource_heads').findOne({})).toMatchObject({ accountId: 'account', resourceId, rebindPending: false });
  });

  it('due work is found using server time ahead of ordinary projection backlog', async () => {
    const ctx = context(), saved = (await capture(ctx, 'timer')).event; await complete(ctx);
    const before = (await group(ctx, saved.groupId))!, publicationId = before.publicationId as string;
    // Seed a committed deadline contract; timer-store tests separately prove atomic firing integrity.
    await store.for(ctx.orgId).collection<StopPublication>('stop_publications').updateOne({ _id: publicationId }, { $set: { nextDueAt: new Date(0) } });
    await store.for(ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: saved.groupId }, { $set: { dueAt: new Date(0) } });
    await capture(ctx, 'ordinary-backlog');
    const pass = await new StopRuntimeWorker(store, mongo).drain(ctx, 'worker', { maxSteps: 1, maxDurationMs: 10000 });
    expect(pass).toMatchObject({ outcome: 'budget-exhausted', steps: 1, lastWork: 'timer' });
    expect(await group(ctx, saved.groupId)).toMatchObject({ generation: 2, pending: true });
    expect(await store.for(ctx.orgId).collection('stop_timeline').countDocuments({})).toBe(1);
    await complete(ctx);
  });

  it('another tenant work remains pending and invalid budgets never create runtime state', async () => {
    const a = context(), b = context(), saved = (await capture(a, 'private')).event;
    await store.ensureProvisioned(b.orgId);
    expect((await new StopRuntimeWorker(store, mongo).drain(b, 'worker', budget)).outcome).toBe('idle');
    expect(await group(a, saved.groupId)).toMatchObject({ pending: true });
    await expect(new StopRuntimeWorker(store, mongo).drain(a, 'worker', { maxSteps: 0, maxDurationMs: 1000 })).rejects.toThrow('Invalid');
    expect(await store.for(a.orgId).collection('stop_runtime_cursors').countDocuments({})).toBe(0);
  });
});
