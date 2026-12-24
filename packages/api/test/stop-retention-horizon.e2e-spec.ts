process.env.COST_SNAPSHOT_DISABLED = '1';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore, ExpiredCause } from '../src/mt-events/stop-runtime/evidence-store';
import { StopRuntimeWorker } from '../src/mt-events/stop-runtime/runtime-worker';
import { StopEffectWorker } from '../src/mt-events/stop-runtime/effect-worker';
import { StopRetentionReclaim } from '../src/mt-events/stop-runtime/retention-reclaim';
import { StopRetentionHorizon } from '../src/mt-events/stop-runtime/retention-horizon';
import { StopCauseReadStore } from '../src/mt-events/stop-runtime/read-store';
import { StopPolicyStore } from '../src/mt-events/stop-runtime/policy-store';
import { defaultPolicy, causeDigest } from '../src/mt-events/stop-runtime/normalization';
import { stopCauseNotice } from '../../contracts/src/stop-causes';
import { assertMongoIfRequired } from './mongo-guard';

// Separate fresh per-case schema setup from transactional behavior under parallel load.
// Runtime step limits and the published reader's whole-read capacity refusal stay unchanged.
jest.setTimeout(120000);

const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/horizon';
describe('Retention horizon — real Mongo cutover, immutable corrections, restart and temporal coverage', () => {
  let mongo: MongoService, store: OrgStore, causes: DurableCauseStore, horizons: StopRetentionHorizon, serial = 0;
  const context = (): OrgContext => { const orgId = 'horizon' + (++serial); return { orgId, userId: orgId, role: 'org-admin', subtreeIds: [orgId] }; };
  beforeAll(async () => {
    mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); causes = new DurableCauseStore(store, mongo); horizons = new StopRetentionHorizon(store, mongo);
  }, 60000);
  beforeEach(async () => {
    // Real full tenant indexes; keep cold-schema setup separately bounded from replay assertions.
    // context() still assigns a new tenant for every case; no prior case state is reused.
    await store.ensureProvisioned('horizon' + (serial + 1));
  }, 120000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });
  async function project(ctx: OrgContext) {
    for (let i = 0; i < 300; i++) {
      const pass = await new StopRuntimeWorker(store, mongo).drain(ctx, 'horizon-test', { maxSteps: 16, maxDurationMs: 10000 });
      if (pass.outcome === 'idle') return;
      expect(pass.outcome).toBe('budget-exhausted');
    }
    throw Error('Horizon projection did not finish');
  }
  async function effects(ctx: OrgContext, groupId: string) {
    for (let i = 0; i < 30; i++) {
      const result = await new StopEffectWorker(store, mongo).step(ctx, groupId, 'horizon-effect');
      if (result === 'idle') return;
      expect(result).toBe('applied');
    }
    throw Error('Horizon effects did not finish');
  }
  async function seed() {
    const ctx = context(), old = new Date(Date.now() - 91 * 86400000);
    await causes.observe(ctx, { observationId: 'owned', accountId: 'account', resourceId, vmId: 'vm-one',
      at: new Date(old.getTime() - 60000), ownership: 'owned', priority: 'spot' });
    const saved = await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'anchor',
      facts: { kind: 'worker', occurredAt: old.toISOString(), worker: { transition: 'running->down' } } });
    await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'health',
      facts: { kind: 'health', occurredAt: old.toISOString(), health: { reason: 'horizon-preemption', reasonType: null, summary: null } } });
    await store.for(ctx.orgId).collection('stop_evidence').updateMany({}, { $set: { receivedAt: old, 'item.ingestedAt': old.toISOString() } });
    await store.for(ctx.orgId).collection('stop_assignments').updateMany({}, { $set: { arrivalAt: old } });
    await project(ctx); await effects(ctx, saved.event.groupId);
    await new StopPolicyStore(store, mongo).apply(ctx, 'account', resourceId, 'confirmed', {
      ...defaultPolicy(), policyVersion: 'horizon-confirmed', allowList: [{ reason: 'horizon-preemption', confirmed: true }] });
    await project(ctx); await effects(ctx, saved.event.groupId);
    return { ctx, groupId: saved.event.groupId, old, evidenceId: saved.event._id };
  }
  it('replaces an expired confirmation with an immutable unresolved correction without inventing recovery', async () => {
    const h = await seed(), reader = new StopCauseReadStore(store, mongo);
    const before = await reader.page(h.ctx, h.groupId); expect(before.entries[0].classification).toBe('evicted');
    const originals = await store.for(h.ctx.orgId).collection('stop_evidence').find({}).toArray();
    expect(await horizons.begin(h.ctx, 'account', resourceId)).toBe('started');
    expect(await horizons.begin(h.ctx, 'account', resourceId)).toBe('pending');
    expect((await reader.page(h.ctx, h.groupId)).publicationId).toBe(before.publicationId);
    await project(h.ctx); await effects(h.ctx, h.groupId);
    const after = await reader.page(h.ctx, h.groupId);
    expect(after.replayable).toBe(false);
    expect(after.entries).toHaveLength(1);
    expect(after.entries[0]).toMatchObject({ classification: 'unresolved', retired: false, coverage: { status: 'limited', reason: 'retention-horizon' } });
    expect(after.entries[0].revisionId).not.toBe(before.entries[0].revisionId);
    expect(after.entries[0].recoveredAt).toBeUndefined();
    const row = (await store.for(h.ctx.orgId).collection('audit').find({ stopRevisionId: after.entries[0].revisionId }).next())!;
    expect(stopCauseNotice(row as never, 'box').text).toContain('retention horizon');
    expect(await store.for(h.ctx.orgId).collection('stop_evidence').find({}).toArray()).toEqual(originals);
    expect(await horizons.begin(h.ctx, 'account', resourceId)).toBe('idle');
    await effects(h.ctx, h.groupId);
    expect(await store.for(h.ctx.orgId).collection('audit').countDocuments({ stopRevisionId: after.entries[0].revisionId })).toBe(1);
  });
  it('resumes fanout after restart, increments generation once, and fences stale projection work', async () => {
    const h = await seed(), tenant = store.for(h.ctx.orgId);
    const before = (await tenant.collection('stop_groups').findOne({ _id: h.groupId } as never))!;
    await horizons.begin(h.ctx, 'account', resourceId);
    expect(await horizons.step(h.ctx, 'account', resourceId)).toBe('progress');
    const staged = (await tenant.collection('stop_groups').findOne({ _id: h.groupId } as never))!;
    expect(staged.generation).toBe(Number(before.generation) + 1);
    expect(await new StopRetentionHorizon(store, mongo).step(h.ctx, 'account', resourceId)).toBe('complete');
    expect(await horizons.step(h.ctx, 'account', resourceId)).toBe('idle');
    await project(h.ctx);
    expect((await tenant.collection('stop_groups').findOne({ _id: h.groupId } as never))!.generation).toBe(staged.generation);
    const input = (await tenant.collection('stop_jobs').findOne({ _id: causeDigest([h.groupId, staged.generation]) } as never))!;
    expect(input.items).toBe(0);
  });
  it('does not reuse expired context to confirm a late old event; a temporally independent fresh stop can confirm', async () => {
    const h = await seed(); await horizons.begin(h.ctx, 'account', resourceId); await project(h.ctx); await effects(h.ctx, h.groupId);
    await causes.capture(h.ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'late-old',
      facts: { kind: 'worker', occurredAt: new Date(h.old.getTime() + 1000).toISOString(), worker: { transition: 'running->down' } } });
    await project(h.ctx); await effects(h.ctx, h.groupId);
    const reader = new StopCauseReadStore(store, mongo), late = await reader.page(h.ctx, h.groupId);
    expect(late.entries.every(e => e.classification === 'unresolved')).toBe(true);
    const fresh = new Date(Date.now() - 3600000).toISOString();
    for (const [providerEventId, facts] of [
      ['fresh-stop', { kind: 'worker' as const, occurredAt: fresh, worker: { transition: 'running->down' as const } }],
      ['fresh-health', { kind: 'health' as const, occurredAt: fresh, health: { reason: 'horizon-preemption', reasonType: null, summary: null } }],
    ] as const) await causes.capture(h.ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId, facts });
    await project(h.ctx); await effects(h.ctx, h.groupId);
    const page = await reader.page(h.ctx, h.groupId);
    expect(page.entries.find(e => e.firstAnchorAt === fresh)).toMatchObject({ classification: 'evicted', coverage: { status: 'retained' } });
    expect(page.entries.find(e => e.firstAnchorAt === h.old.toISOString())?.classification).toBe('unresolved');
  });
  it('reclaims obsolete raw pages and originals only after effects, leaving compact replay receipts and readable corrections', async () => {
    const h = await seed(), cleaner = new StopRetentionReclaim(store, mongo), tenant = store.for(h.ctx.orgId);
    await horizons.begin(h.ctx, 'account', resourceId); await project(h.ctx);
    expect(await cleaner.step(h.ctx, h.groupId)).toBe('blocked');
    await effects(h.ctx, h.groupId);
    for (let i = 0; i < 200; i++) {
      const result = await cleaner.step(h.ctx, h.groupId);
      if (result === 'complete') break;
      expect(result).toBe('progress'); if (i === 199) throw Error('Reclamation did not finish');
    }
    for (const name of ['stop_evidence', 'stop_assignments', 'stop_input_pages', 'stop_structure_items', 'stop_members', 'stop_partitions', 'stop_structure_jobs'] as const) {
      expect(await tenant.collection(name).countDocuments({})).toBe(0);
    }
    expect(await tenant.collection('stop_capture_receipts').countDocuments({})).toBe(2);
    expect(JSON.stringify(await tenant.collection('stop_capture_receipts').find({}).toArray())).not.toMatch(/worker|health|reason|summary/);
    const replay = { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'anchor',
      facts: { kind: 'worker' as const, occurredAt: h.old.toISOString(), worker: { transition: 'running->down' as const } } };
    await expect(causes.capture(h.ctx, replay)).rejects.toBeInstanceOf(ExpiredCause);
    await expect(causes.capture(h.ctx, { ...replay, facts: { ...replay.facts, occurredAt: new Date(h.old.getTime() + 1).toISOString() } }))
      .rejects.toThrow('Expired cause identity reused');
    const page = await new StopCauseReadStore(store, mongo).page(h.ctx, h.groupId);
    expect(page.entries[0]).toMatchObject({ classification: 'unresolved', coverage: { status: 'limited' } });
    expect(page.replayable).toBe(false);
    expect(await tenant.collection('stop_evidence').countDocuments({})).toBe(0);
    expect(await cleaner.step(h.ctx, h.groupId)).toBe('complete');
  });

  it('pauses reclamation for a new arrival and preserves the retained canonical member pages after replay', async () => {
    const h = await seed(), cleaner = new StopRetentionReclaim(store, mongo), tenant = store.for(h.ctx.orgId);
    await horizons.begin(h.ctx, 'account', resourceId); await project(h.ctx); await effects(h.ctx, h.groupId);
    await causes.capture(h.ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'fresh-independent',
      facts: { kind: 'worker', occurredAt: new Date(Date.now() - 3600000).toISOString(), worker: { transition: 'running->down' } } });
    expect(await cleaner.step(h.ctx, h.groupId)).toBe('blocked');
    await project(h.ctx); await effects(h.ctx, h.groupId);
    const page = await new StopCauseReadStore(store, mongo).page(h.ctx, h.groupId);
    for (let i = 0; i < 200; i++) {
      const result = await cleaner.step(h.ctx, h.groupId); if (result === 'complete') break;
      expect(result).toBe('progress'); if (i === 199) throw Error('Reclamation did not finish');
    }
    expect(await tenant.collection('stop_evidence').countDocuments({})).toBe(1);
    expect(await tenant.collection('stop_members').countDocuments({})).toBeGreaterThan(0);
    expect((await new StopCauseReadStore(store, mongo).page(h.ctx, h.groupId)).entries).toEqual(page.entries);
  });

  it('rolls receipt creation and raw deletion back on a crash, then serializes concurrent cleanup owners', async () => {
    const h = await seed(), tenant = store.for(h.ctx.orgId), cleaner = new StopRetentionReclaim(store, mongo);
    await horizons.begin(h.ctx, 'account', resourceId); await project(h.ctx); await effects(h.ctx, h.groupId);
    const group = (await tenant.collection('stop_groups').findOne({ _id: h.groupId } as never))!;
    for (let i = 0; i < 200; i++) {
      if (!await tenant.collection('stop_jobs').findOne({ groupId: h.groupId, generation: { $lt: group.retentionGeneration }, rawReclaimed: { $ne: true } })) break;
      expect(await cleaner.step(h.ctx, h.groupId)).toBe('progress'); if (i === 199) throw Error('Raw page cleanup did not finish');
    }
    expect(await tenant.collection('stop_capture_receipts').countDocuments({})).toBe(0);
    const transaction = mongo.withTransaction.bind(mongo);
    const fault = jest.spyOn(mongo, 'withTransaction').mockImplementationOnce((work, options) => transaction(async session => {
      await work(session); throw Error('reclaim crash before commit');
    }, options));
    try { await expect(cleaner.step(h.ctx, h.groupId)).rejects.toThrow('reclaim crash'); }
    finally { fault.mockRestore(); }
    expect(await tenant.collection('stop_evidence').countDocuments({})).toBe(2);
    expect(await tenant.collection('stop_assignments').countDocuments({})).toBe(2);
    expect(await tenant.collection('stop_capture_receipts').countDocuments({})).toBe(0);
    const outcomes = await Promise.all([cleaner.step(h.ctx, h.groupId), new StopRetentionReclaim(store, mongo).step(h.ctx, h.groupId)]);
    expect(outcomes).toEqual(['progress', 'progress']);
    expect(await tenant.collection('stop_evidence').countDocuments({})).toBe(0);
    expect(await tenant.collection('stop_capture_receipts').countDocuments({})).toBe(2);
  });

  it('retracts a horizon-limited old incarnation on history transfer and reclaims expired facts in the destination', async () => {
    const h = await seed(), tenant = store.for(h.ctx.orgId);
    await horizons.begin(h.ctx, 'account', resourceId); await project(h.ctx); await effects(h.ctx, h.groupId);
    await causes.observe(h.ctx, { observationId: 'later-incarnation-proof', accountId: 'account', resourceId, vmId: 'vm-two',
      at: new Date(h.old.getTime() - 30000), ownership: 'owned', priority: 'spot' });
    await project(h.ctx);
    const groups = await tenant.collection('stop_groups').find({}).toArray();
    for (const group of groups) await effects(h.ctx, String(group._id));
    const old = await new StopCauseReadStore(store, mongo).page(h.ctx, h.groupId);
    expect(old.entries[0]).toMatchObject({ retired: true, classification: 'unresolved' });
    const destination = groups.find(g => String(g._id) !== h.groupId)!;
    expect(destination.retentionGeneration).toBe(1);
    const cleaner = new StopRetentionReclaim(store, mongo);
    for (let i = 0; i < 20; i++) { const result = await cleaner.step(h.ctx, String(destination._id)); if (result === 'complete') break;
      expect(result).toBe('progress'); if (i === 19) throw Error('Destination reclamation did not finish'); }
    expect(await tenant.collection('stop_evidence').countDocuments({})).toBe(0);
    expect(await tenant.collection('stop_capture_receipts').countDocuments({})).toBe(2);
  });

  it('counts 2000 and2001 published occurrence fixtures through bounded joins without first-page truncation', async () => {
    const h = await seed(), tenant = store.for(h.ctx.orgId), reader = new StopCauseReadStore(store, mongo);
    const currentId = (await reader.page(h.ctx, h.groupId)).publicationId;
    const publication = (await tenant.collection('stop_publications').findOne({ _id: currentId } as never))!;
    const original = (await tenant.collection('stop_effects').findOne({ sourceId: publication._id, kind: 'stop-revision' }))!;
    const ref = original.snapshotRef;
    const base = (await tenant.collection('stop_revisions').findOne({ epoch: ref.epoch, key: ref.key, seq: ref.revision }))!.snapshot;
    const projection = (await tenant.collection('stop_effects').findOne({ sourceId: publication._id, kind: 'projection' }))!;
    await tenant.collection('stop_effects').deleteMany({ sourceId: publication._id });
    let digest = causeDigest([]);
    const from = new Date(Date.now() - 20 * 86400000), horizon = new Date(Date.now() - 90 * 86400000).toISOString();
    // This is a post-publication read fixture, not a claim to classify 2001 synthetic episodes end to end.
    for (let offset = 0; offset < 2001; offset += 64) {
      const effects = [], identities = [], revisions = [];
      for (let index = offset; index < Math.min(offset + 64, 2001); index++) {
        const key = causeDigest(['large-read', index]), ordinal = index + 1, at = new Date(from.getTime() + index * 600000).toISOString();
        const category = index % 5;
        const snapshot = { ...base, episodeKey: key, firstAnchorAt: at, lastAnchorAt: at,
          class: category === 1 ? 'evicted-provisional' : category === 3 ? 'unresolved' : category === 4 ? 'interrupted' : 'evicted',
          state: 'final', retired: category === 2,
          ...(category === 3 ? { coverage: { horizon, status: 'limited', reason: 'retention-horizon' } } : {}) };
        const { membersRef: _members, mergedFromRef: _lineage, ...logical } = snapshot; void _members; void _lineage;
        const factDigest = causeDigest([causeDigest(logical), publication.policyDigest]), factId = causeDigest([h.groupId, key, 1]);
        const snapshotRef = { epoch: String(publication._id), key, revision: 1 };
        const immutable = { _id: causeDigest([publication._id, ordinal]), orgId: h.ctx.orgId, sourceId: publication._id,
          groupId: h.groupId, ordinal, sequence: Number(publication.sequenceStart) + index, kind: 'stop-revision', factId, factDigest, snapshotRef, durableRevision: 1 };
        digest = causeDigest([digest, immutable]); effects.push({ ...immutable, state: 'applied' });
        identities.push({ _id: factId, orgId: h.ctx.orgId, groupId: h.groupId, episodeKey: key, revision: 1, digest: factDigest, snapshotRef });
        revisions.push({ _id: causeDigest([publication._id, key, 1]), orgId: h.ctx.orgId, epoch: publication._id, key, seq: 1, snapshot });
      }
      await tenant.collection('stop_effects').insertMany(effects as never); await tenant.collection('stop_revision_identities').insertMany(identities as never);
      await tenant.collection('stop_revisions').insertMany(revisions as never);
    }
    const { _id: _oldId, state: _state, markerOutcome: _outcome, ...fields } = projection; void _oldId; void _state; void _outcome;
    const last = { ...fields, _id: causeDigest([publication._id, 2002]), ordinal: 2002, sequence: Number(publication.sequenceStart) + 2001 };
    digest = causeDigest([digest, last]); await tenant.collection('stop_effects').insertOne({ ...last, state: 'applied' } as never);
    await tenant.collection('stop_publications').updateOne({ _id: publication._id }, { $set: { commandCount: 2002,
      sequenceEnd: last.sequence, commandDigest: digest, retentionExpiredThrough: new Date(from.getTime() - 86400000) } });
    await tenant.collection('stop_groups').updateOne({ _id: h.groupId } as never, { $set: { nextEffectSequence: last.sequence, appliedEffectSequence: last.sequence } });
    expect(await reader.summary(h.ctx, from, new Date(from.getTime() + 1999 * 600000)))
      .toMatchObject({ confirmed: 400, provisional: 400, limited: 400, coverage: 'partial' });
    expect(await reader.summary(h.ctx, from, new Date(from.getTime() + 2000 * 600000)))
      .toMatchObject({ confirmed: 401, provisional: 400, limited: 400, coverage: 'partial' });
  });

  it('counts latest published final revisions, excludes retired/expired results, and refuses a damaged manifest', async () => {
    const h = await seed(), reader = new StopCauseReadStore(store, mongo);
    const from = new Date(h.old.getTime() - 1000), to = new Date(h.old.getTime() + 1000);
    expect(await reader.summary(h.ctx, from, to)).toMatchObject({ confirmed: 1, coverage: 'retained', groups: 1 });
    expect(await reader.summary(context(), from, to)).toMatchObject({ confirmed: 0, coverage: 'none', groups: 0 });
    await horizons.begin(h.ctx, 'account', resourceId);
    expect(await reader.summary(h.ctx, from, to)).toMatchObject({ confirmed: 1, coverage: 'partial', pendingGroups: 1 });
    await project(h.ctx); await effects(h.ctx, h.groupId);
    expect(await reader.summary(h.ctx, from, to)).toMatchObject({ confirmed: 0, limited: 1, coverage: 'partial' });
    const page = await reader.page(h.ctx, h.groupId);
    await store.for(h.ctx.orgId).collection('stop_effects').deleteOne({ sourceId: page.publicationId, kind: 'projection' });
    await expect(reader.summary(h.ctx, from, to)).rejects.toThrow('Missing stop summary projection');
  });

  it('refuses foreign tenant scope and pending installed effects before changing the horizon', async () => {
    const h = await seed(), other = context();
    await expect(horizons.begin(other, 'account', resourceId)).rejects.toThrow('Missing retention resource');
    await store.for(h.ctx.orgId).collection('stop_groups').updateOne({ _id: h.groupId } as never, { $inc: { nextEffectSequence: 1 } });
    await expect(horizons.begin(h.ctx, 'account', resourceId)).rejects.toThrow('Finish capture');
    expect((await store.for(h.ctx.orgId).collection('stop_resource_heads').findOne({}))!.retentionHorizon).toBeUndefined();
  });
});
