process.env.COST_SNAPSHOT_DISABLED = '1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Document } from 'mongodb';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore, type CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { ProjectionInputStore, type ProjectionLease } from '../src/mt-events/stop-runtime/projection-input';
import { PagedStopStructure } from '../src/mt-events/stop-runtime/paged-structure';
import { PagedStopLineage } from '../src/mt-events/stop-runtime/paged-lineage';
import { PagedStopReplay } from '../src/mt-events/stop-runtime/paged-replay';
import { StopPublicationStore, type StopEffect, type StopPublication } from '../src/mt-events/stop-runtime/publication-store';
import { AzureEventAdapter } from '../src/mt-events/azure-event-adapter';
import { factsFromAzureEvent } from '../src/mt-events/stop-runtime/provider-facts';
import type { PagedStopSnapshot } from '../src/mt-events/stop-runtime/paged-lineage';
import { StopCauseReadStore } from '../src/mt-events/stop-runtime/read-store';
import { assertMongoIfRequired } from './mongo-guard';
import { defaultPolicy } from '../src/mt-events/stop-runtime/normalization';
import type { Policy } from '../src/mt-events/stop-runtime/types';

const ctx: OrgContext = { userId: 'publication-test', orgId: 'publicationorg', role: 'org-admin', subtreeIds: ['publicationorg'] };
const path = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/b';
describe('Stop publication — actual Mongo manifest/pointer/ack transactions, no applied product effects', () => {
  let app: INestApplication, mongo: MongoService, orgs: OrgStore, input: ProjectionInputStore, causes: DurableCauseStore, publications: StopPublicationStore;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    orgs = app.get(OrgStore); input = new ProjectionInputStore(orgs, mongo); causes = new DurableCauseStore(orgs, mongo); publications = new StopPublicationStore(orgs, input);
  }, 60000);
  afterAll(async () => { await app?.close(); });
  const runner = () => new PagedStopReplay(orgs, input, new PagedStopStructure(orgs, input), new PagedStopLineage(orgs, input));
  async function prepareGeneration(groupId: string, policy?: Policy) {
    const lease = (await input.claim(ctx, groupId, 'publication-worker'))!;
    let job = await input.begin(ctx, lease, policy);
    while (job.phase !== 'input-ready') { await input.renew(ctx, lease); job = await input.next(ctx, lease); }
    let head;
    for (let step = 0; step < 500; step++) {
      await input.renew(ctx, lease); head = await runner().advance(ctx, lease);
      if (head.phase === 'replay-ready') return { lease, job, head };
    }
    throw Error('Fixture replay did not finish');
  }
  async function prepare(name: string) {
    await causes.observe(ctx, { observationId: 'initial', accountId: name, resourceId: path, vmId: 'vm-' + name,
      at: new Date(Date.now() - 60_000), ownership: 'owned', priority: 'spot' });
    const saved = await causes.capture(ctx, { accountId: name, resourceId: path, sourceId: 'fixture', providerEventId: 'worker-stop',
      facts: { kind: 'worker', occurredAt: new Date(Date.now() - 1000).toISOString(), worker: { transition: 'running->down' } } });
    return prepareGeneration(saved.event.groupId);
  }
  async function ready(lease: ProjectionLease) {
    for (let step = 0; step < 100; step++) {
      await input.renew(ctx, lease); const manifest = await publications.stage(ctx, lease);
      if (manifest.phase === 'ready') return manifest;
    }
    throw Error('Fixture manifest did not finish');
  }
  const group = (lease: ProjectionLease) => orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: lease.groupId });
  it('partial command preparation is invisible; pointer and pending acknowledgment appear only after the complete manifest commits', async () => {
    const { lease, job } = await prepare('partial');
    const first = await publications.stage(ctx, lease); expect(first.phase).toBe('building');
    expect((await group(lease))?.publicationId).toBeUndefined(); expect((await group(lease))?.pending).toBe(true);
    expect(await orgs.for(ctx.orgId).collection('stop_publications').countDocuments({})).toBe(0);
    await expect(publications.install(ctx, lease)).rejects.toThrow('not complete');
    const manifest = await ready(lease); const installed = await publications.install(ctx, lease);
    expect(installed._id).toBe(job._id); expect(installed.commandCount).toBe(2); expect(installed.commandDigest).toBe(manifest.digest);
    expect(installed.nextDueAt).toBeInstanceOf(Date);
    const after = await group(lease); expect(after?.pending).toBe(false); expect(after?.projectedGeneration).toBe(lease.generation); expect(after?.publicationId).toBe(installed._id);
    await expect(runner().advance(ctx, lease)).rejects.toThrow('superseded');
    expect(await orgs.for(ctx.orgId).collection('audit').countDocuments({})).toBe(0);
    expect(await orgs.for(ctx.orgId).collection('vms').countDocuments({})).toBe(0);
  });
  it('a crash after publication insertion aborts pointer/ack and publication together; retry installs one result', async () => {
    const { lease, job } = await prepare('abort'); await ready(lease);
    const original = orgs.for.bind(orgs);
    const fault = jest.spyOn(orgs, 'for').mockImplementation(orgId => {
      const tenant = original(orgId), collection = tenant.collection.bind(tenant);
      return Object.assign(Object.create(tenant), { collection: (name: Parameters<typeof collection>[0]) => {
        const c = collection(name); if (name !== 'stop_publications') return c;
        return Object.assign(Object.create(c), { insertOne: async (...args: Parameters<typeof c.insertOne>) => { await c.insertOne(...args); throw Error('crash after publication insert'); } });
      } });
    });
    try { await expect(publications.install(ctx, lease)).rejects.toThrow('crash after publication insert'); } finally { fault.mockRestore(); }
    expect((await group(lease))?.pending).toBe(true); expect((await group(lease))?.publicationId).toBeUndefined();
    expect(await orgs.for(ctx.orgId).collection('stop_publications').countDocuments({ _id: job._id } as never)).toBe(0);
    const installed = await new StopPublicationStore(orgs, input).install(ctx, lease);
    expect((await publications.install(ctx, lease))._id).toBe(installed._id);
    expect(await orgs.for(ctx.orgId).collection('stop_publications').countDocuments({ groupId: lease.groupId })).toBe(1);
  });
  it('new evidence invalidates an already prepared manifest and cannot acknowledge the newer generation', async () => {
    const { lease } = await prepare('arrival'); await ready(lease);
    const added = await causes.capture(ctx, { accountId: 'arrival', resourceId: path, sourceId: 'fixture', providerEventId: 'later-health',
      facts: { kind: 'health', occurredAt: new Date().toISOString(), health: { reason: 'maintenance', reasonType: null, summary: null } } });
    expect(added.event.ingestSeq).toBeGreaterThan(lease.generation);
    await expect(publications.install(ctx, lease)).rejects.toThrow('superseded');
    const after = await group(lease); expect(after?.pending).toBe(true); expect(after?.projectedGeneration).toBe(0); expect(after?.publicationId).toBeUndefined();
    await input.release(ctx, lease);
  });
  it('concurrent installation and lost acknowledgment retries consume one contiguous command sequence', async () => {
    const { lease } = await prepare('concurrent'); await ready(lease);
    const results = await Promise.all([publications.install(ctx, lease), new StopPublicationStore(orgs, input).install(ctx, lease)]);
    expect(results[0]._id).toBe(results[1]._id);
    expect((await group(lease))?.nextEffectSequence).toBe(results[0].sequenceEnd);
    const commands = await orgs.for(ctx.orgId).collection<StopEffect>('stop_effects').find({ sourceId: results[0]._id }).sort({ ordinal: 1 }).toArray();
    expect(commands.map(c => c.sequence)).toEqual([1, 2]); expect(commands.every(c => c.state === 'pending')).toBe(true);
  });
  it('later generations keep stable unchanged fact IDs, append command sequence and preserve the previous publication', async () => {
    const first = await prepare('next'); await ready(first.lease); const one = await publications.install(ctx, first.lease);
    await causes.capture(ctx, { accountId: 'next', resourceId: path, sourceId: 'fixture', providerEventId: 'context-only',
      facts: { kind: 'operation', occurredAt: new Date().toISOString(), operation: { verb: 'delete', status: 'Succeeded', caller: 'app' } } }); // Local normalized fixture; no cloud delete.
    const second = await prepareGeneration(first.lease.groupId); await ready(second.lease); const two = await publications.install(ctx, second.lease);
    expect(two.previousId).toBe(one._id); expect(two.sequenceStart).toBe(one.sequenceEnd + 1);
    const facts = await orgs.for(ctx.orgId).collection<StopEffect>('stop_effects').find({ sourceId: { $in: [one._id, two._id] }, kind: 'stop-revision' }).toArray();
    expect(facts).toHaveLength(2); expect(facts[0].factId).toBe(facts[1].factId); expect(facts[0].factDigest).toBe(facts[1].factDigest);
    expect((await publications.install(ctx, first.lease))._id).toBe(one._id);
    expect((await group(second.lease))?.publicationId).toBe(two._id);
    expect(await orgs.for(ctx.orgId).collection<StopPublication>('stop_publications').countDocuments({ groupId: first.lease.groupId })).toBe(2);
    expect(await orgs.for(ctx.orgId).collection<Document>('audit').countDocuments({})).toBe(0);
  });
  it.each([['actual-reason', { reason: 'preempted', summary: 'descriptive' }, 'evicted-provisional'],
    ['summary-only', { summary: 'preempted' }, 'unexplained']] as const)('separate provider fields survive atomic capture and replay: %s', async (name, fields, expectedClass) => {
    await causes.observe(ctx, { observationId: 'initial', accountId: name, resourceId: path, vmId: 'vm-' + name,
      at: new Date(Date.now() - 60_000), ownership: 'owned', priority: 'spot' });
    const event = new AzureEventAdapter().normalizeBatch([{ id: 'opaque/provider\u0000event', subject: path,
      eventTime: new Date(Date.now() - 1000).toISOString(), data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action',
        status: 'Succeeded', resourceInfo: { properties: fields } } }])[0];
    const normalized = factsFromAzureEvent(event, 'absent'); expect(normalized.limitations).toEqual([]); expect(normalized.facts).toHaveLength(2);
    let groupId = '';
    for (let delivery = 0; delivery < 2; delivery++) await mongo.withTransaction(async session => {
      for (const facts of normalized.facts) {
        const saved = await causes.capture(ctx, { accountId: name, resourceId: path, sourceId: 'fixture', providerEventId: event.providerEventId, facts, sourceDigest: normalized.sourceDigest }, session);
        groupId = saved.event.groupId; expect(saved.duplicate).toBe(delivery !== 0);
      }
    });
    expect(await orgs.for(ctx.orgId).collection('stop_evidence').countDocuments({ accountId: name })).toBe(2);
    const candidate = await prepareGeneration(groupId); expect(candidate.lease.generation).toBe(2);
    await ready(candidate.lease); const publication = await publications.install(ctx, candidate.lease);
    const command = await orgs.for(ctx.orgId).collection<StopEffect>('stop_effects').findOne({ sourceId: publication._id, kind: 'stop-revision' });
    const snapshot = await orgs.for(ctx.orgId).collection<Document & { snapshot: PagedStopSnapshot }>('stop_revisions')
      .findOne({ epoch: command!.snapshotRef!.epoch, key: command!.snapshotRef!.key, seq: command!.snapshotRef!.revision });
    expect(snapshot?.snapshot.class).toBe(expectedClass); expect(snapshot?.snapshot.class).not.toBe('evicted');
  });
  it('changed classifications with equal replay-local revision numbers have distinct durable identities, including a return correction', async () => {
    const name = 'durable-correction', seed = await prepare(name); await input.release(ctx, seed.lease);
    const evidence = await orgs.for(ctx.orgId).collection('stop_evidence').findOne({ accountId: name });
    await causes.capture(ctx, { accountId: name, resourceId: path, sourceId: 'fixture', providerEventId: 'health',
      facts: { kind: 'health', occurredAt: evidence!.item.occurredAt,
        health: { reason: 'custom-preemption-proof', reasonType: null, summary: null } } });
    const first = await prepareGeneration(seed.lease.groupId); await ready(first.lease);
    const a = await publications.install(ctx, first.lease);
    await causes.capture(ctx, { accountId: name, resourceId: path, sourceId: 'fixture', providerEventId: 'policy-trigger',
      facts: { kind: 'operation', occurredAt: new Date().toISOString(), operation: { verb: 'delete', status: 'Succeeded', caller: 'app' } } });
    const policy = { ...defaultPolicy(), policyVersion: 'correction-policy-test',
      allowList: [...defaultPolicy().allowList, { reason: 'custom-preemption-proof', confirmed: true }] };
    const second = await prepareGeneration(seed.lease.groupId, policy); await ready(second.lease);
    const b = await publications.install(ctx, second.lease);
    const effect = (id: string) => orgs.for(ctx.orgId).collection<StopEffect>('stop_effects').findOne({ sourceId: id, kind: 'stop-revision' });
    const one = (await effect(a._id))!, two = (await effect(b._id))!;
    expect(one.snapshotRef!.revision).toBe(two.snapshotRef!.revision);
    expect(one.factId).not.toBe(two.factId); expect(one.factDigest).not.toBe(two.factDigest);
    expect([one.durableRevision, two.durableRevision]).toEqual([1, 2]);
    const snapshot = (command: StopEffect) => orgs.for(ctx.orgId).collection('stop_revisions')
      .findOne({ epoch: command.snapshotRef!.epoch, key: command.snapshotRef!.key, seq: command.snapshotRef!.revision });
    expect((await snapshot(one))?.snapshot.class).toBe('unexplained');
    expect((await snapshot(two))?.snapshot.class).toBe('evicted');
    await causes.capture(ctx, { accountId: name, resourceId: path, sourceId: 'fixture', providerEventId: 'return-trigger',
      facts: { kind: 'operation', occurredAt: new Date().toISOString(), operation: { verb: 'delete', status: 'Succeeded', caller: 'app' } } });
    const third = await prepareGeneration(seed.lease.groupId); await ready(third.lease);
    const c = await publications.install(ctx, third.lease), three = (await effect(c._id))!;
    expect(three.durableRevision).toBe(3); expect(three.factId).not.toBe(one.factId);
    expect((await snapshot(three))?.snapshot.class).toBe('unexplained');
    expect((await snapshot(one))?.snapshot.class).toBe('unexplained');
  });

  it.each(['building', 'ready'] as const)('refuses legacy %s manifests before resuming, preparing candidates or publishing', async phase => {
    const { lease, job } = await prepare('legacy-' + phase);
    if (phase === 'ready') await ready(lease); else await publications.stage(ctx, lease);
    const manifests = orgs.for(ctx.orgId).collection('stop_effect_manifests');
    await manifests.updateOne({ _id: job._id } as never, { $unset: { revisionIdentityVersion: '' } });
    const before = await orgs.for(ctx.orgId).collection('stop_effects').countDocuments({ sourceId: job._id });
    await expect(publications.stage(ctx, lease)).rejects.toThrow('identity migration');
    await expect(publications.candidate(ctx, lease)).rejects.toThrow(phase === 'ready' ? 'identity migration' : 'not complete');
    await expect(publications.install(ctx, lease)).rejects.toThrow(phase === 'ready' ? 'identity migration' : 'not complete');
    expect((await group(lease))?.pending).toBe(true);
    expect((await group(lease))?.publicationId).toBeUndefined();
    expect(await orgs.for(ctx.orgId).collection('stop_effects').countDocuments({ sourceId: job._id })).toBe(before);
    expect((await manifests.findOne({ _id: job._id } as never))?.revisionIdentityVersion).toBeUndefined();
  });
  it('refuses a legacy committed publication on the lost-acknowledgment retry path', async () => {
    const { lease } = await prepare('legacy-installed'); await ready(lease);
    const publication = await publications.install(ctx, lease);
    expect(publication.revisionIdentityVersion).toBe(1);
    await orgs.for(ctx.orgId).collection('stop_publications').updateOne({ _id: publication._id } as never,
      { $unset: { revisionIdentityVersion: '' } });
    await expect(publications.install(ctx, lease)).rejects.toThrow('identity migration');
    expect((await group(lease))?.publicationId).toBe(publication._id);
  });

  it('refuses a pre-retraction ready manifest without silently relabeling its commands', async () => {
    const { lease, job } = await prepare('retraction-migration'); await ready(lease);
    await orgs.for(ctx.orgId).collection('stop_effect_manifests').updateOne({ _id: job._id } as never,
      { $unset: { retractionSchema: '' } });
    await expect(publications.stage(ctx, lease)).rejects.toThrow('retraction migration');
    await expect(publications.candidate(ctx, lease)).rejects.toThrow('retraction migration');
    await expect(publications.install(ctx, lease)).rejects.toThrow('retraction migration');
    expect((await group(lease))?.pending).toBe(true);
  });

  it('pages one published root and refuses to mix a later publication into an old cursor', async () => {
    const seed = await prepare('read-page'); await input.release(ctx, seed.lease);
    for (const [id, transition, offset] of [['recovery', 'down->running', -500], ['second-stop', 'running->down', -100]] as const) {
      await causes.capture(ctx, { accountId: 'read-page', resourceId: path, sourceId: 'fixture', providerEventId: id,
        facts: { kind: 'worker', occurredAt: new Date(Date.now() + offset).toISOString(), worker: { transition } } });
    }
    const prepared = await prepareGeneration(seed.lease.groupId); await ready(prepared.lease); await publications.install(ctx, prepared.lease);
    const reader = new StopCauseReadStore(orgs, mongo), first = await reader.page(ctx, seed.lease.groupId, 1);
    expect(first.entries).toHaveLength(1); expect(first.next).not.toBeNull(); expect(first.effectsPending).toBe(true);
    const second = await reader.page(ctx, seed.lease.groupId, 1, first.next!);
    expect(second.entries).toHaveLength(1); expect(second.publicationId).toBe(first.publicationId);
    expect(second.entries[0].episodeKey).not.toBe(first.entries[0].episodeKey); expect(second.next).toBeNull();
    expect(JSON.stringify(first)).not.toMatch(/snapshotRef|membersRef|providerEventId/);
    await causes.capture(ctx, { accountId: 'read-page', resourceId: path, sourceId: 'fixture', providerEventId: 'context',
      facts: { kind: 'operation', occurredAt: new Date().toISOString(), operation: { verb: 'delete', status: 'Succeeded', caller: 'app' } } });
    const later = await prepareGeneration(seed.lease.groupId); await ready(later.lease); await publications.install(ctx, later.lease);
    await expect(reader.page(ctx, seed.lease.groupId, 1, first.next!)).rejects.toThrow('restart pagination');
    await expect(reader.page({ ...ctx, orgId: 'anotherreadorg' }, seed.lease.groupId)).rejects.toThrow('not found');
  });
  it('refuses a changed immutable snapshot and invalid paging bounds without returning partial data', async () => {
    const prepared = await prepare('read-integrity'); await ready(prepared.lease); const pub = await publications.install(ctx, prepared.lease);
    const reader = new StopCauseReadStore(orgs, mongo);
    await expect(reader.page(ctx, prepared.lease.groupId, 101)).rejects.toThrow('Invalid stop page');
    const effect = (await orgs.for(ctx.orgId).collection<StopEffect>('stop_effects').findOne({ sourceId: pub._id, kind: 'stop-revision' }))!;
    const ref = effect.snapshotRef!;
    await orgs.for(ctx.orgId).collection('stop_revisions').updateOne({ epoch: ref.epoch, key: ref.key, seq: ref.revision },
      { $set: { 'snapshot.class': 'evicted' } });
    await expect(reader.page(ctx, prepared.lease.groupId)).rejects.toThrow('snapshot digest changed');
  });

});
