process.env.COST_SNAPSHOT_DISABLED = '1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BSON, type Document } from 'mongodb';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import type { CapturedCause, CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { ProjectionInputStore, type ProjectionLease } from '../src/mt-events/stop-runtime/projection-input';
import { PagedStopStructure, type StopPartition } from '../src/mt-events/stop-runtime/paged-structure';
import { causeDigest } from '../src/mt-events/stop-runtime/normalization';
import { SCENARIOS, group, testPolicy, worker, at, stop, start, health, type Scenario } from '../src/mt-events/stop-evidence/fixtures';
import { runPipeline } from '../src/mt-events/stop-evidence/pipeline';
import { computeStructure } from '../src/mt-events/stop-evidence/structure';
import type { EvidenceItem, GroupInput, Policy } from '../src/mt-events/stop-evidence/types';
import { assertMongoIfRequired } from './mongo-guard';

const ctx: OrgContext = { userId: 'structure-test', orgId: 'structureorg', role: 'org-admin', subtreeIds: ['structureorg'] };
const cases: Record<string, Scenario> = { ...SCENARIOS,
  nearestTie: { input: group([stop('a', 1, 0, 0), stop('b', 2, 4, 1), health('h', 3, 2, 2, { reason: 'preempted' })]), policy: testPolicy({ mergeGapMs: 60_000 }), asOf: at(200) },
  healthAtRecovery: { input: group([stop('a', 1, 0, 0), start('r', 2, 1, 1), health('h', 3, 1, 2, { reason: 'preempted' })]), policy: testPolicy(), asOf: at(200) },
  nearestUsesWholePartition: { input: group([stop('old', 1, -3, 0), stop('near-not-eligible', 2, 1, 1), worker('eligible', 3, 3, 2), health('h', 4, 0, 3, { reason: 'preempted' })]),
    policy: testPolicy({ mergeGapMs: 3 * 60_000, healthBeforeOperationMs: 0, healthBeforeWorkerMs: 5 * 60_000 }), asOf: at(200) },
  summaryDoesNotConfirm: { input: group([stop('a', 1, 0, 0), health('h', 2, 0, 1, { reason: null, reasonType: null, summary: 'preempted' })]), policy: testPolicy(), asOf: at(200) },
  ownershipIncludesRecovery: { input: group([stop('a', 1, 0, 0), worker('r', 2, 1, 1, 'down->running', { ownership: 'unknown' })]), policy: testPolicy(), asOf: at(200) },
  conflictingHealth: { input: group([stop('a', 1, 0, 0), health('h', 2, 0, 1, { reason: 'preempted', reasonType: 'maintenance' })]), policy: testPolicy(), asOf: at(200) },
};
for (const [index, permutation] of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].entries()) {
  const source = SCENARIOS.o1o2h.input.items as EvidenceItem[];
  cases['delivery-permutation-' + index] = { ...SCENARIOS.o1o2h, input: group(permutation.map((item, seq) => ({
    ...source[item], ingestSeq: seq + 1, ingestedAt: at(seq + 20),
  }))) };
}
describe('Paged occurrence structure — actual Mongo, prefix oracle; no lineage/finality/publication claim', () => {
  let app: INestApplication, mongo: MongoService, orgs: OrgStore, input: ProjectionInputStore;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    orgs = app.get(OrgStore); input = new ProjectionInputStore(orgs, mongo); await orgs.ensureProvisioned(ctx.orgId);
  }, 60000);
  afterAll(async () => { await app?.close(); });
  async function seed(name: string, g: GroupInput, policy: Policy) {
    const groupId = causeDigest(['structure', name]), items = g.items as EvidenceItem[];
    const generation = Math.max(...items.map(i => i.ingestSeq));
    await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').insertOne({
      _id: groupId, orgId: ctx.orgId, accountId: 'account', resourceId: '/fixture', identity: g.identity,
      generation, projectedGeneration: 0, pending: true, receivedAt: new Date(),
    });
    await orgs.for(ctx.orgId).collection<CapturedCause>('stop_evidence').insertMany(items.map(item => ({
      _id: causeDigest([groupId, item.evidenceKey]), orgId: ctx.orgId, accountId: 'account', resourceId: '/fixture',
      groupId, sourceId: 'fixture', digest: causeDigest(item), ingestSeq: item.ingestSeq, bindingVersion: 0, receivedAt: new Date(item.ingestedAt), item,
    })));
    const lease = (await input.claim(ctx, groupId, 'worker'))!;
    let job = await input.begin(ctx, lease, policy);
    while (job.phase !== 'input-ready') { await input.renew(ctx, lease); job = await input.next(ctx, lease); }
    return lease;
  }
  async function derive(lease: ProjectionLease, prefix: number, budget = 200) {
    let engine = new PagedStopStructure(orgs, input), job;
    for (let step = 0; step < budget; step++) {
      await input.renew(ctx, lease); job = await engine.step(ctx, lease, prefix);
      if (step === 3) engine = new PagedStopStructure(orgs, new ProjectionInputStore(orgs, mongo));
      if (job.phase === 'structure-ready') return job;
    }
    throw Error('Structure budget exceeded');
  }
  it.each(Object.entries(cases))('%s agrees with the reference occurrence structure at every arrival prefix', async (name, scenario) => {
    const lease = await seed(name, scenario.input, scenario.policy);
    const piped = runPipeline(scenario.input, scenario.policy, scenario.asOf);
    if (!piped.ok) throw Error('Invalid oracle scenario');
    const previous = new Map<string, { signature: string; logical: string }>();
    try {
      for (let prefix = 1; prefix <= lease.generation; prefix++) {
        const job = await derive(lease, prefix);
        const expected = computeStructure(piped.arrived.filter(i => i.ingestSeq <= prefix), piped.identity, piped.policy);
        const parts = await orgs.for(ctx.orgId).collection<StopPartition>('stop_partitions').find({ jobId: job._id }).sort({ firstMs: 1, firstRank: 1, firstKey: 1 }).toArray();
        const actual = [];
        for (let index = 0; index < parts.length; index++) {
          const part = parts[index];
          const members = await orgs.for(ctx.orgId).collection('stop_members').find({ jobId: job._id, partitionId: part._id }).sort({ occurredMs: 1, rank: 1, evidenceKey: 1 }).toArray();
          actual.push({ anchors: members.filter(m => m.role === 'anchor').map(m => m.evidenceKey),
            health: members.filter(m => m.role === 'health').map(m => m.evidenceKey), attempts: members.filter(m => m.role === 'attempt').map(m => m.evidenceKey),
            recovery: members.find(m => m.role === 'recovery')?.evidenceKey, ...part.classification });
          expect(part.signatureDigest).toMatch(/^[a-f0-9]{64}$/);
          const ref = expected.stops[index];
          const logical = JSON.stringify([ref.anchors.map(i => i.evidenceKey), ref.health.map(i => i.evidenceKey),
            ref.attempts.map(i => i.evidenceKey), ref.recovery?.evidenceKey, ref.stopClass, ref.note, ref.priority]);
          const old = previous.get(part.key);
          if (old) expect(part.signatureDigest === old.signature).toBe(logical === old.logical);
          previous.set(part.key, { signature: part.signatureDigest!, logical });
        }
        expect(actual).toEqual(expected.stops.map(s => ({ anchors: s.anchors.map(i => i.evidenceKey), health: s.health.map(i => i.evidenceKey),
          attempts: s.attempts.map(i => i.evidenceKey), recovery: s.recovery?.evidenceKey, stopClass: s.stopClass, note: s.note, priority: s.priority })));
        const extras = await orgs.for(ctx.orgId).collection('stop_members').find({ jobId: job._id, partitionId: null }).sort({ occurredMs: 1, rank: 1, evidenceKey: 1 }).toArray();
        expect(extras.filter(e => e.role !== 'context').map(e => e.evidenceKey)).toEqual(expected.unassociated.map(i => i.evidenceKey));
        expect(extras.filter(e => e.role === 'context').map(e => e.evidenceKey)).toEqual(expected.context.map(i => i.evidenceKey));
      }
    } finally { await input.release(ctx, lease); }
  }, 30000);
  it('one connected2001-anchor episode has bounded documents and survives restart without truncation', async () => {
    const items = Array.from({ length: 2001 }, (_, i) => worker('large-' + String(i).padStart(4, '0'), i + 1, i / 60, i / 60));
    const lease = await seed('large-connected', group(items), testPolicy());
    try {
      const started = Date.now(), job = await derive(lease, lease.generation);
      const parts = await orgs.for(ctx.orgId).collection<StopPartition>('stop_partitions').find({ jobId: job._id }).toArray();
      expect(parts).toHaveLength(1); expect(parts[0].anchorCount).toBe(2001); expect(parts[0].classification?.stopClass).toBe('interrupted');
      expect(await orgs.for(ctx.orgId).collection('stop_members').countDocuments({ jobId: job._id, partitionId: parts[0]._id, role: 'anchor' })).toBe(2001);
      for (const name of ['stop_structure_jobs', 'stop_structure_items', 'stop_partitions', 'stop_members'] as const) {
        for await (const row of orgs.for(ctx.orgId).collection<Document & { _id: string }>(name).find(name === 'stop_structure_jobs' ? { _id: job._id } : { jobId: job._id })) {
          expect(BSON.calculateObjectSize(row)).toBeLessThan(256 * 1024);
        }
      }
      console.log(JSON.stringify({ kind: 'paged-static-structure-only', items: 2001, partitions: 1, elapsedMs: Date.now() - started, occurrenceEnd: at(2000 / 60) }));
      const pending = await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: lease.groupId });
      expect(pending?.pending).toBe(true); expect(pending?.projectedGeneration).toBe(0);
    } finally { await input.release(ctx, lease); }
  }, 60000);
});
