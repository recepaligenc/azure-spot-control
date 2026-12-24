process.env.COST_SNAPSHOT_DISABLED = '1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Document } from 'mongodb';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import type { CapturedCause, CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { ProjectionInputStore, type ProjectionInputJob } from '../src/mt-events/stop-runtime/projection-input';
import { PagedStopReplay } from '../src/mt-events/stop-runtime/paged-replay';
import { PagedStopStructure } from '../src/mt-events/stop-runtime/paged-structure';
import { PagedStopLineage, type PagedStopSnapshot, type StopKeyRecord } from '../src/mt-events/stop-runtime/paged-lineage';
import { causeDigest } from '../src/mt-events/stop-runtime/normalization';
import { SCENARIOS, group, testPolicy, stop, op, health, at, type Scenario } from '../src/mt-events/stop-evidence/fixtures';
import { deriveStops, isDeriveError } from '../src/mt-events/stop-evidence';
import type { EvidenceItem, StopSnapshot } from '../src/mt-events/stop-evidence/types';
import { assertMongoIfRequired } from './mongo-guard';

const ctx: OrgContext = { userId: 'replay-test', orgId: 'replayorg', role: 'org-admin', subtreeIds: ['replayorg'] };
const cases: Record<string, Scenario> = { ...SCENARIOS,
  stillProvisional: { input: group([stop('s', 1, 0, 0)]), policy: testPolicy(), asOf: at(20) },
  contextAtF: { input: group([stop('s', 1, 0, 0), op('context', 2, 40, 40, 'delete')]), policy: testPolicy(), asOf: at(200) },
  changedAtF: { input: group([stop('s', 1, 0, 0), health('h', 2, 1, 40, { reason: 'maintenance' })]), policy: testPolicy(), asOf: at(200) },
  twoArrivalsAtF: { input: group([stop('s', 1, 0, 0), op('context', 2, 40, 40, 'delete'), health('h', 3, 1, 40, { reason: 'maintenance' })]), policy: testPolicy(), asOf: at(200) },
};
describe('Paged lineage/revision/timer replay — actual Mongo candidate, not runtime publication', () => {
  let app: INestApplication, mongo: MongoService, orgs: OrgStore, input: ProjectionInputStore;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    orgs = app.get(OrgStore); input = new ProjectionInputStore(orgs, mongo); await orgs.ensureProvisioned(ctx.orgId);
  }, 60000);
  afterAll(async () => { await app?.close(); });
  async function expand(snapshot: PagedStopSnapshot): Promise<StopSnapshot> {
    const { membersRef, mergedFromRef, membershipDigest: _members, lineageDigest: _lineage, ...scalar } = snapshot;
    void _members; void _lineage;
    const members = await orgs.for(ctx.orgId).collection('stop_members').find({ jobId: membersRef.jobId,
      partitionId: membersRef.partitionId }).sort({ occurredMs: 1, rank: 1, evidenceKey: 1 }).toArray();
    const merged = await orgs.for(ctx.orgId).collection('stop_absorbers').find({ jobId: mergedFromRef.jobId, parent: mergedFromRef.parent }).sort({ keySeq: 1 }).toArray();
    const recovery = members.find(m => m.role === 'recovery')?.evidenceKey as string | undefined;
    return { ...scalar, members: {
      anchors: members.filter(m => m.role === 'anchor').map(m => m.evidenceKey as string),
      health: members.filter(m => m.role === 'health').map(m => m.evidenceKey as string),
      attempts: members.filter(m => m.role === 'attempt').map(m => m.evidenceKey as string),
      ...(recovery ? { recovery } : {}),
    }, mergedFrom: scalar.retired ? [] : merged.map(m => m.child as string) };
  }
  it.each(Object.entries(cases))('%s has every reference revision, key, absorber and finalization point after restart', async (name, scenario) => {
    const items = [...scenario.input.items as EvidenceItem[]].sort((a, b) => a.ingestSeq - b.ingestSeq);
    const groupId = causeDigest(['replay', name]), generation = items[items.length - 1].ingestSeq;
    await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').insertOne({ _id: groupId, orgId: ctx.orgId,
      accountId: 'account', resourceId: '/fixture', identity: scenario.input.identity, generation, projectedGeneration: 0, pending: true, receivedAt: new Date() });
    await orgs.for(ctx.orgId).collection<CapturedCause>('stop_evidence').insertMany(items.map(item => ({
      _id: causeDigest([groupId, item.evidenceKey]), orgId: ctx.orgId, accountId: 'account', resourceId: '/fixture', groupId,
      sourceId: 'fixture', digest: causeDigest(item), ingestSeq: item.ingestSeq, bindingVersion: 0, receivedAt: new Date(item.ingestedAt), item,
    })));
    let lease = (await input.claim(ctx, groupId, 'worker'))!;
    let source = await input.begin(ctx, lease, scenario.policy);
    while (source.phase !== 'input-ready') { await input.renew(ctx, lease); source = await input.next(ctx, lease); }
    // Pin the candidate's recorded clock in this fixture; production begin() uses Mongo lease time.
    await orgs.for(ctx.orgId).collection<ProjectionInputJob>('stop_jobs').updateOne({ _id: source._id }, { $set: { asOf: new Date(scenario.asOf) } });
    const makeRunner = () => new PagedStopReplay(orgs, input, new PagedStopStructure(orgs, input), new PagedStopLineage(orgs, input));
    let replay = makeRunner(), tookOver = false, head;
    let injected = false, concurrent = false;
    const original = orgs.for.bind(orgs);
    const fault = name === 'successiveMergeSplit' ? jest.spyOn(orgs, 'for').mockImplementation(orgId => {
      const tenant = original(orgId), collection = tenant.collection.bind(tenant);
      return Object.assign(Object.create(tenant), { collection: (name: Parameters<typeof collection>[0]) => {
        const c = collection(name);
        if (name !== 'stop_revisions') return c;
        return Object.assign(Object.create(c), { insertOne: async (...args: Parameters<typeof c.insertOne>) => {
          const result = await c.insertOne(...args);
          if (!injected) { injected = true; throw Error('crash after revision insert'); }
          return result;
        } });
      } });
    }) : undefined;
    try {
      for (let step = 0; step < 2000; step++) {
        await input.renew(ctx, lease);
        try {
          if (name === 'equalArrivalTimes' && step % 10 === 0) {
            const heads = await Promise.all([replay.advance(ctx, lease), makeRunner().advance(ctx, lease)]);
            head = heads[0]; concurrent = true;
          } else head = await replay.advance(ctx, lease);
        } catch (error) {
          if (name !== 'successiveMergeSplit' || !injected || !(error instanceof Error) || error.message !== 'crash after revision insert') throw error;
          fault?.mockRestore(); replay = makeRunner(); continue;
        }
        if (step % 7 === 0) replay = makeRunner();
        if (!tookOver && head.phase === 'lineage' && head.current) {
          const candidate = await orgs.for(ctx.orgId).collection<Document & { _id: string }>('stop_lineage_jobs').findOne({ _id: head.current.structureId });
          if (candidate && candidate.phase !== 'edges' && candidate.phase !== 'lineage-ready') {
            if (name === 'returnWithPoint') {
              await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: groupId }, { $set: { leaseUntil: new Date(0) } });
              await expect(replay.advance(ctx, lease)).rejects.toThrow('expired');
            } else await input.release(ctx, lease);
            lease = (await new ProjectionInputStore(orgs, mongo).claim(ctx, groupId, 'takeover'))!;
            tookOver = true; replay = makeRunner();
          }
        }
        if (head.phase === 'replay-ready') break;
      }
      expect(head?.phase).toBe('replay-ready'); expect(tookOver).toBe(true);
      if (name === 'successiveMergeSplit') expect(injected).toBe(true);
      if (name === 'equalArrivalTimes') expect(concurrent).toBe(true);
      const expected = deriveStops(scenario.input, scenario.policy, scenario.asOf);
      if (isDeriveError(expected)) throw Error('Oracle failed');
      const due = expected.stops.filter(s => !s.retired && s.nextTimerAt).map(s => s.nextTimerAt!).sort()[0];
      expect(head?.nextDueAt?.toISOString() ?? null).toBe(due ?? null);
      const records = await orgs.for(ctx.orgId).collection<StopKeyRecord>('stop_key_records').find({ epoch: source._id }).toArray();
      expect(records.map(r => r.key).sort()).toEqual(expected.stops.map(s => s.episodeKey).sort());
      for (const record of records) {
        const revisions = await orgs.for(ctx.orgId).collection<Document & { snapshot: PagedStopSnapshot }>('stop_revisions').find({ epoch: source._id, key: record.key }).sort({ seq: 1 }).toArray();
        const actual = [];
        for (const revision of revisions) actual.push({ seq: revision.seq, at: (revision.at as Date).toISOString(), cause: revision.cause,
          ...(revision.byIngestSeq !== undefined ? { byIngestSeq: revision.byIngestSeq } : {}), snapshot: await expand(revision.snapshot) });
        expect(actual).toEqual(expected.stops.find(s => s.episodeKey === record.key)!.revisions);
      }
      const pending = await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: groupId });
      expect(pending?.pending).toBe(true); expect(pending?.projectedGeneration).toBe(0);
    } finally { fault?.mockRestore(); await input.release(ctx, lease); }
  }, 60000);
});
