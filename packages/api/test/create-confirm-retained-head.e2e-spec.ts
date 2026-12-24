import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { MongoVmsRepo, type VmDoc } from '../src/org/repos/vms.repo';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { StopPowerObservationStore } from '../src/mt-events/stop-runtime/power-observation';
import { assertMongoIfRequired } from './mongo-guard';

// Local fake cloud facts only; the store, mirror callback, head and transactions are real Mongo.
describe('new create at an ARM address with a retained observation head', () => {
  let mongo: MongoService, sequence = 0;
  const accountId = 'account-retained';
  const resourceId = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/reused';
  beforeAll(async () => { mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected()); }, 60000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });
  async function fixture(createdInstance: string | null = 'new-instance') {
    const ctx = { orgId: `oRetainedConfirm${++sequence}` } as OrgContext;
    const store = new OrgStore(mongo), vms = new MongoVmsRepo(store);
    const power = new StopPowerObservationStore(store, mongo, new DurableCauseStore(store, mongo));
    const doc = (id: string): Omit<VmDoc, 'orgId'> => ({ _id: id, azureId: resourceId, accountId,
      name: 'reused', resourceGroup: 'rg', region: 'eastus', size: 'D2s_v5', priority: 'spot',
      maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date() });
    const input = (observationId: string, vmId: string | null) => ({ observationId, vmId, accountId, resourceId,
      readStartedAt: new Date(), observedAt: new Date(), powerState: 'running', priority: 'spot' as const });
    const first = await power.commit(ctx, await power.prepare(ctx, accountId, resourceId), input('old-observation', 'old-instance'),
      (session, token) => vms.insertPowerObservation(ctx, doc(resourceId), token, session));
    expect(first.outcome).toBe('written');
    await vms.remove(ctx, resourceId);
    await vms.upsertByAzureId(ctx, 'pending:v-new', { ...doc('v-new'), azureId: 'pending:v-new', powerState: 'creating', createNameLock: true });
    if (createdInstance) await vms.recordCreationIdentity(ctx, 'v-new', { createdVmId: createdInstance, createdOsDiskId: null });
    await vms.markProvisioned(ctx, 'v-new', resourceId);
    return { ctx, store, vms,
      observe: async (vmId: string | null, createTag?: string) => power.commit(ctx, await power.prepare(ctx, accountId, resourceId),
        input('new-observation', vmId), (session, token) => vms.mirrorPowerObservation(ctx,
          { ...doc(resourceId), ...(createTag ? { tagsJson: { spotCreateId: createTag } } : {}) }, token, session)) };
  }
  it('attaches the fresh mirror without erasing the old head or inventing a cross-incarnation transition', async () => {
    const h = await fixture(); expect((await h.observe('new-instance')).outcome).toBe('written');
    expect(await h.vms.get(h.ctx, 'v-new')).toMatchObject({ observedPowerVersion: 2, vmId: 'new-instance' });
    expect(await h.store.for(h.ctx.orgId).collection('stop_resource_heads').findOne({ accountId })).toMatchObject({
      powerVersion: 2, stableVmId: 'new-instance', stablePower: 'running' });
    expect(await h.store.for(h.ctx.orgId).collection('stop_evidence').countDocuments({})).toBe(0);
  });
  it.each([null, 'foreign-instance'])('refuses missing/different read-back incarnation %j even with a copied create tag', async instance => {
    const h = await fixture(); expect((await h.observe(instance, 'v-new')).outcome).toBe('refused');
    expect(await h.store.for(h.ctx.orgId).collection('stop_resource_heads').findOne({ accountId })).toMatchObject({ powerVersion: 1, stableVmId: 'old-instance' });
    expect((await h.vms.get(h.ctx, 'v-new'))?.observedPowerVersion).toBeUndefined();
  });
  it('never relaxes a mismatched version after a mirror has recorded an observation', async () => {
    const h = await fixture();
    await h.store.for(h.ctx.orgId).collection('vms').updateOne({ _id: 'v-new' } as never, { $set: { observedPowerVersion: 3 } });
    expect((await h.observe('new-instance')).outcome).toBe('refused');
    expect((await h.vms.get(h.ctx, 'v-new'))?.observedPowerVersion).toBe(3);
  });
  it('accepts fresh matching create-tag evidence for an incomplete create without inventing disk/creation identity', async () => {
    const h = await fixture(null); expect((await h.observe('new-instance', 'v-new')).outcome).toBe('written');
    const row = await h.vms.get(h.ctx, 'v-new'); expect(row).toMatchObject({ observedPowerVersion: 2, vmId: 'new-instance' });
    expect(row?.createdVmId).toBeUndefined(); expect(row?.createdOsDiskId).toBeUndefined();
  });
  it('refuses unknown creation linkage without a matching tag on the fresh cloud read', async () => {
    const h = await fixture(null); expect((await h.observe('new-instance', 'foreign-create')).outcome).toBe('refused');
  });
  it('refuses an active delete even when the never-observed creation identity matches', async () => {
    const h = await fixture();
    await h.store.for(h.ctx.orgId).collection('vms').updateOne({ _id: 'v-new' } as never, { $set: { deleting: 'active-delete' } });
    expect((await h.observe('new-instance')).outcome).toBe('refused');
  });
  it('refuses conflicting create-tag aliases rather than choosing the canonical spelling', async () => {
    const h = await fixture(null);
    // The direct production callback must enforce the alias rule on the fresh read.
    const power = new StopPowerObservationStore(h.store, mongo, new DurableCauseStore(h.store, mongo));
    const now = new Date();
    const result = await power.commit(h.ctx, await power.prepare(h.ctx, accountId, resourceId), {
      observationId: 'alias-conflict', accountId, resourceId, vmId: 'new-instance', readStartedAt: now,
      observedAt: now, powerState: 'running', priority: 'spot',
    }, (session, token) => h.vms.mirrorPowerObservation(h.ctx, {
      _id: resourceId, accountId, azureId: resourceId, name: 'reused', resourceGroup: 'rg', region: 'eastus',
      size: 'D2s_v5', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running',
      project: null, tagsJson: { spotCreateId: 'v-new', SpotCreateId: 'foreign' }, lastSeenAt: now,
    }, token, session));
    expect(result.outcome).toBe('refused');
  });

});
