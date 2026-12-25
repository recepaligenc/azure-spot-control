import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService, type OrgContext } from '../src/org/org.service';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { MongoBoxOperationsRepo } from '../src/org/repos/box-operations.repo';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import { azureRefFromId } from '../src/org/ownership/ownership-record';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { BoxActivityRegistry } from '../src/org/mt-vms/box-activity-registry';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { WorkerHeartbeatRepo } from '../src/org/worker-heartbeat/worker-heartbeat.repo';
import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { BillingAdmissionRepo } from '../src/billing/billing-admission.repo';
import { BillingService } from '../src/billing/billing.service';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { StopPowerObservationStore } from '../src/mt-events/stop-runtime/power-observation';
import { WorkerStopObservation } from '../src/mt-events/stop-runtime/worker-observation';
import { TrustedStopHistory } from '../src/mt-events/stop-runtime/trusted-history';
import type { ManagedBoxV1, WorkerSeamFactory } from '../src/providers/provider-seam';
import { TAG, MANAGED_BY_VALUE } from '../src/azure/vm-tags';
import { assertMongoIfRequired } from './mongo-guard';

let fixtureSequence = 0;
describe('Trusted worker observation composition — actual worker and Mongo, fake cloud only', () => {
  let mongo: MongoService, store: OrgStore, orgs: OrgService, accounts: MongoAccountsRepo,
    vms: MongoVmsRepo, audit: MongoAuditRepo, ownership: OwnershipRepo, causes: DurableCauseStore, power: StopPowerObservationStore;
  beforeAll(async () => {
    mongo = new MongoService(); await mongo.onModuleInit(); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); orgs = new OrgService(mongo); accounts = new MongoAccountsRepo(store);
    vms = new MongoVmsRepo(store); audit = new MongoAuditRepo(store); ownership = new OwnershipRepo(mongo);
    causes = new DurableCauseStore(store, mongo); power = new StopPowerObservationStore(store, mongo, causes);
  }, 60000);
  afterAll(async () => { await mongo?.onApplicationShutdown(); });
  async function harness(durable = true) {
    const resourceId = `/subscriptions/shared/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/worker${++fixtureSequence}`;
    const fixtureUser = 'worker-fixture-' + fixtureSequence;
    const org = await orgs.createOrg({ name: 'Worker capture' }, fixtureUser);
    const ctx: OrgContext = { orgId: org._id, userId: fixtureUser, role: 'org-admin', subtreeIds: [org._id] };
    const account = await accounts.create(ctx, { name: 'shared', subscriptionId: 'shared', azureTenantId: 'tenant',
      source: 'sp-secret', spClientId: 'fixture', spSecretEnc: 'fixture-not-used', isDefault: true }, 1);
    const box: ManagedBoxV1 = { resourceId, name: 'worker', resourceGroup: 'rg', region: 'eastus', size: 'D2s_v5',
      priority: 'spot', powerState: 'running', rootDeviceType: 'managed-disk', instanceId: 'vm-one',
      tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: account.spOrgNonce, [TAG.manualOverride]: 'run' },
      coordinates: { group: 'rg', name: 'worker' } };
    let onRead: (() => Promise<void>) | null = null;
    let gone = false;
    const start = jest.fn(async () => undefined), stop = jest.fn(async () => undefined);
    const seams: WorkerSeamFactory<OrgContext> = { forContext: () => ({
      identity: { checkSession: async () => ({ ok: true }), credentialFor: async () => { throw Error('Fake credential should never be requested'); } },
      inventory: { listManagedBoxes: async () => gone ? [] : [{ loc: { resourceId, name: 'worker', groupOrName: 'rg', region: 'eastus' }, name: 'worker', tags: box.tags }] },
      power: { getManagedBox: async () => { if (onRead) await onRead(); return gone ? null : { ...box, tags: { ...box.tags } }; }, start, stop },
    }) };
    const observations = new WorkerStopObservation(power, vms, ownership, audit, new TrustedStopHistory(mongo, power, accounts, vms));
    const worker = new MtReconcileService(mongo, { listActiveOrgIds: async () => [org._id] } as OrgService,
      accounts, vms, audit, new MtVmsService(vms, accounts, {} as never, audit, {} as never), seams,
      { doesExist: () => false } as never, { getEffectiveWorkloadForMirror: async () => 'interactive' } as never,
      { getHourlyRate: async () => null, getDiskMonthly: async () => null, getPublicIpHourly: async () => null } as never,
      { load: async () => ({ scheduleTzDefault: 'Europe/London' }) } as never,
      new BillingAdmissionService(new BillingAdmissionRepo(mongo), new BillingService(mongo), orgs, store),
      new BoxActivityRegistry(), new MongoBoxOperationsRepo(store, mongo), new WorkerHeartbeatRepo(mongo), ownership,
      undefined, undefined, durable ? observations : undefined);
    return { ctx, account, box, worker, observations, start, stop, setGone: (value: boolean) => { gone = value; }, onRead: (fn: (() => Promise<void>) | null) => { onRead = fn; } };
  }
  const count = (ctx: OrgContext, name: 'stop_evidence' | 'stop_observations' | 'stop_history' | 'stop_groups') =>
    store.for(ctx.orgId).collection(name).countDocuments({});

  it('actual worker discovery and later transitions atomically retain history, identity, mirror and pending evidence', async () => {
    const h = await harness(); const resourceId = h.box.resourceId; await h.worker.runOnce();
    expect(h.worker.getStatus().lastRunOk).toBe(true);
    expect(await vms.getByAzureId(h.ctx, resourceId)).toMatchObject({ observedPowerVersion: 1, observedPowerState: 'running', vmId: 'vm-one' });
    expect(await ownership.get(resourceId)).toMatchObject({ state: 'unclaimed', orgId: h.ctx.orgId });
    expect(await count(h.ctx, 'stop_evidence')).toBe(0); expect(await count(h.ctx, 'stop_observations')).toBe(1);
    const row = (await vms.getByAzureId(h.ctx, resourceId))!;
    await vms.applyManualIntent(h.ctx, row._id, { powerState: 'deallocated' }); await h.worker.runOnce();
    expect(await count(h.ctx, 'stop_evidence')).toBe(0); // optimistic display never manufactures a transition
    h.box.powerState = 'deallocated'; await h.worker.runOnce();
    expect(await count(h.ctx, 'stop_evidence')).toBe(1);
    const group = await store.for(h.ctx.orgId).collection('stop_groups').findOne({}); expect(group).toMatchObject({ pending: true, generation: 1 });
    h.box.powerState = 'running'; await h.worker.runOnce();
    expect(await count(h.ctx, 'stop_evidence')).toBe(2); expect(h.worker.getStatus().lastRunOk).toBe(true);
  });
  it('create confirmation preserves the full worker/head version pair and subsequent real worker transitions', async () => {
    const h = await harness(), resourceId = h.box.resourceId;
    await vms.upsertByAzureId(h.ctx, 'pending:v-confirm', { _id: 'v-confirm', azureId: 'pending:v-confirm',
      accountId: h.account._id, name: 'worker', resourceGroup: 'rg', region: 'eastus', size: 'D2s_v5',
      priority: 'spot', maxPrice: -1, powerState: 'creating', desiredState: 'running', project: null,
      tagsJson: null, lastSeenAt: new Date(), createRequestId: 'create-confirm-request' });
    h.box.powerState = 'starting'; await h.worker.runOnce();
    expect(await vms.getByAzureId(h.ctx, resourceId)).toMatchObject({ _id: resourceId, observedPowerVersion: 1 });
    await vms.recordCreationIdentity(h.ctx, 'v-confirm', { createdVmId: 'vm-one', createdOsDiskId: 'disk-one' });
    await vms.markProvisioned(h.ctx, 'v-confirm', resourceId);
    for (const [version, state] of [[2, 'running'], [3, 'deallocated'], [4, 'running']] as const) {
      h.box.powerState = state; await h.worker.runOnce();
      const mirror = await vms.get(h.ctx, 'v-confirm');
      const head = await store.for(h.ctx.orgId).collection('stop_resource_heads').findOne({ accountId: h.account._id });
      expect(mirror).toMatchObject({ _id: 'v-confirm', vmId: 'vm-one', observedPowerVersion: version, powerState: state,
        createRequestId: 'create-confirm-request', createdVmId: 'vm-one', createdOsDiskId: 'disk-one' });
      expect(head?.powerVersion).toBe(version); expect(h.worker.getStatus().lastRunOk).toBe(true);
    }
    expect(await count(h.ctx, 'stop_observations')).toBe(4);
    expect(await count(h.ctx, 'stop_evidence')).toBe(2);
  });
  it('fresh nonce mismatch never records an observation, history, mirror or power action', async () => {
    const h = await harness(); const resourceId = h.box.resourceId; h.onRead(async () => { h.box.tags[TAG.spotOrg] = 'foreign'; });
    await h.worker.runOnce();
    expect(await vms.getByAzureId(h.ctx, resourceId)).toBeNull();
    expect(await count(h.ctx, 'stop_observations')).toBe(0); expect(await count(h.ctx, 'stop_history')).toBe(0);
    expect(h.start).not.toHaveBeenCalled(); expect(h.stop).not.toHaveBeenCalled();
  });
  it('ownership acquisition during the fresh read refuses discovery without any observation/mirror write', async () => {
    const h = await harness(); const resourceId = h.box.resourceId; h.onRead(async () => {
      await ownership.begin({ orgId: h.ctx.orgId, accountId: h.account._id, azure: azureRefFromId(resourceId)!,
        request: 'adopt', opId: 'capture-race', attempt: 'one', actor: 'fixture' });
    });
    await h.worker.runOnce();
    expect(await vms.getByAzureId(h.ctx, resourceId)).toBeNull(); expect(await count(h.ctx, 'stop_observations')).toBe(0);
    expect(await count(h.ctx, 'stop_history')).toBe(0); expect(h.start).not.toHaveBeenCalled();
  });
  it('failure after the nested discovery observation rolls back registry, mirror, history and receipt together', async () => {
    const h = await harness(), resourceId = h.box.resourceId, original = power.commit.bind(power);
    const fault = jest.spyOn(power, 'commit').mockImplementationOnce(async (...args) => {
      expect(args[4]).toBeDefined(); await original(...args); throw Error('discovery after-receipt fault');
    });
    try { await h.worker.runOnce(); } finally { fault.mockRestore(); }
    expect(h.worker.getStatus().lastRunOk).toBe(false); expect(await vms.getByAzureId(h.ctx, resourceId)).toBeNull();
    expect(await ownership.get(resourceId)).toBeNull(); expect(await count(h.ctx, 'stop_history')).toBe(0);
    expect(await count(h.ctx, 'stop_observations')).toBe(0); expect(h.start).not.toHaveBeenCalled();
    await h.worker.runOnce(); expect(h.worker.getStatus().lastRunOk).toBe(true); expect(await count(h.ctx, 'stop_observations')).toBe(1);
  });
  it('a history version changed during the cloud read refuses an existing-row observation and its power action', async () => {
    const h = await harness(); const resourceId = h.box.resourceId; await h.worker.runOnce(); const before = await count(h.ctx, 'stop_observations');
    h.onRead(async () => { await causes.observe(h.ctx, { observationId: 'newer-proof', accountId: h.account._id, resourceId,
      vmId: 'vm-new', at: new Date(), ownership: 'owned', priority: 'spot' }); });
    h.box.powerState = 'deallocated'; await h.worker.runOnce();
    expect(await count(h.ctx, 'stop_observations')).toBe(before); expect(await count(h.ctx, 'stop_evidence')).toBe(0);
    expect(await vms.getByAzureId(h.ctx, resourceId)).toMatchObject({ observedPowerState: 'running', observedPowerVersion: 1 });
    expect(h.start).not.toHaveBeenCalled();
  });
  it('replacement audit shares the successful identity write and no cross-VM transition is invented', async () => {
    const h = await harness(); const resourceId = h.box.resourceId; await h.worker.runOnce();
    // Advance the read boundary deterministically instead of sleeping for a host clock tick.
    await store.for(h.ctx.orgId).collection('vms').updateOne({ azureId: resourceId }, { $set: { vmIdSeenAt: new Date(0), deleting: 'old-delete' } });
    h.box.instanceId = 'vm-new'; h.box.powerState = 'deallocated'; await h.worker.runOnce();
    const row = await vms.getByAzureId(h.ctx, resourceId); expect(row?.vmId).toBe('vm-new'); expect(row?.deleting).toBeUndefined();
    expect(await count(h.ctx, 'stop_evidence')).toBe(0);
    expect(await store.for(h.ctx.orgId).collection('audit').countDocuments({ action: 'box-replaced', vmAzureId: resourceId })).toBe(1);
  });
  it('without the explicitly supplied local composition, the production-default legacy path creates no stop receipts', async () => {
    const h = await harness(false); const resourceId = h.box.resourceId; await h.worker.runOnce();
    expect(h.worker.getStatus().lastRunOk).toBe(true); expect(await vms.getByAzureId(h.ctx, resourceId)).not.toBeNull();
    expect(await count(h.ctx, 'stop_observations')).toBe(0); expect(await count(h.ctx, 'stop_history')).toBe(0);
  });
  it('replacement audit failure rolls back identity/delete-fence changes and surfaces a failed account pass', async () => {
    const h = await harness(), resourceId = h.box.resourceId; await h.worker.runOnce();
    await store.for(h.ctx.orgId).collection('vms').updateOne({ azureId: resourceId }, { $set: { vmIdSeenAt: new Date(0), deleting: 'old-delete' } });
    h.box.instanceId = 'vm-new'; h.box.powerState = 'deallocated';
    const fault = jest.spyOn(audit, 'append').mockRejectedValueOnce(Error('audit unavailable'));
    try { await h.worker.runOnce(); } finally { fault.mockRestore(); }
    expect(h.worker.getStatus().lastRunOk).toBe(false);
    expect(await vms.getByAzureId(h.ctx, resourceId)).toMatchObject({ vmId: 'vm-one', deleting: 'old-delete', observedPowerVersion: 1 });
    expect(await count(h.ctx, 'stop_observations')).toBe(1); expect(await count(h.ctx, 'stop_evidence')).toBe(0);
    expect(h.start).not.toHaveBeenCalled();
    await h.worker.runOnce(); expect(h.worker.getStatus().lastRunOk).toBe(true);
    expect(await store.for(h.ctx.orgId).collection('audit').countDocuments({ action: 'box-replaced' })).toBe(1);
  });
  it('a differently cased resource lookup cannot create a second mirror identity or consume an observation', async () => {
    const h = await harness(), resourceId = h.box.resourceId; await h.worker.runOnce();
    await store.for(h.ctx.orgId).collection('vms').updateOne({ azureId: resourceId }, { $set: { azureId: resourceId.toUpperCase() } });
    await h.worker.runOnce();
    expect(await store.for(h.ctx.orgId).collection('vms').countDocuments({})).toBe(1);
    expect(await count(h.ctx, 'stop_observations')).toBe(1); expect(await count(h.ctx, 'stop_evidence')).toBe(0);
  });
  it('fresh nonce loss of a previously observed VM ends its history without foreign facts, marker or power writes', async () => {
    const h = await harness(); await h.worker.runOnce();
    const before = (await vms.getByAzureId(h.ctx, h.box.resourceId))!;
    h.onRead(async () => { h.box.tags[TAG.spotOrg] = 'foreign-secret-nonce'; h.box.instanceId = 'foreign-vm-identity'; });
    await h.worker.runOnce(); expect(h.worker.getStatus().lastRunOk).toBe(true);
    expect(await vms.getByAzureId(h.ctx, h.box.resourceId)).toMatchObject({ vmId: before.vmId,
      observedPowerVersion: before.observedPowerVersion, observedPowerState: 'running' });
    const history = await store.for(h.ctx.orgId).collection('stop_history').find({}).sort({ from: 1 }).toArray();
    expect(history).toHaveLength(2); expect(history[1]).toMatchObject({ vmId: null, ownership: 'mismatch', priority: null });
    expect(history[0].until).toEqual(history[1].from);
    expect(JSON.stringify(history)).not.toContain('foreign-secret-nonce'); expect(JSON.stringify(history)).not.toContain('foreign-vm-identity');
    expect(await count(h.ctx, 'stop_evidence')).toBe(0); expect(h.start).not.toHaveBeenCalled(); expect(h.stop).not.toHaveBeenCalled();
    expect(await store.for(h.ctx.orgId).collection('stop_observations').findOne({ coverage: 'ownership-lost' }))
      .toMatchObject({ transition: null, evidenceId: null, powerVersion: 1 });
  });

  it('credential rotation during a mismatching read refuses history from the stale account identity', async () => {
    const h = await harness(); await h.worker.runOnce();
    h.onRead(async () => { h.box.tags[TAG.spotOrg] = 'foreign';
      await store.for(h.ctx.orgId).collection('accounts').updateOne({ _id: h.account._id } as never,
        { $inc: { credentialGeneration: 1 } });
    });
    await h.worker.runOnce(); expect(await count(h.ctx, 'stop_history')).toBe(1);
    expect(await store.for(h.ctx.orgId).collection('stop_observations').countDocuments({ coverage: 'ownership-lost' })).toBe(0);
    expect(await count(h.ctx, 'stop_evidence')).toBe(0); expect(h.stop).not.toHaveBeenCalled();
  });

  it('authorized re-list absence records only an unknown source-view gap and breaks the power baseline', async () => {
    const h = await harness(); await h.worker.runOnce();
    h.onRead(async () => { h.setGone(true); }); await h.worker.runOnce();
    expect(h.worker.getStatus().lastRunOk).toBe(true);
    expect(await store.for(h.ctx.orgId).collection('stop_history').findOne({ ownership: 'unknown' }))
      .toMatchObject({ vmId: null, priority: null });
    expect(await store.for(h.ctx.orgId).collection('stop_observations').findOne({ coverage: 'source-view-gone' }))
      .toMatchObject({ transition: null, evidenceId: null });
    expect(await count(h.ctx, 'stop_evidence')).toBe(0);
    h.setGone(false); h.onRead(null); h.box.powerState = 'deallocated'; await h.worker.runOnce();
    expect(await count(h.ctx, 'stop_evidence')).toBe(0); // a gap is not a running→down observation
    expect(await vms.getByAzureId(h.ctx, h.box.resourceId)).toMatchObject({ observedPowerVersion: 2, observedPowerState: 'deallocated' });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it('failure after a loss receipt aborts history and its mirror fence and fails the account visibly', async () => {
    const h = await harness(); await h.worker.runOnce();
    const before = await vms.getByAzureId(h.ctx, h.box.resourceId), original = power.commitLoss.bind(power);
    h.onRead(async () => { h.box.tags[TAG.spotOrg] = 'foreign'; });
    const fault = jest.spyOn(power, 'commitLoss').mockImplementationOnce(async (...args) => {
      await original(...args); throw Error('after loss receipt');
    });
    try { await h.worker.runOnce(); } finally { fault.mockRestore(); }
    expect(h.worker.getStatus().lastRunOk).toBe(false);
    expect(await count(h.ctx, 'stop_history')).toBe(1); expect(await count(h.ctx, 'stop_observations')).toBe(1);
    const after = await vms.getByAzureId(h.ctx, h.box.resourceId);
    expect(after?.observedPowerVersion).toBe(before?.observedPowerVersion);
    expect(after?.stopHistoryChecks).toBe(before?.stopHistoryChecks);
    expect(await count(h.ctx, 'stop_evidence')).toBe(0);
  });

  it('a rejected list row records own history while preserving quarantine probes and never reads a foreign discovery', async () => {
    const h = await harness(); await h.worker.runOnce();
    h.box.tags[TAG.spotOrg] = 'foreign';
    const read = jest.fn(async () => undefined); h.onRead(read); await h.worker.runOnce();
    expect(read).toHaveBeenCalledTimes(1); // existing quarantine reason probe of this org prior mirror
    read.mockClear();
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(1);
    const fresh = await harness(); fresh.box.tags[TAG.spotOrg] = 'foreign'; fresh.onRead(read);
    await fresh.worker.runOnce(); expect(await count(fresh.ctx, 'stop_history')).toBe(0);
    expect(read).not.toHaveBeenCalled(); expect(fresh.start).not.toHaveBeenCalled(); expect(fresh.stop).not.toHaveBeenCalled();
  });

});
