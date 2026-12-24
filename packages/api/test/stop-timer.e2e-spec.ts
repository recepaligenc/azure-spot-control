process.env.COST_SNAPSHOT_DISABLED = '1';
process.env.DOMAIN_CONSUMER_ENABLED = 'false';
process.env.DOMAIN_RELAY_ENABLED = 'false';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore, type CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { StopTimerStore } from '../src/mt-events/stop-runtime/timer-store';
import { StopRebindStore } from '../src/mt-events/stop-runtime/rebind-store';
import { causeDigest, defaultPolicy } from '../src/mt-events/stop-runtime/normalization';
import type { StopPublication } from '../src/mt-events/stop-runtime/publication-store';
import { assertMongoIfRequired } from './mongo-guard';
const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/timer';

describe('Stop due timer — real Mongo atomic firing against seeded committed deadline contracts', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, causes: DurableCauseStore, timers: StopTimerStore;
  let serial = 0;
  const context = (): OrgContext => { const orgId = 'timer' + (++serial); return { orgId, userId: 'fixture', role: 'org-admin', subtreeIds: [orgId] }; };
  const headId = causeDigest(['account', resourceId]);
  const head = (ctx: OrgContext) => store.for(ctx.orgId).collection('stop_resource_heads').findOne({ _id: headId } as never);
  const group = (ctx: OrgContext, id: string) => store.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: id });
  async function fixture(dueAt = new Date(0)) {
    const ctx = context();
    await causes.observe(ctx, { observationId: 'initial', accountId: 'account', resourceId, vmId: 'vm-timer',
      at: new Date('2026-01-01T00:00:00Z'), ownership: 'owned', priority: 'spot' });
    await new StopRebindStore(store, mongo, causes).step(ctx, 'account', resourceId);
    const saved = (await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'stop',
      facts: { kind: 'worker', occurredAt: '2026-11-01T10:00:00Z', worker: { transition: 'running->down' } } })).event;
    const id = saved.groupId, publicationId = causeDigest([id, 1]);
    const publication: StopPublication = { _id: publicationId, orgId: ctx.orgId, groupId: id, generation: 1,
      accountId: 'account', resourceId, identity: (await group(ctx, id))!.identity,
      policy: defaultPolicy(), policyDigest: causeDigest(defaultPolicy()), asOf: new Date(0), installedAt: new Date(0),
      previousId: null, sequenceStart: 1, sequenceEnd: 1, commandCount: 1, commandDigest: causeDigest([]),
      replayId: publicationId, structureId: null, nextDueAt: dueAt };
    await store.for(ctx.orgId).collection<StopPublication>('stop_publications').insertOne(publication);
    await store.for(ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: id },
      { $set: { publicationId, projectedGeneration: 1, pending: false, dueAt } });
    return { ctx, id, publicationId, dueAt };
  }
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = app.get(OrgStore); causes = new DurableCauseStore(store, mongo); timers = new StopTimerStore(store, mongo);
  }, 60000);
  afterAll(async () => { await app?.close(); });

  it('fires exactly once under concurrent workers and leaves restart-discoverable pending projection work', async () => {
    const f = await fixture();
    const results = await Promise.all([timers.fireDue(f.ctx, f.id, f.publicationId), timers.fireDue(f.ctx, f.id, f.publicationId)]);
    expect(results.map(r => r.outcome).sort()).toEqual(['duplicate', 'fired']);
    expect(await group(f.ctx, f.id)).toMatchObject({ generation: 2, projectedGeneration: 1, pending: true, dueAt: null });
    expect(await store.for(f.ctx.orgId).collection('stop_timeline').countDocuments({})).toBe(1);
    const restart = await new StopTimerStore(store, mongo).fireDue(f.ctx, f.id, f.publicationId);
    expect(restart).toMatchObject({ outcome: 'duplicate', firing: { kind: 'timer', generation: 2, dueAt: f.dueAt } });
    expect((await head(f.ctx))?.timelineFence).toBe(1);
  });

  it('uses server-time deadlines and does not consume generation or a resource fence for future work', async () => {
    const f = await fixture(new Date('9999-01-01T00:00:00Z'));
    expect(await timers.fireDue(f.ctx, f.id, f.publicationId)).toEqual({ outcome: 'waiting' });
    expect((await group(f.ctx, f.id))?.generation).toBe(1);
    expect((await head(f.ctx))?.timelineFence).toBeUndefined();
    expect(await store.for(f.ctx.orgId).collection('stop_timeline').countDocuments({})).toBe(0);
  });

  it('new arrivals supersede an old timer without acknowledging their pending generation', async () => {
    const f = await fixture();
    await causes.capture(f.ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'new',
      facts: { kind: 'worker', occurredAt: '2026-11-01T10:01:00Z', worker: { transition: 'running->down' } } });
    expect(await timers.fireDue(f.ctx, f.id, f.publicationId)).toEqual({ outcome: 'idle' });
    expect(await group(f.ctx, f.id)).toMatchObject({ generation: 2, pending: true });
  });

  it('history rebind and group transfer barriers refuse timer mutation', async () => {
    const f = await fixture();
    await store.for(f.ctx.orgId).collection('stop_resource_heads').updateOne({ _id: headId } as never, { $set: { rebindPending: true } });
    expect(await timers.fireDue(f.ctx, f.id, f.publicationId)).toEqual({ outcome: 'blocked' });
    await store.for(f.ctx.orgId).collection('stop_resource_heads').updateOne({ _id: headId } as never, { $set: { rebindPending: false } });
    await store.for(f.ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: f.id }, { $set: { transferPending: true } });
    expect(await timers.fireDue(f.ctx, f.id, f.publicationId)).toEqual({ outcome: 'blocked' });
    expect((await group(f.ctx, f.id))?.generation).toBe(1);
  });

  it('a crash after receipt insertion aborts the generation, resource fence and receipt together', async () => {
    const f = await fixture(), before = await head(f.ctx), original = store.for.bind(store);
    const fault = jest.spyOn(store, 'for').mockImplementation(orgId => {
      const tenant = original(orgId), collection = tenant.collection.bind(tenant);
      return Object.assign(Object.create(tenant), { collection: (name: Parameters<typeof collection>[0]) => {
        const c = collection(name); if (name !== 'stop_timeline') return c;
        return Object.assign(Object.create(c), { insertOne: async (...args: Parameters<typeof c.insertOne>) => {
          await c.insertOne(...args); throw Error('after timer receipt');
        } });
      } });
    });
    try { await expect(timers.fireDue(f.ctx, f.id, f.publicationId)).rejects.toThrow('after timer receipt'); } finally { fault.mockRestore(); }
    expect(await head(f.ctx)).toEqual(before); expect((await group(f.ctx, f.id))?.generation).toBe(1);
    expect(await store.for(f.ctx.orgId).collection('stop_timeline').countDocuments({})).toBe(0);
    expect((await timers.fireDue(f.ctx, f.id, f.publicationId)).outcome).toBe('fired');
  });

  it('a wrong publication, a foreign tenant or missing proof cannot fire another group', async () => {
    const f = await fixture(), foreign = context();
    expect(await timers.fireDue(f.ctx, f.id, causeDigest('wrong'))).toEqual({ outcome: 'idle' });
    expect(await timers.fireDue(foreign, f.id, f.publicationId)).toEqual({ outcome: 'idle' });
    await store.for(f.ctx.orgId).collection<StopPublication>('stop_publications').deleteOne({ _id: f.publicationId });
    await expect(timers.fireDue(f.ctx, f.id, f.publicationId)).rejects.toThrow('Missing timer publication');
    expect((await group(f.ctx, f.id))?.generation).toBe(1);
  });

  it('corrupt deadlines and exhausted generations fail visibly rather than clearing pending truth', async () => {
    const f = await fixture();
    await store.for(f.ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: f.id },
      { $set: { dueAt: new Date(1000) } });
    await expect(timers.fireDue(f.ctx, f.id, f.publicationId)).rejects.toThrow('publication changed');
    await store.for(f.ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: f.id },
      { $set: { dueAt: f.dueAt, generation: Number.MAX_SAFE_INTEGER, projectedGeneration: Number.MAX_SAFE_INTEGER } });
    await store.for(f.ctx.orgId).collection<StopPublication>('stop_publications').updateOne({ _id: f.publicationId },
      { $set: { generation: Number.MAX_SAFE_INTEGER } });
    await expect(timers.fireDue(f.ctx, f.id, f.publicationId)).rejects.toThrow('generation exhausted');
  });
});
