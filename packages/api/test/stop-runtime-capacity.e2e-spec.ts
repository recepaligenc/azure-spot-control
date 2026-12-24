process.env.COST_SNAPSHOT_DISABLED = '1';
import { BSON } from 'mongodb';
import { performance } from 'node:perf_hooks';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore, type CapturedCause, type CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import type { EvidenceAssignment } from '../src/mt-events/stop-runtime/assignment-types';
import { causeDigest, normalizedCause, type CauseFacts } from '../src/mt-events/stop-runtime/normalization';
import { StopRuntimeWorker } from '../src/mt-events/stop-runtime/runtime-worker';
import { type ProjectionInputJob, type ProjectionInputPage } from '../src/mt-events/stop-runtime/projection-input';
import type { ReplayHead } from '../src/mt-events/stop-runtime/paged-replay';
import { StopCauseReadStore } from '../src/mt-events/stop-runtime/read-store';
import { assertMongoIfRequired } from './mongo-guard';

// Capacity/continuation evidence, not a throughput SLO or full large-workload classification claim.
describe('Full runtime bounded continuation beyond the pure classifier input limit', () => {
  let mongo: MongoService, store: OrgStore, causes: DurableCauseStore;
  beforeAll(async () => {
    mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); causes = new DurableCauseStore(store, mongo);
  }, 60000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });

  it.each([{ count: 2000, lateSplit: false }, { count: 2001, lateSplit: true }, { count: 4096, lateSplit: false }])(
    '$count arrivals preserve the committed publication across bounded restart ($lateSplit late split)', async ({ count, lateSplit }) => {
      const orgId = 'capacity' + count, ctx: OrgContext = { orgId, userId: orgId, role: 'org-admin', subtreeIds: [orgId] };
      const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/capacity' + count;
      const occurredAt = new Date(Date.now() - 86400000);
      await causes.observe(ctx, { observationId: 'owned', accountId: 'account', resourceId, vmId: 'vm' + count,
        at: new Date(occurredAt.getTime() - 1000), ownership: 'owned', priority: 'spot' });
      const first = (await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'first',
        facts: { kind: 'worker', occurredAt: occurredAt.toISOString(), worker: { transition: 'running->down' } } })).event;
      for (let i = 0; i < 100; i++) {
        const pass = await new StopRuntimeWorker(store, mongo).drain(ctx, 'initial', { maxSteps: 16, maxDurationMs: 10000 });
        if (pass.outcome === 'idle') break;
        expect(pass.outcome).toBe('budget-exhausted');
      }
      const tenant = store.for(orgId), reader = new StopCauseReadStore(store, mongo);
      const before = await reader.page(ctx, first.groupId); expect(before.publicationId).not.toBeNull(); expect(before.pending).toBe(false);
      const priorGroup = (await tenant.collection<CauseGroup>('stop_groups').findOne({ _id: first.groupId }))!;
      const priorAssignment = (await tenant.collection<EvidenceAssignment>('stop_assignments').findOne({ _id: first._id }))!;
      expect(count).toBeGreaterThan(priorGroup.generation);
      // Bulk-load a historical capture fixture through the real current-assignment schema.
      // This measures runtime paging/continuation, not 4096 provider transactions or capture throughput.
      for (let offset = 1; offset < count; offset += 64) {
        const events: CapturedCause[] = [], assignments: EvidenceAssignment[] = [];
        for (let index = offset; index < Math.min(offset + 64, count); index++) {
          const id = causeDigest([orgId, resourceId, 'large-fixture', index]);
          const split = lateSplit && index === count - 1;
          const facts: CauseFacts = { kind: 'worker', occurredAt: new Date(occurredAt.getTime() + (split ? Math.floor(count / 2) : index) * 100).toISOString(),
            worker: { transition: split ? 'down->running' : 'running->down' } };
          const item = normalizedCause({ ...facts, evidenceKey: id, ingestSeq: index + 1, ingestedAt: first.receivedAt.toISOString(),
            ownership: priorAssignment.ownership, priority: priorAssignment.priority }, priorAssignment.identity);
          events.push({ ...first, _id: id, digest: causeDigest(facts), ingestSeq: index + 1, item });
          assignments.push({ ...priorAssignment, _id: id, arrivalSeq: index + 1 });
        }
        await tenant.collection<CapturedCause>('stop_evidence').insertMany(events);
        await tenant.collection<EvidenceAssignment>('stop_assignments').insertMany(assignments);
      }
      await tenant.collection<CauseGroup>('stop_groups').updateOne({ _id: first.groupId },
        { $set: { generation: count, pending: true, assignmentProjection: true } });
      const jobId = causeDigest([first.groupId, count]), started = performance.now(), heapBefore = process.memoryUsage().heapUsed;
      let job: ProjectionInputJob | null = null;
      for (let step = 0; step < Math.ceil(count / 128) + 3; step++) {
        // New owner and object each pass exercise actual durable lease takeover, not an in-memory cursor.
        const pass = await new StopRuntimeWorker(store, mongo).drain(ctx, 'restart' + step, { maxSteps: 1, maxDurationMs: 10000 });
        expect(pass).toMatchObject({ outcome: 'budget-exhausted', steps: 1 });
        job = await tenant.collection<ProjectionInputJob>('stop_jobs').findOne({ _id: jobId });
        expect((await reader.page(ctx, first.groupId)).publicationId).toBe(before.publicationId);
        if (job?.phase === 'input-ready') break;
      }
      expect(job).toMatchObject({ phase: 'input-ready', assignmentInput: true, items: count, pages: Math.ceil(count / 128) });
      const pages = await tenant.collection<ProjectionInputPage>('stop_input_pages').find({ jobId }).sort({ page: 1 }).toArray();
      expect(pages.reduce((sum, page) => sum + page.evidence.length, 0)).toBe(count);
      expect(pages.flatMap(page => page.evidence.map(item => item.ingestSeq))).toEqual(Array.from({ length: count }, (_, i) => i + 1));
      expect(pages.every(page => page.evidence.length <= 128 && BSON.calculateObjectSize(page) < 256 * 1024)).toBe(true);
      if (lateSplit) expect(pages[pages.length - 1].evidence.at(-1)?.item.worker?.transition).toBe('down->running');
      const next = await new StopRuntimeWorker(store, mongo).drain(ctx, 'resume-replay', { maxSteps: 2, maxDurationMs: 10000 });
      expect(next).toMatchObject({ outcome: 'budget-exhausted', steps: 2 });
      const after = await reader.page(ctx, first.groupId);
      expect(after).toMatchObject({ publicationId: before.publicationId, generation: before.generation, pending: true, entries: before.entries });
      const group = (await tenant.collection<CauseGroup>('stop_groups').findOne({ _id: first.groupId }))!;
      expect(group).toMatchObject({ pending: true, projectedGeneration: priorGroup.projectedGeneration });
      expect(BSON.calculateObjectSize(group)).toBeLessThan(16384);
      expect(BSON.calculateObjectSize(job!)).toBeLessThan(16384);
      const head = await tenant.collection<ReplayHead>('stop_replay_heads').findOne({ _id: jobId });
      expect(head).toMatchObject({ prefix: 0 });
      expect(head?.phase).not.toBe('replay-ready');
      console.log(JSON.stringify({ kind: 'runtime-capacity-continuation-only', count, lateSplit, pages: pages.length,
        maxInputBsonBytes: Math.max(...pages.map(page => BSON.calculateObjectSize(page))), groupBsonBytes: BSON.calculateObjectSize(group),
        elapsedMs: performance.now() - started, heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
        publishedGeneration: after.generation, pendingGeneration: count, partialPublication: false }));
    }, 120000);
});
