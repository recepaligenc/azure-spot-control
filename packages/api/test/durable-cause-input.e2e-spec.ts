process.env.COST_SNAPSHOT_DISABLED = '1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BSON } from 'mongodb';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore, type CapturedCause, type CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { ProjectionInputStore, type ProjectionInputPage } from '../src/mt-events/stop-runtime/projection-input';
import { causeDigest, defaultPolicy } from '../src/mt-events/stop-runtime/normalization';
import { assertMongoIfRequired } from './mongo-guard';

const ctx: OrgContext = { userId: 'input-test', orgId: 'inputorg', role: 'org-admin', subtreeIds: ['inputorg'] };
const foreign = { ...ctx, orgId: 'inputforeign', subtreeIds: ['inputforeign'] };
const path = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/b';
const at = new Date('2026-11-03T10:00:00.000Z');
const event = (id: string) => ({ accountId: 'account', resourceId: path, sourceId: 'source', providerEventId: id,
  facts: { kind: 'worker' as const, occurredAt: at.toISOString(), worker: { transition: 'running->down' as const } } });

describe('Durable projection input — real Mongo lease fences and bounded restartable pages; not classification', () => {
  let app: INestApplication, mongo: MongoService, orgs: OrgStore, causes: DurableCauseStore, input: ProjectionInputStore;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    orgs = app.get(OrgStore); causes = new DurableCauseStore(orgs, mongo); input = new ProjectionInputStore(orgs, mongo);
    await causes.observe(ctx, { observationId: 'first', accountId: 'account', resourceId: path,
      vmId: 'vm', at: new Date(at.getTime() - 1), ownership: 'owned', priority: 'spot' });
  }, 60000);
  afterAll(async () => { await app?.close(); });
  it('concurrent claim has one winner; a foreign org cannot claim that group', async () => {
    const { event: saved } = await causes.capture(ctx, event('one'));
    const claims = await Promise.all(['one', 'two', 'three'].map(owner => input.claim(ctx, saved.groupId, owner)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await input.claim(foreign, saved.groupId, 'foreign')).toBeNull();
    await input.release(ctx, claims.find(c => c !== null)!);
  });
  it('generation arrival invalidates an old lease without clearing new pending work', async () => {
    const { event: saved } = await causes.capture(ctx, event('second'));
    const lease = (await input.claim(ctx, saved.groupId, 'old'))!;
    await input.begin(ctx, lease);
    await causes.capture(ctx, event('new-arrival'));
    await expect(input.next(ctx, lease)).rejects.toThrow('superseded');
    await expect(input.renew(ctx, lease)).rejects.toThrow('superseded');
    await input.release(ctx, lease);
    const next = (await input.claim(ctx, saved.groupId, 'new'))!;
    expect(next.generation).toBeGreaterThan(lease.generation);
    const group = await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: saved.groupId });
    expect(group?.pending).toBe(true); expect(group?.projectedGeneration).toBe(0);
    await input.release(ctx, next);
  });
  it('expired lease cannot write; takeover resumes an identical recorded policy/asOf/input digest', async () => {
    const { event: saved } = await causes.capture(ctx, event('restart'));
    const first = (await input.claim(ctx, saved.groupId, 'crashed'))!;
    const job = await input.begin(ctx, first); const page = await input.next(ctx, first);
    await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: saved.groupId }, { $set: { leaseUntil: new Date(0) } });
    await expect(input.next(ctx, first)).rejects.toThrow('expired');
    const restarted = new ProjectionInputStore(orgs, mongo);
    const lease = (await restarted.claim(ctx, saved.groupId, 'takeover'))!;
    expect(lease.fence).toBeGreaterThan(first.fence);
    await input.release(ctx, first); // Must not release the new worker's lease.
    expect(await input.claim(ctx, saved.groupId, 'third')).toBeNull();
    const continued = await restarted.begin(ctx, lease);
    expect(continued.asOf).toEqual(job.asOf); expect(continued.digest).toBe(page.digest);
    const ready = await restarted.next(ctx, lease); expect(ready.phase).toBe('input-ready');
    expect(ready.pages).toBe(page.pages); expect(ready.items).toBe(page.items);
    await expect(restarted.begin(ctx, lease, { ...defaultPolicy(), policyVersion: 'changed' })).rejects.toThrow('recorded policy');
    await restarted.release(ctx, lease);
  });
  it('a failed transaction rolls back both page insertion and the durable cursor', async () => {
    const { event: saved } = await causes.capture(ctx, event('rollback'));
    const lease = (await input.claim(ctx, saved.groupId, 'rollback'))!; const job = await input.begin(ctx, lease);
    const original = orgs.for.bind(orgs); const pages = orgs.for(ctx.orgId).collection('stop_input_pages');
    const insert = pages.insertOne.bind(pages);
    const fault = jest.spyOn(orgs, 'for').mockImplementation(orgId => {
      const tenant = original(orgId), collection = tenant.collection.bind(tenant);
      return Object.assign(Object.create(tenant), { collection: (name: Parameters<typeof collection>[0]) => {
        const c = collection(name);
        if (name !== 'stop_input_pages') return c;
        return Object.assign(Object.create(c), { insertOne: async (...args: Parameters<typeof insert>) => {
          await insert(...args); throw Error('crash after page write');
        } });
      } });
    });
    try { await expect(input.next(ctx, lease)).rejects.toThrow('crash after page write'); } finally { fault.mockRestore(); }
    expect(await orgs.for(ctx.orgId).collection('stop_input_pages').countDocuments({ jobId: job._id })).toBe(0);
    const still = await input.begin(ctx, lease); expect(still.cursor).toBe(0); expect(still.pages).toBe(0);
    const retry = await input.next(ctx, lease); expect(retry.pages).toBe(1);
    await input.release(ctx, lease);
  });
  it('pages all 2001 captured inputs with bounded BSON; this proves input paging, not >2000-item classification', async () => {
    const { event: sample } = await causes.capture(ctx, { ...event('large'), accountId: 'large-account' });
    const groupId = sample.groupId;
    const rows = Array.from({ length: 2000 }, (_, i): CapturedCause => ({ ...sample,
      _id: causeDigest(['large-input', i]), ingestSeq: i + 2,
      item: { ...sample.item, evidenceKey: causeDigest(['large-input', i]), ingestSeq: i + 2 } }));
    // A fixture representing already committed capture, not a claim that adapters/projector are wired.
    await orgs.for(ctx.orgId).collection<CapturedCause>('stop_evidence').insertMany(rows);
    await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').updateOne({ _id: groupId }, { $set: { generation: 2001 } });
    let lease = (await input.claim(ctx, groupId, 'large-input'))!;
    let job = await input.begin(ctx, lease);
    for (let step = 0; step < 32 && job.phase !== 'input-ready'; step++) {
      await input.renew(ctx, lease); job = await input.next(ctx, lease);
      if (step === 4) { await input.release(ctx, lease); lease = (await new ProjectionInputStore(orgs, mongo).claim(ctx, groupId, 'restart-large'))!; }
    }
    expect(job.phase).toBe('input-ready'); expect(job.items).toBe(2001); expect(job.pages).toBe(16);
    const pages = await orgs.for(ctx.orgId).collection<ProjectionInputPage>('stop_input_pages').find({ jobId: job._id }).sort({ page: 1 }).toArray();
    expect(pages.flatMap(p => p.evidence).map(e => e.ingestSeq)).toEqual(Array.from({ length: 2001 }, (_, i) => i + 1));
    let digest = causeDigest([]);
    for (const page of pages) {
      expect(page.evidence.length).toBeLessThanOrEqual(128); expect(BSON.calculateObjectSize(page)).toBeLessThan(256 * 1024);
      expect(page.previousDigest).toBe(digest); digest = causeDigest([digest, page.evidence]); expect(page.digest).toBe(digest);
    }
    expect(job.digest).toBe(digest);
    const group = await orgs.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: groupId });
    expect(group?.pending).toBe(true); expect(group?.projectedGeneration).toBe(0); // Input readiness never publishes.
    await input.release(ctx, lease);
  }, 30000);
});
