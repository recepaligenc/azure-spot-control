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
import { DurableCauseStore, type CapturedCause, type CauseGroup } from '../src/mt-events/stop-runtime/evidence-store';
import { StopRebindStore } from '../src/mt-events/stop-runtime/rebind-store';
import type { EvidenceAssignment, AssignmentTransfer } from '../src/mt-events/stop-runtime/assignment-types';
import { ProjectionInputStore } from '../src/mt-events/stop-runtime/projection-input';
import { PagedStopReplay } from '../src/mt-events/stop-runtime/paged-replay';
import { PagedStopStructure } from '../src/mt-events/stop-runtime/paged-structure';
import { PagedStopLineage } from '../src/mt-events/stop-runtime/paged-lineage';
import { StopPublicationStore } from '../src/mt-events/stop-runtime/publication-store';
import { causeDigest } from '../src/mt-events/stop-runtime/normalization';
import { assertMongoIfRequired } from './mongo-guard';

const path = '/subscriptions/shared/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
const resourceId = path.toLowerCase();
const at = (second: number) => new Date(Date.UTC(2026, 10, 3, 10, 0, second));
const obs = (id: string, vmId: string, second: number, ownership: 'owned' | 'mismatch' | 'unknown' = 'owned') => ({
  observationId: id, accountId: 'account', resourceId: path, vmId, at: at(second), ownership, priority: 'spot' as const,
});
const event = (id: string, second = 21) => ({ accountId: 'account', resourceId: path, sourceId: 'endpoint', providerEventId: id,
  facts: { kind: 'operation' as const, occurredAt: at(second).toISOString(),
    operation: { verb: 'deallocate' as const, status: 'Succeeded' as const, caller: 'absent' as const } } });

describe('Bounded history rebind — immutable facts and atomic single-current assignment, real Mongo', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, causes: DurableCauseStore, rebinder: StopRebindStore, input: ProjectionInputStore;
  let n = 0;
  const context = (): OrgContext => { const orgId = 'rebind' + (++n); return { orgId, userId: 'trusted-fixture', role: 'org-admin', subtreeIds: [orgId] }; };
  const current = (ctx: OrgContext, id: string) => store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments').findOne({ _id: id });
  const group = (ctx: OrgContext, id: string) => store.for(ctx.orgId).collection<CauseGroup>('stop_groups').findOne({ _id: id });
  const original = (ctx: OrgContext, id: string) => store.for(ctx.orgId).collection<CapturedCause>('stop_evidence').findOne({ _id: id });
  const head = (ctx: OrgContext) => store.for(ctx.orgId).collection('stop_resource_heads').findOne({ _id: causeDigest(['account', resourceId]) } as never);
  const receipts = (ctx: OrgContext) => store.for(ctx.orgId).collection<AssignmentTransfer>('stop_transfers');
  async function finish(ctx: OrgContext, instance = rebinder) {
    for (let i = 0; i < 20; i++) {
      const r = await instance.step(ctx, 'account', path);
      if (r.outcome === 'complete' || r.outcome === 'idle') return r;
    }
    throw new Error('Bounded fixture did not finish');
  }
  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw new Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = app.get(OrgStore); causes = new DurableCauseStore(store, mongo);
    rebinder = new StopRebindStore(store, mongo, causes); input = new ProjectionInputStore(store, mongo);
  }, 60000);
  afterAll(async () => { await app?.close(); });

  it('initial assignment shares capture transaction; aborted capture leaves neither facts nor pointer', async () => {
    const ctx = context(); await causes.observe(ctx, obs('initial', 'vm-a', 0));
    let id = '';
    await expect(mongo.withTransaction(async tx => {
      const captured = await causes.capture(ctx, event('abort'), tx); id = captured.event._id;
      expect(await store.for(ctx.orgId).collection('stop_assignments').findOne({ _id: id } as never, { session: tx })).not.toBeNull();
      throw new Error('capture abort');
    })).rejects.toThrow('capture abort');
    expect(await original(ctx, id)).toBeNull(); expect(await current(ctx, id)).toBeNull();
    const captured = await causes.capture(ctx, event('abort'));
    expect(await current(ctx, id)).toMatchObject({ groupId: captured.event.groupId, version: 0, bindingVersion: 1, identity: { status: 'bound', vmId: 'vm-a' } });
  });

  it('late admissible history binds the same evidence identity once, without changing original facts/arrival', async () => {
    const ctx = context(), captured = (await causes.capture(ctx, event('late'))).event;
    await causes.observe(ctx, obs('late-proof', 'vm-a', 0));
    const result = await finish(ctx);
    expect(result).toMatchObject({ outcome: 'complete', job: { scanned: 1, transfers: 1 } });
    const assignment = (await current(ctx, captured._id))!;
    expect(assignment).toMatchObject({ version: 1, bindingVersion: 1, identity: { status: 'bound', vmId: 'vm-a' } });
    expect(assignment.groupId).not.toBe(captured.groupId); expect(await original(ctx, captured._id)).toEqual(captured);
    expect(await receipts(ctx).countDocuments({})).toBe(1);
    expect(await receipts(ctx).findOne({})).toMatchObject({ evidenceId: captured._id, fromGeneration: 2, toGeneration: 1, state: 'pending', from: { groupId: captured.groupId }, to: { groupId: assignment.groupId } });
    expect((await head(ctx))?.rebindPending).toBe(false);
    expect(await input.claim(ctx, captured.groupId, 'worker')).toBeNull(); expect(await input.claim(ctx, assignment.groupId, 'worker')).toBeNull();
    expect(await finish(ctx, new StopRebindStore(store, mongo, causes))).toEqual({ outcome: 'idle' });
    expect((await causes.capture(ctx, event('late'))).event).toEqual(captured);
    expect(await receipts(ctx).countDocuments({})).toBe(1);
  });

  it('already-bound replacement blocks stale projection immediately, then fences both generations', async () => {
    const ctx = context(); await causes.observe(ctx, obs('initial', 'vm-old', 0));
    const captured = (await causes.capture(ctx, event('replaced'))).event;
    const lease = (await input.claim(ctx, captured.groupId, 'old-worker'))!; await input.begin(ctx, lease);
    await causes.observe(ctx, obs('replacement', 'vm-new', 20));
    await expect(input.next(ctx, lease)).rejects.toThrow('History rebind must finish before projection');
    await finish(ctx);
    const assignment = (await current(ctx, captured._id))!;
    expect(assignment.identity).toEqual({ status: 'bound', vmId: 'vm-new' });
    expect(await group(ctx, captured.groupId)).toMatchObject({ generation: 2, pending: true, transferPending: true });
    expect(await group(ctx, assignment.groupId)).toMatchObject({ generation: 1, pending: true, transferPending: true });
    await expect(new StopPublicationStore(store, input).install(ctx, lease)).rejects.toThrow();
    expect(await original(ctx, captured._id)).toEqual(captured);
  });

  it('ownership changes in one incarnation invalidate the same group exactly once', async () => {
    const ctx = context(); await causes.observe(ctx, obs('owned', 'vm-a', 0));
    const captured = (await causes.capture(ctx, event('mismatch'))).event;
    await causes.observe(ctx, obs('mismatch', 'vm-a', 20, 'mismatch')); await finish(ctx);
    expect(await current(ctx, captured._id)).toMatchObject({ groupId: captured.groupId, ownership: 'mismatch', version: 1 });
    expect(await group(ctx, captured.groupId)).toMatchObject({ generation: 2, transferPending: true });
    expect(await receipts(ctx).findOne({})).toMatchObject({ fromGeneration: 2, toGeneration: 2 });
    expect((await original(ctx, captured._id))?.item.ownership).toBe('owned');
  });

  it('same-instant conflicting histories retract the old binding into explicit unresolved identity', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const captured = (await causes.capture(ctx, event('ambiguous'))).event;
    await causes.observe(ctx, obs('two', 'vm-b', 0)); await finish(ctx);
    expect(await current(ctx, captured._id)).toMatchObject({ identity: { status: 'unresolved', reason: 'ambiguous-history' }, ownership: 'unknown', priority: null });
    expect(await original(ctx, captured._id)).toEqual(captured);
  });

  it('an old worker cannot fabricate the unknown beginning of an incarnation', async () => {
    const ctx = context(); await causes.observe(ctx, obs('first', 'vm-a', 20)); const captured = (await causes.capture(ctx, event('unknown-start', 10))).event;
    expect(await causes.observe(ctx, obs('stale', 'vm-a', 0))).toBe('stale'); await finish(ctx);
    expect(await current(ctx, captured._id)).toMatchObject({ identity: { status: 'unresolved', reason: 'no-incarnation-proof' }, bindingVersion: 2, version: 0 });
    expect(await receipts(ctx).countDocuments({})).toBe(0);
  });

  it('unchanged proof advances its checked history version without inventing a transfer or invalidating a publication', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const captured = (await causes.capture(ctx, event('unchanged', 10))).event;
    await store.for(ctx.orgId).collection('stop_groups').updateOne({ _id: captured.groupId } as never, { $set: { pending: false, projectedGeneration: 1 } });
    await causes.observe(ctx, obs('two', 'vm-a', 20)); await finish(ctx);
    expect(await current(ctx, captured._id)).toMatchObject({ bindingVersion: 2, version: 0 });
    expect(await group(ctx, captured.groupId)).toMatchObject({ generation: 1, projectedGeneration: 1, pending: false });
    expect(await receipts(ctx).countDocuments({})).toBe(0);
  });

  it('a crash after tentative transfer rolls back pointer, receipt, both groups and checkpoint together', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const captured = (await causes.capture(ctx, event('rollback'))).event;
    await causes.observe(ctx, obs('two', 'vm-b', 20));
    await expect(mongo.withTransaction(async tx => { await rebinder.step(ctx, 'account', path, tx); throw new Error('crash after pointer'); })).rejects.toThrow('crash after pointer');
    expect(await current(ctx, captured._id)).toMatchObject({ groupId: captured.groupId, version: 0, bindingVersion: 1 });
    expect(await group(ctx, captured.groupId)).toMatchObject({ generation: 1 });
    expect(await receipts(ctx).countDocuments({})).toBe(0); expect(await store.for(ctx.orgId).collection('stop_rebind_jobs').countDocuments({})).toBe(0);
    expect((await head(ctx))?.rebindPending).toBe(true);
    await finish(ctx); expect(await receipts(ctx).countDocuments({})).toBe(1);
  });

  it('concurrent rebind workers do not copy the evidence or append duplicate transfer obligations', async () => {
    const ctx = context(), captured = (await causes.capture(ctx, event('concurrent'))).event;
    await causes.observe(ctx, obs('one', 'vm-a', 0));
    await Promise.all(Array.from({ length: 4 }, () => new StopRebindStore(store, mongo, causes).step(ctx, 'account', path)));
    await finish(ctx); expect(await receipts(ctx).countDocuments({})).toBe(1);
    expect(await store.for(ctx.orgId).collection('stop_evidence').countDocuments({})).toBe(1);
    expect(await current(ctx, captured._id)).toMatchObject({ version: 1 });
  });

  it('history writes and a real prepared publication cannot acknowledge away a concurrent transfer', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const captured = (await causes.capture(ctx, event('publication-race'))).event;
    const lease = (await input.claim(ctx, captured.groupId, 'publisher'))!;
    let job = await input.begin(ctx, lease);
    while (job.phase !== 'input-ready') { await input.renew(ctx, lease); job = await input.next(ctx, lease); }
    const replay = new PagedStopReplay(store, input, new PagedStopStructure(store, input), new PagedStopLineage(store, input));
    let ready = false;
    for (let step = 0; step < 100; step++) {
      await input.renew(ctx, lease);
      if ((await replay.advance(ctx, lease)).phase === 'replay-ready') { ready = true; break; }
    }
    expect(ready).toBe(true);
    const publisher = new StopPublicationStore(store, input);
    for (let step = 0; step < 10; step++) {
      await input.renew(ctx, lease);
      if ((await publisher.stage(ctx, lease)).phase === 'ready') break;
    }
    const results = await Promise.allSettled([
      publisher.install(ctx, lease),
      (async () => { await causes.observe(ctx, obs('two', 'vm-b', 20)); await finish(ctx); })(),
    ]);
    expect(results[1].status).toBe('fulfilled');
    expect(await group(ctx, captured.groupId)).toMatchObject({ generation: 2, pending: true, transferPending: true });
    const assignment = (await current(ctx, captured._id))!;
    expect(assignment.identity).toEqual({ status: 'bound', vmId: 'vm-b' });
    expect(await input.claim(ctx, assignment.groupId, 'destination')).toBeNull();
    const publications = await store.for(ctx.orgId).collection('stop_publications').find({ groupId: captured.groupId }).toArray();
    expect(publications.length).toBeLessThanOrEqual(1);
    if (results[0].status === 'fulfilled') {
      expect(publications).toHaveLength(1);
      expect((await group(ctx, captured.groupId))?.projectedGeneration).toBe(1);
      // A lost old install acknowledgment may be read again; it cannot clear the new pending generation.
      await publisher.install(ctx, lease);
      expect(await group(ctx, captured.groupId)).toMatchObject({ generation: 2, pending: true });
    } else expect(String(results[0].reason)).toMatch(/History rebind|Projection lease/);
  }, 120000); // Cold tenant indexes plus multi-stage replay; internal replay/page bounds still apply.

  it('concurrent capture, newer history and rebind leave every current pointer at the newest proof', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const originalEvent = (await causes.capture(ctx, event('race-old', 31))).event;
    await causes.observe(ctx, obs('two', 'vm-b', 20));
    const [captured] = await Promise.all([
      causes.capture(ctx, event('race-new', 31)),
      rebinder.step(ctx, 'account', path),
      causes.observe(ctx, obs('three', 'vm-c', 30)),
    ]);
    await finish(ctx);
    for (const id of [originalEvent._id, captured.event._id]) {
      expect(await current(ctx, id)).toMatchObject({ identity: { status: 'bound', vmId: 'vm-c' }, bindingVersion: 3 });
    }
    expect(await original(ctx, originalEvent._id)).toEqual(originalEvent);
    expect(await store.for(ctx.orgId).collection('stop_assignments').countDocuments({})).toBe(2);
    expect((await head(ctx))?.rebindPending).toBe(false);
  });

  it('priority corrections preserve immutable source facts and invalidate the same incarnation', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const captured = (await causes.capture(ctx, event('priority'))).event;
    await causes.observe(ctx, { ...obs('two', 'vm-a', 20), priority: 'regular' }); await finish(ctx);
    expect(await current(ctx, captured._id)).toMatchObject({ groupId: captured.groupId, priority: 'regular', version: 1 });
    expect((await original(ctx, captured._id))?.item.priority).toBe('spot');
    expect(await group(ctx, captured.groupId)).toMatchObject({ generation: 2, transferPending: true });
  });

  it('a missing new-schema pointer is visible corruption, never a resurrection of its initial binding', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const captured = (await causes.capture(ctx, event('missing'))).event;
    await store.for(ctx.orgId).collection('stop_assignments').deleteOne({ _id: captured._id } as never);
    await causes.observe(ctx, obs('two', 'vm-b', 20));
    await expect(rebinder.step(ctx, 'account', path)).rejects.toThrow('Missing current evidence assignment');
    expect((await head(ctx))?.rebindPending).toBe(true); expect(await receipts(ctx).countDocuments({})).toBe(0);
  });

  it('adopts an old-schema initial pointer once, preserving immutable facts', async () => {
    const ctx = context(); await causes.observe(ctx, obs('one', 'vm-a', 0)); const captured = (await causes.capture(ctx, event('legacy'))).event;
    await store.for(ctx.orgId).collection('stop_assignments').deleteOne({ _id: captured._id } as never);
    await store.for(ctx.orgId).collection('stop_evidence').updateOne({ _id: captured._id } as never, { $unset: { assignmentSchema: '' } });
    const before = await original(ctx, captured._id); await causes.observe(ctx, obs('two', 'vm-b', 20)); await finish(ctx);
    expect(await current(ctx, captured._id)).toMatchObject({ version: 1, identity: { status: 'bound', vmId: 'vm-b' } });
    expect(await original(ctx, captured._id)).toEqual(before);
  });

  it('the same account/resource/event in a foreign tenant cannot be rebound through this tenant', async () => {
    const a = context(), b = context(); const own = (await causes.capture(a, event('shared'))).event, other = (await causes.capture(b, event('shared'))).event;
    expect(other._id).toBe(own._id); await causes.observe(a, obs('one', 'vm-a', 0)); await finish(a);
    expect((await current(a, own._id))?.identity.status).toBe('bound'); expect((await current(b, other._id))?.identity.status).toBe('unresolved');
    expect(await receipts(b).countDocuments({})).toBe(0);
  }, 120000); // Cold tenant indexes plus multi-stage replay; internal replay/page bounds still apply.

  it('generation exhaustion aborts the whole transfer and retains discoverable history work', async () => {
    const ctx = context(), captured = (await causes.capture(ctx, event('exhausted'))).event; await causes.observe(ctx, obs('one', 'vm-a', 0));
    await store.for(ctx.orgId).collection('stop_groups').updateOne({ _id: captured.groupId } as never, { $set: { generation: Number.MAX_SAFE_INTEGER } });
    await expect(rebinder.step(ctx, 'account', path)).rejects.toThrow('Transfer generation unavailable');
    expect(await current(ctx, captured._id)).toMatchObject({ version: 0, groupId: captured.groupId });
    expect(await receipts(ctx).countDocuments({})).toBe(0); expect((await head(ctx))?.rebindPending).toBe(true);
  });

  it('resumes bounded pages, resets on newer history, and does not miss fresh captures before the old cursor', async () => {
    const ctx = context(); await causes.observe(ctx, obs('old', 'vm-old', 0));
    const captures: CapturedCause[] = [];
    for (let i = 0; i < 65; i++) captures.push((await causes.capture(ctx, event('batch-' + i))).event);
    await causes.observe(ctx, obs('new', 'vm-new', 20)); const first = await rebinder.step(ctx, 'account', path);
    expect(first).toMatchObject({ outcome: 'progress', job: { scanned: 32, transfers: 32 } });
    if (first.outcome === 'idle') throw new Error('Expected checkpoint');
    let fresh = 'fresh-0';
    for (let i = 0; causeDigest(['account', 'endpoint', fresh, 'operation']) >= first.job.cursor!; i++) fresh = 'fresh-' + (i + 1);
    const inserted = (await causes.capture(ctx, event(fresh))).event;
    expect(inserted._id < first.job.cursor!).toBe(true); expect((await current(ctx, inserted._id))?.bindingVersion).toBe(2);
    await causes.observe(ctx, obs('conflict', 'vm-third', 20));
    const restarted = new StopRebindStore(store, mongo, causes); const result = await finish(ctx, restarted);
    expect(result).toMatchObject({ outcome: 'complete', job: { historyVersion: 3, scanned: 66 } });
    const assignments = await store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments').find({}).toArray();
    expect(assignments).toHaveLength(66); expect(assignments.every(a => a.bindingVersion === 3 && a.identity.status === 'unresolved')).toBe(true);
    expect(await original(ctx, captures[0]._id)).toEqual(captures[0]);
    expect((await head(ctx))?.rebindPending).toBe(false);
  }, 120000);
  it('transfer candidates retract original membership and project corrected bindings without rewriting arrival facts', async () => {
    const ctx = context();
    const captured = (await causes.capture(ctx, event('transfer-input'))).event;
    await causes.observe(ctx, obs('bind', 'vm-a', 0)); await finish(ctx);
    const assignment = (await current(ctx, captured._id))!;
    const oldLease = (await input.claimTransfer(ctx, captured.groupId, 'transfer-old'))!;
    expect(oldLease.transfer).toBe(true);
    await input.begin(ctx, oldLease);
    expect(await input.next(ctx, oldLease)).toMatchObject({ phase: 'input-ready', items: 0 });
    const lease = (await input.claimTransfer(ctx, assignment.groupId, 'transfer-new'))!;
    await input.begin(ctx, lease);
    expect(await input.next(ctx, lease)).toMatchObject({ items: 1, pages: 1, transfer: true });
    expect(await input.next(ctx, lease)).toMatchObject({ phase: 'input-ready', items: 1 });
    const page = await store.for(ctx.orgId).collection('stop_input_pages').findOne({ groupId: assignment.groupId });
    expect(page?.evidence).toEqual([{ _id: captured._id, digest: captured.digest, ingestSeq: 1,
      item: { ...captured.item, ingestSeq: 1, ownership: 'owned', priority: 'spot' } }]);
    expect(await original(ctx, captured._id)).toEqual(captured);
    expect(await receipts(ctx).findOne({})).toMatchObject({ state: 'pending' });
    expect((await group(ctx, assignment.groupId))?.transferPending).toBe(true);
    await expect(new StopPublicationStore(store, input).install(ctx, lease)).rejects.toThrow('coordinated');
    await input.release(ctx, oldLease); await input.release(ctx, lease);
  });

  it('transfer input refuses while a newer history scan is unfinished, then resumes after rebind', async () => {
    const ctx = context(), captured = (await causes.capture(ctx, event('input-fence'))).event;
    await causes.observe(ctx, obs('one', 'vm-a', 0)); await finish(ctx);
    const assignment = (await current(ctx, captured._id))!;
    const lease = (await input.claimTransfer(ctx, assignment.groupId, 'transfer'))!;
    await causes.observe(ctx, obs('two', 'vm-b', 20));
    await expect(input.begin(ctx, lease)).rejects.toThrow('rebind must finish');
    await finish(ctx);
    await expect(input.begin(ctx, lease)).rejects.toThrow('superseded');
    await input.release(ctx, lease);
  });

  it('assignment arrival corruption refuses rebind rather than manufacturing new arrival order', async () => {
    const ctx = context(), captured = (await causes.capture(ctx, event('arrival-corrupt'))).event;
    await store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments').updateOne({ _id: captured._id },
      { $set: { arrivalSeq: 9000 } });
    await causes.observe(ctx, obs('one', 'vm-a', 0));
    await expect(rebinder.step(ctx, 'account', path)).rejects.toThrow('arrival identity changed');
    expect(await receipts(ctx).countDocuments({})).toBe(0);
  });

  it('legacy assignment arrival migration is atomic with rebind and retains original tokens', async () => {
    const ctx = context(), captured = (await causes.capture(ctx, event('arrival-legacy'))).event;
    await store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments').updateOne({ _id: captured._id },
      { $unset: { arrivalAt: '', arrivalGroup: '', arrivalSeq: '' } });
    await causes.observe(ctx, obs('one', 'vm-a', 0)); await finish(ctx);
    expect(await current(ctx, captured._id)).toMatchObject({ arrivalAt: captured.receivedAt,
      arrivalGroup: captured.groupId, arrivalSeq: captured.ingestSeq });
    expect(await original(ctx, captured._id)).toEqual(captured);
  });

  it('multiple original groups with colliding sequences receive stable local replay ordinals after transfer', async () => {
    const ctx = context();
    const first = (await causes.capture(ctx, event('arrival-one'))).event;
    const second = (await causes.capture(ctx, event('arrival-two'))).event;
    expect(first.ingestSeq).toBe(second.ingestSeq);
    await causes.observe(ctx, obs('one', 'vm-a', 0)); await finish(ctx);
    const assignment = (await current(ctx, first._id))!;
    const lease = (await input.claimTransfer(ctx, assignment.groupId, 'transfer'))!;
    await input.begin(ctx, lease); await input.next(ctx, lease); await input.next(ctx, lease);
    const page = await store.for(ctx.orgId).collection('stop_input_pages').findOne({ groupId: assignment.groupId });
    expect(page?.evidence.map((e: { ingestSeq: number }) => e.ingestSeq)).toEqual([1, 2]);
    expect(page?.evidence.map((e: { item: { ingestSeq: number } }) => e.item.ingestSeq)).toEqual([1, 2]);
    const expected = [first, second].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() ||
      a.groupId.localeCompare(b.groupId) || a.ingestSeq - b.ingestSeq || a._id.localeCompare(b._id));
    expect(page?.evidence.map((e: { _id: string }) => e._id)).toEqual(expected.map(e => e._id));
    const replay = new PagedStopReplay(store, input, new PagedStopStructure(store, input), new PagedStopLineage(store, input));
    let ready = false;
    for (let step = 0; step < 200; step++) {
      await input.renew(ctx, lease);
      if ((await replay.advance(ctx, lease)).phase === 'replay-ready') { ready = true; break; }
    }
    expect(ready).toBe(true);
    expect(await original(ctx, first._id)).toEqual(first); expect(await original(ctx, second._id)).toEqual(second);
    await input.release(ctx, lease);
  }, 120000); // Cold tenant indexes plus multi-stage replay; internal replay/page bounds still apply.

  it('transfer input resumes 129 current assignments across bounded pages and lease takeover', async () => {
    const ctx = context(); await causes.observe(ctx, obs('old', 'vm-old', 0));
    const originals: CapturedCause[] = [];
    for (let i = 0; i < 129; i++) originals.push((await causes.capture(ctx, event('paged-input-' + i))).event);
    await causes.observe(ctx, obs('new', 'vm-new', 20)); await finish(ctx);
    const assignment = (await current(ctx, originals[0]._id))!;
    const first = (await input.claimTransfer(ctx, assignment.groupId, 'first-page'))!;
    await input.begin(ctx, first);
    expect(await input.next(ctx, first)).toMatchObject({ pages: 1, items: 128, phase: 'capturing' });
    await input.release(ctx, first);
    const second = (await input.claimTransfer(ctx, assignment.groupId, 'second-page'))!;
    const resumed = new ProjectionInputStore(store, mongo);
    expect(await resumed.begin(ctx, second)).toMatchObject({ pages: 1, items: 128 });
    await expect(input.next(ctx, first)).rejects.toThrow('superseded');
    expect(await resumed.next(ctx, second)).toMatchObject({ pages: 2, items: 129 });
    expect(await resumed.next(ctx, second)).toMatchObject({ phase: 'input-ready', pages: 2, items: 129 });
    const pages = await store.for(ctx.orgId).collection('stop_input_pages').find({ groupId: assignment.groupId }).sort({ page: 1 }).toArray();
    expect(pages.map(p => p.evidence.length)).toEqual([128, 1]);
    expect(pages.flatMap(p => p.evidence.map((e: { ingestSeq: number }) => e.ingestSeq))).toEqual(Array.from({ length: 129 }, (_, i) => i + 1));
    expect(new Set(pages.flatMap(p => p.evidence.map((e: { _id: string }) => e._id))).size).toBe(129);
    expect(await original(ctx, originals[0]._id)).toEqual(originals[0]);
    await resumed.release(ctx, second);
  }, 120000); // Cold tenant indexes plus multi-stage replay; internal replay/page bounds still apply.

  it('assigned evidence scope corruption fails before writing any transfer input page', async () => {
    const ctx = context(), captured = (await causes.capture(ctx, event('scope-corrupt'))).event;
    await causes.observe(ctx, obs('one', 'vm-a', 0)); await finish(ctx);
    const assignment = (await current(ctx, captured._id))!;
    await store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments').updateOne({ _id: captured._id },
      { $set: { accountId: 'foreign' } });
    const lease = (await input.claimTransfer(ctx, assignment.groupId, 'transfer'))!;
    await input.begin(ctx, lease);
    await expect(input.next(ctx, lease)).rejects.toThrow('scope/identity changed');
    expect(await store.for(ctx.orgId).collection('stop_input_pages').countDocuments({ groupId: assignment.groupId })).toBe(0);
    await input.release(ctx, lease);
  });

});
