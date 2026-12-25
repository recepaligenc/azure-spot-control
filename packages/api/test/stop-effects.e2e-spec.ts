process.env.COST_SNAPSHOT_DISABLED = '1';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { StopRuntimeWorker } from '../src/mt-events/stop-runtime/runtime-worker';
import { StopEffectWorker } from '../src/mt-events/stop-runtime/effect-worker';
import { StopPolicyStore } from '../src/mt-events/stop-runtime/policy-store';
import { causeDigest, defaultPolicy } from '../src/mt-events/stop-runtime/normalization';
import { TAG, MANAGED_BY_VALUE } from '../src/azure/vm-tags';
import { assertMongoIfRequired } from './mongo-guard';

const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/effects';
describe('Stop effect owner — actual Mongo command/audit/marker atomicity, local opt-in only', () => {
  let mongo: MongoService, store: OrgStore, causes: DurableCauseStore, serial = 0;
  const context = (): OrgContext => { const orgId = 'effects' + (++serial); return { orgId, userId: orgId, role: 'org-admin', subtreeIds: [orgId] }; };
  async function project(ctx: OrgContext) {
    for (let i = 0; i < 200; i++) {
      const result = await new StopRuntimeWorker(store, mongo).drain(ctx, 'project', { maxSteps: 8, maxDurationMs: 10000 });
      if (result.outcome === 'idle') return;
      expect(result.outcome).toBe('budget-exhausted');
    }
    throw Error('Effect projection did not finish');
  }
  async function apply(ctx: OrgContext, id: string) {
    for (let i = 0; i < 20; i++) {
      const result = await new StopEffectWorker(store, mongo).step(ctx, id, 'effect-test');
      if (result === 'idle') return;
      expect(result).toBe('applied');
    }
    throw Error('Effect commands did not finish');
  }
  async function seed() {
    const ctx = context();
    const account = await new MongoAccountsRepo(store).create(ctx, { name: 'fixture', subscriptionId: 's', azureTenantId: 'tenant',
      source: 'sp-secret', spClientId: 'fixture', spSecretEnc: 'not-used', isDefault: true }, 1);
    await causes.observe(ctx, { accountId: account._id, resourceId, observationId: 'owned', vmId: 'vm-one',
      at: new Date('2026-11-01T10:00:00Z'), ownership: 'owned', priority: 'spot' });
    const saved = await causes.capture(ctx, { accountId: account._id, resourceId, sourceId: 'fixture', providerEventId: 'stop',
      facts: { kind: 'worker', occurredAt: '2026-11-01T10:01:00Z', worker: { transition: 'running->down' } } });
    await causes.capture(ctx, { accountId: account._id, resourceId, sourceId: 'fixture', providerEventId: 'health',
      facts: { kind: 'health', occurredAt: '2026-11-01T10:01:00Z', health: { reason: 'effect-test-reason', reasonType: null, summary: null } } });
    await store.for(ctx.orgId).collection('vms').insertOne({ _id: 'mirror' as never, orgId: ctx.orgId, accountId: account._id,
      azureId: resourceId, name: 'effects', vmId: 'vm-one', vmIdSeenAt: new Date('2026-11-01T10:00:00Z'),
      observedPowerVersion: 1, observedPowerState: 'deallocated', powerObservedAt: new Date('2026-11-01T10:01:00Z'), powerState: 'deallocated',
      tagsJson: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: account.spOrgNonce } });
    await project(ctx); return { ctx, account, id: saved.event.groupId };
  }
  const mirror = (ctx: OrgContext) => store.for(ctx.orgId).collection('vms').findOne({ name: 'effects' });
  const audits = (ctx: OrgContext) => store.for(ctx.orgId).collection('audit').find({ action: 'stop-cause-corrected' }).toArray();
  beforeAll(async () => {
    mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); causes = new DurableCauseStore(store, mongo);
  }, 60000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });

  it('allows same-occurrence corrections, retraction and return without duplicate revision audit facts', async () => {
    const h = await seed(); await apply(h.ctx, h.id);
    const policies = new StopPolicyStore(store, mongo), confirmed = { ...defaultPolicy(), policyVersion: 'confirmed-effects-v2',
      allowList: [...defaultPolicy().allowList, { reason: 'effect-test-reason', confirmed: true }] };
    await policies.apply(h.ctx, h.account._id, resourceId, 'confirm', confirmed); await project(h.ctx); await apply(h.ctx, h.id);
    const evicted = await mirror(h.ctx); expect(evicted?.evictedAt).toEqual(new Date('2026-11-01T10:01:00Z'));
    expect(evicted?.interruptedAt).toBeNull();
    await policies.apply(h.ctx, h.account._id, resourceId, 'retract', defaultPolicy()); await project(h.ctx); await apply(h.ctx, h.id);
    const retracted = await mirror(h.ctx); expect(retracted?.evictedAt).toBeNull();
    expect(retracted?.stopMarkerVersion).toBeGreaterThan(evicted!.stopMarkerVersion);
    await policies.apply(h.ctx, h.account._id, resourceId, 'return', confirmed); await project(h.ctx); await apply(h.ctx, h.id);
    expect((await mirror(h.ctx))?.evictedAt).toEqual(evicted?.evictedAt);
    expect(await audits(h.ctx)).toHaveLength(4); await apply(h.ctx, h.id); expect(await audits(h.ctx)).toHaveLength(4);
    expect(new Set((await audits(h.ctx)).map(row => row.stopRevisionId)).size).toBe(4);
    await policies.apply(h.ctx, h.account._id, resourceId, 'unchanged', confirmed); await project(h.ctx); await apply(h.ctx, h.id);
    expect(await audits(h.ctx)).toHaveLength(4); // unchanged fact, new publication command, no duplicate notification fact
  });
  it('a crash after audit insertion rolls the command acknowledgment and audit back together', async () => {
    const h = await seed(), original = MongoAuditRepo.prototype.appendStopRevision;
    const fault = jest.spyOn(MongoAuditRepo.prototype, 'appendStopRevision').mockImplementationOnce(async function (this: MongoAuditRepo, ...args) {
      await original.apply(this, args); throw Error('effect audit crash');
    });
    try { await expect(new StopEffectWorker(store, mongo).step(h.ctx, h.id, 'crash')).rejects.toThrow('effect audit crash'); }
    finally { fault.mockRestore(); }
    expect(await audits(h.ctx)).toHaveLength(0);
    expect(await store.for(h.ctx.orgId).collection('stop_effects').countDocuments({ state: 'applied' })).toBe(0);
    await apply(h.ctx, h.id); expect(await audits(h.ctx)).toHaveLength(1);
  });
  it('a crash after the conditional marker update rolls marker and projection acknowledgment back together', async () => {
    const h = await seed(), worker = new StopEffectWorker(store, mongo);
    expect(await worker.step(h.ctx, h.id, 'audit-first')).toBe('applied');
    const original = MongoVmsRepo.prototype.applyStopProjection;
    const fault = jest.spyOn(MongoVmsRepo.prototype, 'applyStopProjection').mockImplementationOnce(async function (this: MongoVmsRepo, ...args) {
      await original.apply(this, args); throw Error('effect marker crash');
    });
    try { await expect(worker.step(h.ctx, h.id, 'marker-crash')).rejects.toThrow('effect marker crash'); }
    finally { fault.mockRestore(); }
    expect((await mirror(h.ctx))?.stopMarkerVersion).toBeUndefined();
    expect(await store.for(h.ctx.orgId).collection('stop_effects').countDocuments({ kind: 'projection', state: 'pending' })).toBe(1);
    await apply(h.ctx, h.id); expect((await mirror(h.ctx))?.stopMarkerVersion).toBe(1);
  });
  it('replacement-VM commands preserve historical audit and acknowledge the marker as superseded', async () => {
    const h = await seed(), sentinel = new Date('2026-11-02T00:00:00Z');
    await store.for(h.ctx.orgId).collection('vms').updateOne({ name: 'effects' }, { $set: { vmId: 'vm-new', evictedAt: sentinel } });
    await apply(h.ctx, h.id);
    expect(await audits(h.ctx)).toHaveLength(1); expect((await mirror(h.ctx))?.evictedAt).toEqual(sentinel);
    expect(await store.for(h.ctx.orgId).collection('stop_effects').findOne({ kind: 'projection' })).toMatchObject({ state: 'applied', markerOutcome: 'superseded' });
  });
  it('concurrent owners serialize the installed sequence and never apply private uninstalled candidate commands', async () => {
    const h = await seed();
    await Promise.all([new StopEffectWorker(store, mongo).step(h.ctx, h.id, 'one'), new StopEffectWorker(store, mongo).step(h.ctx, h.id, 'two')]);
    await apply(h.ctx, h.id); expect(await audits(h.ctx)).toHaveLength(1);
    await store.for(h.ctx.orgId).collection('stop_effects').insertOne({ _id: 'private' as never, orgId: h.ctx.orgId,
      sourceId: causeDigest('private'), groupId: h.id, ordinal: 1, sequence: 3, kind: 'stop-revision', state: 'pending' });
    expect(await new StopEffectWorker(store, mongo).step(h.ctx, h.id, 'candidate')).toBe('idle');
    expect(await audits(h.ctx)).toHaveLength(1);
    const other = context(); expect(await new StopEffectWorker(store, mongo).step(other, h.id, 'foreign')).toBe('idle');
    expect(await audits(other)).toHaveLength(0);
  });
  it('refuses changed projection commands and missing live snapshots before any marker or acknowledgment write', async () => {
    const h = await seed(), worker = new StopEffectWorker(store, mongo);
    await worker.step(h.ctx, h.id, 'audit');
    const effects = store.for(h.ctx.orgId).collection('stop_effects');
    const command = (await effects.findOne({ groupId: h.id, kind: 'projection' }))!;
    await effects.updateOne({ _id: command._id }, { $set: { factDigest: causeDigest('tampered') } });
    await expect(worker.step(h.ctx, h.id, 'tampered')).rejects.toThrow('digest changed');
    expect((await mirror(h.ctx))?.stopMarkerVersion).toBeUndefined();
    await effects.updateOne({ _id: command._id }, { $set: { factDigest: command.factDigest } });
    const records = store.for(h.ctx.orgId).collection('stop_key_records');
    const record = (await records.findOne({ epoch: command.sourceId, live: true }))!;
    await records.updateOne({ _id: record._id }, { $unset: { lastLive: '' } });
    await expect(worker.step(h.ctx, h.id, 'missing')).rejects.toThrow('Missing live stop marker snapshot');
    expect(await effects.findOne({ _id: command._id })).toMatchObject({ state: 'pending' });
    await records.updateOne({ _id: record._id }, { $set: { lastLive: { ...record.lastLive, class: 'evicted' } } });
    await expect(worker.step(h.ctx, h.id, 'changed-snapshot')).rejects.toThrow('differs from published revision');
    expect((await mirror(h.ctx))?.stopMarkerVersion).toBeUndefined();
    await records.updateOne({ _id: record._id }, { $set: { lastLive: record.lastLive } });
    await apply(h.ctx, h.id); expect((await mirror(h.ctx))?.stopMarkerVersion).toBe(1);
  });

});
