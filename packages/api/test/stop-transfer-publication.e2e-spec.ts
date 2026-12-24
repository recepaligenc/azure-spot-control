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
import { StopRebindStore } from '../src/mt-events/stop-runtime/rebind-store';
import { ProjectionInputStore, type ProjectionLease } from '../src/mt-events/stop-runtime/projection-input';
import { PagedStopReplay } from '../src/mt-events/stop-runtime/paged-replay';
import { PagedStopStructure } from '../src/mt-events/stop-runtime/paged-structure';
import { PagedStopLineage, type StopKeyRecord } from '../src/mt-events/stop-runtime/paged-lineage';
import { StopPublicationStore } from '../src/mt-events/stop-runtime/publication-store';
import { StopTransferPublicationStore, type TransferPublicationLease } from '../src/mt-events/stop-runtime/transfer-publication';
import type { EvidenceAssignment } from '../src/mt-events/stop-runtime/assignment-types';
import { StopEffectWorker } from '../src/mt-events/stop-runtime/effect-worker';
import { assertMongoIfRequired } from './mongo-guard';

const path = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/transfer';
const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, n));
describe('Stop transfer publication — actual Mongo atomic resource view and bounded cleanup', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, causes: DurableCauseStore;
  let input: ProjectionInputStore, pubs: StopPublicationStore, coordinator: StopTransferPublicationStore, rebind: StopRebindStore;
  let serial = 0;
  const context = (): OrgContext => { const orgId = 'transferpub' + (++serial); return { orgId, userId: 'fixture-' + orgId, role: 'org-admin', subtreeIds: [orgId] }; };
  const runner = () => new PagedStopReplay(store, input, new PagedStopStructure(store, input), new PagedStopLineage(store, input));
  const observe = (ctx: OrgContext, id: string, vmId: string, second: number) => causes.observe(ctx, {
    observationId: id, accountId: 'account', resourceId: path, vmId, at: at(second), ownership: 'owned', priority: 'spot',
  });
  const capture = (ctx: OrgContext, id: string) => causes.capture(ctx, { accountId: 'account', resourceId: path, sourceId: 'fixture', providerEventId: id,
    facts: { kind: 'worker', occurredAt: at(21).toISOString(), worker: { transition: 'running->down' } } });
  const group = (ctx: OrgContext, id: string) => store.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: id });
  async function finishRebind(ctx: OrgContext) {
    for (let i = 0; i < 20; i++) { const result = await rebind.step(ctx, 'account', path); if (result.outcome === 'complete' || result.outcome === 'idle') return; }
    throw Error('Rebind did not finish');
  }
  async function prepare(ctx: OrgContext, lease: ProjectionLease, batch?: TransferPublicationLease) {
    const renew = async () => { if (batch) await coordinator.renew(ctx, batch); await input.renew(ctx, lease); };
    let job = await input.begin(ctx, lease);
    for (let i = 0; job.phase !== 'input-ready' && i < 50; i++) { await renew(); job = await input.next(ctx, lease); }
    expect(job.phase).toBe('input-ready');
    let done = false;
    for (let i = 0; i < 500; i++) { await renew(); if ((await runner().advance(ctx, lease)).phase === 'replay-ready') { done = true; break; } }
    expect(done).toBe(true);
    for (let i = 0; i < 50; i++) { await renew(); if ((await pubs.stage(ctx, lease)).phase === 'ready') return; }
    throw Error('Manifest did not finish');
  }
  async function candidates(ctx: OrgContext, lease: TransferPublicationLease) {
    for (let i = 0; i < 50; i++) {
      const id = await coordinator.nextGroup(ctx, lease); if (!id) { await coordinator.seal(ctx, lease); return; }
      const groupLease = (await input.claimTransfer(ctx, id, 'candidate'))!;
      await prepare(ctx, groupLease, lease); await coordinator.add(ctx, lease, groupLease); await input.release(ctx, groupLease);
    }
    throw Error('Candidates did not finish');
  }
  async function cleanup(ctx: OrgContext, lease: TransferPublicationLease) {
    for (let i = 0; i < 100; i++) if (await coordinator.cleanup(ctx, lease) === 'complete') return;
    throw Error('Cleanup did not finish');
  }
  async function fixture(publish = true) {
    const ctx = context(); await observe(ctx, 'initial', 'vm-old', 0);
    const saved = (await capture(ctx, 'stop')).event;
    if (publish) { const lease = (await input.claim(ctx, saved.groupId, 'initial'))!; await prepare(ctx, lease); await pubs.install(ctx, lease); }
    await observe(ctx, 'replacement', 'vm-new', 20); await finishRebind(ctx);
    const assignment = (await store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments').findOne({ _id: saved._id }))!;
    return { ctx, saved, oldGroup: saved.groupId, newGroup: assignment.groupId };
  }
  const view = (ctx: OrgContext, ids: string[]) => mongo.withTransaction(async session => {
    const result = [];
    for (const id of ids) result.push(await coordinator.current(ctx, id, session));
    return result;
  }, { readConcern: { level: 'snapshot' } });
  const countLive = (ctx: OrgContext, ids: string[]) => mongo.withTransaction(async session => {
    let count = 0;
    for (const id of ids) {
      const publication = await coordinator.current(ctx, id, session);
      if (publication) count += await store.for(ctx.orgId).collection<StopKeyRecord>('stop_key_records')
        .countDocuments({ epoch: publication.replayId, live: true }, { session });
    }
    return count;
  }, { readConcern: { level: 'snapshot' } });
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = app.get(OrgStore); causes = new DurableCauseStore(store, mongo); input = new ProjectionInputStore(store, mongo);
    pubs = new StopPublicationStore(store, input); rebind = new StopRebindStore(store, mongo, causes);
    coordinator = new StopTransferPublicationStore(store, mongo, pubs);
  }, 60000);
  afterAll(async () => { await app?.close(); });

  it('all-old or all-new visibility retracts the old stop and installs its destination without double counting', async () => {
    const f = await fixture(), ids = [f.oldGroup, f.newGroup];
    const before = await view(f.ctx, ids); expect(before[0]).not.toBeNull(); expect(before[1]).toBeNull();
    expect(await countLive(f.ctx, ids)).toBe(1);
    const batch = (await coordinator.begin(f.ctx, 'account', path, 'coordinator'))!;
    await expect(coordinator.seal(f.ctx, batch.lease)).rejects.toThrow('incomplete');
    await candidates(f.ctx, batch.lease);
    expect(await view(f.ctx, ids)).toEqual(before); expect(await countLive(f.ctx, ids)).toBe(1);
    const installed = await coordinator.install(f.ctx, batch.lease);
    const after = await view(f.ctx, ids); expect(after.every(p => p !== null)).toBe(true);
    expect(after.map(p => p!.installedAt)).toEqual([installed.installedAt, installed.installedAt]);
    expect(await countLive(f.ctx, ids)).toBe(1);
    expect((await group(f.ctx, f.oldGroup))?.transferPending).toBe(true);
    await cleanup(f.ctx, batch.lease);
    expect(await view(f.ctx, ids)).toEqual(after); expect(await countLive(f.ctx, ids)).toBe(1);
    expect((await group(f.ctx, f.oldGroup))?.transferPending).toBe(false);
    expect((await group(f.ctx, f.newGroup))?.pending).toBe(false);
    expect(await store.for(f.ctx.orgId).collection('stop_transfers').findOne({})).toMatchObject({ state: 'installed', publicationBatch: installed._id });
    expect((await coordinator.install(f.ctx, batch.lease))._id).toBe(installed._id);
  });

  it('resource arrival after staging invalidates installation and leaves the old view and transfer obligations intact', async () => {
    const f = await fixture(), ids = [f.oldGroup, f.newGroup], before = await view(f.ctx, ids);
    const batch = (await coordinator.begin(f.ctx, 'account', path, 'coordinator'))!;
    await candidates(f.ctx, batch.lease); await capture(f.ctx, 'later');
    await expect(coordinator.install(f.ctx, batch.lease)).rejects.toThrow('superseded');
    expect(await view(f.ctx, ids)).toEqual(before);
    expect(await store.for(f.ctx.orgId).collection('stop_transfers').findOne({})).toMatchObject({ state: 'pending' });
    await coordinator.release(f.ctx, batch.lease);
    const next = (await coordinator.begin(f.ctx, 'account', path, 'restart'))!;
    expect(next.batch._id).not.toBe(batch.batch._id);
    await candidates(f.ctx, next.lease); await coordinator.install(f.ctx, next.lease); await cleanup(f.ctx, next.lease);
    expect(await countLive(f.ctx, ids)).toBe(1);
  });

  it('coordinator restart resumes staged groups with a new fence and stale owners cannot install', async () => {
    const f = await fixture(false), batch = (await coordinator.begin(f.ctx, 'account', path, 'first'))!;
    const id = (await coordinator.nextGroup(f.ctx, batch.lease))!, lease = (await input.claimTransfer(f.ctx, id, 'first'))!;
    await prepare(f.ctx, lease, batch.lease); const candidate = await coordinator.add(f.ctx, batch.lease, lease);
    await input.release(f.ctx, lease);
    expect((await coordinator.add(f.ctx, batch.lease, lease))._id).toBe(candidate._id);
    await coordinator.release(f.ctx, batch.lease);
    const next = (await coordinator.begin(f.ctx, 'account', path, 'second'))!;
    expect(next.batch._id).toBe(batch.batch._id); expect(next.lease.fence).toBeGreaterThan(batch.lease.fence);
    await expect(coordinator.seal(f.ctx, batch.lease)).rejects.toThrow('expired');
    await candidates(f.ctx, next.lease); await coordinator.install(f.ctx, next.lease); await cleanup(f.ctx, next.lease);
    expect(await countLive(f.ctx, [f.oldGroup, f.newGroup])).toBe(1);
  });

  it('a crash after the visibility pointer write rolls back the entire commit; retry installs once', async () => {
    const f = await fixture(), ids = [f.oldGroup, f.newGroup], before = await view(f.ctx, ids);
    const batch = (await coordinator.begin(f.ctx, 'account', path, 'coordinator'))!; await candidates(f.ctx, batch.lease);
    const original = store.for.bind(store);
    const fault = jest.spyOn(store, 'for').mockImplementation(orgId => {
      const tenant = original(orgId), collection = tenant.collection.bind(tenant);
      return Object.assign(Object.create(tenant), { collection: (name: Parameters<typeof collection>[0]) => {
        const c = collection(name); if (name !== 'stop_transfer_batches') return c;
        return Object.assign(Object.create(c), { replaceOne: async (...args: Parameters<typeof c.replaceOne>) => {
          await c.replaceOne(...args); throw Error('after visibility pointer');
        } });
      } });
    });
    try { await expect(coordinator.install(f.ctx, batch.lease)).rejects.toThrow('after visibility pointer'); } finally { fault.mockRestore(); }
    expect(await view(f.ctx, ids)).toEqual(before);
    const results = await Promise.all([coordinator.install(f.ctx, batch.lease), coordinator.install(f.ctx, batch.lease)]);
    expect(results[0]._id).toBe(results[1]._id); await cleanup(f.ctx, batch.lease);
  });

  it('arrival after visibility commit remains pending through bounded cleanup and subsequent normal publication wins', async () => {
    const f = await fixture(), batch = (await coordinator.begin(f.ctx, 'account', path, 'coordinator'))!;
    await candidates(f.ctx, batch.lease); await coordinator.install(f.ctx, batch.lease);
    await capture(f.ctx, 'after-install'); await cleanup(f.ctx, batch.lease);
    expect(await group(f.ctx, f.newGroup)).toMatchObject({ pending: true, transferPending: false });
    const lease = (await input.claim(f.ctx, f.newGroup, 'normal'))!; await prepare(f.ctx, lease);
    const latest = await pubs.install(f.ctx, lease);
    expect((await view(f.ctx, [f.newGroup]))[0]?._id).toBe(latest._id);
    expect(await countLive(f.ctx, [f.oldGroup, f.newGroup])).toBe(1);
  });

  it('a second history transfer during cleanup stays blocked and is installed by a later resource batch', async () => {
    const f = await fixture(), first = (await coordinator.begin(f.ctx, 'account', path, 'first'))!;
    await candidates(f.ctx, first.lease); await coordinator.install(f.ctx, first.lease);
    await observe(f.ctx, 'third', 'vm-third', 20);
    await expect(coordinator.cleanup(f.ctx, first.lease)).rejects.toThrow('rebind must finish');
    await finishRebind(f.ctx); await cleanup(f.ctx, first.lease);
    const second = (await coordinator.begin(f.ctx, 'account', path, 'second'))!;
    await candidates(f.ctx, second.lease); await coordinator.install(f.ctx, second.lease); await cleanup(f.ctx, second.lease);
    expect(await store.for(f.ctx.orgId).collection('stop_transfers').countDocuments({ state: 'pending' })).toBe(0);
    const groups = await store.for(f.ctx.orgId).collection<CauseGroup>('stop_groups').find({}).toArray();
    expect(await countLive(f.ctx, groups.map(g => g._id))).toBe(1);
  });

  it('identical resource paths in another tenant do not share candidates or visibility', async () => {
    const a = await fixture(false), b = await fixture(false);
    const batch = (await coordinator.begin(a.ctx, 'account', path, 'coordinator'))!;
    await candidates(a.ctx, batch.lease); await coordinator.install(a.ctx, batch.lease);
    expect(await view(b.ctx, [b.oldGroup, b.newGroup])).toEqual([null, null]);
    await expect(coordinator.install(b.ctx, batch.lease)).rejects.toThrow('Missing');
    await cleanup(a.ctx, batch.lease);
  });
  it('a durable timeline mutation invalidates a staged resource view without clearing transfer work', async () => {
    const f = await fixture(false), batch = (await coordinator.begin(f.ctx, 'account', path, 'coordinator'))!;
    await candidates(f.ctx, batch.lease);
    await store.for(f.ctx.orgId).collection('stop_resource_heads').updateOne({ transferBatch: batch.batch._id },
      { $inc: { timelineFence: 1 } });
    await expect(coordinator.install(f.ctx, batch.lease)).rejects.toThrow('superseded');
    expect(await view(f.ctx, [f.oldGroup, f.newGroup])).toEqual([null, null]);
    expect(await store.for(f.ctx.orgId).collection('stop_transfers').countDocuments({ state: 'pending' })).toBe(1);
    await coordinator.release(f.ctx, batch.lease);
  });

  it('refuses an old sealed transfer before switching resource visibility', async () => {
    const { ctx } = await fixture();
    const { lease } = (await coordinator.begin(ctx, 'account', path, 'legacy-sealed'))!;
    await candidates(ctx, lease);
    const batches = store.for(ctx.orgId).collection('stop_transfer_batches');
    await batches.updateOne({ _id: lease.batchId } as never, { $unset: { revisionIdentityVersion: '' } });
    await expect(coordinator.install(ctx, lease)).rejects.toThrow('identity migration');
    expect((await batches.findOne({ _id: lease.batchId } as never))?.phase).toBe('ready');
    const head = await store.for(ctx.orgId).collection('stop_resource_heads').findOne({ transferBatch: lease.batchId });
    expect(head?.transferPublicationId).not.toBe(lease.batchId);
  });
  it('refuses legacy visible transfer candidates and legacy batch retries without relabeling them', async () => {
    const { ctx, oldGroup } = await fixture();
    const { lease } = (await coordinator.begin(ctx, 'account', path, 'legacy-visible'))!;
    await candidates(ctx, lease); await coordinator.install(ctx, lease);
    await store.for(ctx.orgId).collection('stop_transfer_candidates').updateOne({ batchId: lease.batchId, groupId: oldGroup },
      { $unset: { 'publication.revisionIdentityVersion': '' } });
    await expect(mongo.withTransaction(session => coordinator.current(ctx, oldGroup, session))).rejects.toThrow('identity migration');
    await store.for(ctx.orgId).collection('stop_transfer_batches').updateOne({ _id: lease.batchId } as never,
      { $unset: { revisionIdentityVersion: '' } });
    await expect(coordinator.install(ctx, lease)).rejects.toThrow('identity migration');
    await expect(coordinator.cleanup(ctx, lease)).rejects.toThrow('identity migration');
    await coordinator.release(ctx, lease);
    await expect(coordinator.begin(ctx, 'account', path, 'legacy-resume')).rejects.toThrow('identity migration');
  });

  it('commits an immutable old-group retraction and applies its audit exactly once after atomic transfer', async () => {
    const f = await fixture(), batch = (await coordinator.begin(f.ctx, 'account', path, 'retraction'))!;
    await candidates(f.ctx, batch.lease); await coordinator.install(f.ctx, batch.lease); await cleanup(f.ctx, batch.lease);
    for (const id of [f.oldGroup, f.newGroup]) {
      for (let i = 0; i < 20; i++) {
        const result = await new StopEffectWorker(store, mongo).step(f.ctx, id, 'retraction-effect');
        if (result === 'idle') break;
        expect(result).toBe('applied'); if (i === 19) throw Error('Retraction effects did not finish');
      }
    }
    const rows = await store.for(f.ctx.orgId).collection('audit').find({ stopGroupId: f.oldGroup }).toArray();
    expect(rows).toHaveLength(2);
    expect(rows.filter(row => row.stopRetired === true)).toHaveLength(1);
    expect(new Set(rows.map(row => row.stopRevisionId)).size).toBe(2);
    expect(await countLive(f.ctx, [f.oldGroup, f.newGroup])).toBe(1);
    expect(await new StopEffectWorker(store, mongo).step(f.ctx, f.oldGroup, 'retry')).toBe('idle');
    expect(await store.for(f.ctx.orgId).collection('audit').countDocuments({ stopGroupId: f.oldGroup })).toBe(2);
  });

});
