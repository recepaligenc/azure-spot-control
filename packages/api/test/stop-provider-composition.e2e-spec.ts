process.env.COST_SNAPSHOT_DISABLED = '1';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService, type OrgContext } from '../src/org/org.service';
import { MongoAccountsRepo, type AccountDoc } from '../src/org/repos/accounts.repo';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { CryptoService } from '../src/crypto/crypto.service';
import { EVENT_SOURCE_REGISTRY, EVENT_RECORDS_REPO, DEDUPE_BARRIER,
  MongoEventSourceRegistry, MongoEventRecordsRepo, MongoDedupeBarrier, eventRecordsCollectionName, type EventSourceDoc } from '../src/mt-events/event-store';
import { MtEventsService } from '../src/mt-events/mt-events.service';
import { IngestDeliveryRepo } from '../src/mt-events/ingest-delivery.repo';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { ProviderStopCapture } from '../src/mt-events/stop-runtime/provider-capture';
import { StopPowerObservationStore } from '../src/mt-events/stop-runtime/power-observation';
import { TrustedStopHistory } from '../src/mt-events/stop-runtime/trusted-history';
import { decideDrainClaim } from '../src/mt-events/event-drain-claim';
import { recordIdOf } from '../src/mt-events/dedupe-key';
import { TAG, MANAGED_BY_VALUE, type ManagedVm } from '../src/azure/vm-tags';
import { SPOT_PREEMPTION_REASONS } from '../src/mt-events/event-classify';
import { assertMongoIfRequired } from './mongo-guard';

describe('Provider cause capture — real authenticated HTTP/Nest/Mongo, fake cloud read only', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, accounts: MongoAccountsRepo,
    sources: MongoEventSourceRegistry, records: MongoEventRecordsRepo, dedupe: MongoDedupeBarrier,
    causes: DurableCauseStore, capture: ProviderStopCapture, events: MtEventsService;
  const previousKey = process.env.SECRETS_KEY;
  let onRead: (() => Promise<void>) | null = null, live: ManagedVm | null = null;
  const deliveryWrites: Promise<unknown>[] = [];
  const azure = { getManagedVm: jest.fn(async () => { if (onRead) await onRead(); return live; }) };
  beforeAll(async () => {
    process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString('base64');
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(MtEventsService).useFactory({
      factory: (m: MongoService, s: OrgStore, src: MongoEventSourceRegistry, rec: MongoEventRecordsRepo,
        dd: MongoDedupeBarrier, a: MongoAccountsRepo, v: MongoVmsRepo, au: MongoAuditRepo, crypto: CryptoService) => {
        causes = new DurableCauseStore(s, m);
        const power = new StopPowerObservationStore(s, m, causes);
        capture = new ProviderStopCapture(m, rec, src, a, causes, { vms: v, power, trusted: new TrustedStopHistory(m, power, a, v) });
        return new MtEventsService(src, dd, rec, v, au, a, azure as never,
          { toAccountRef: async () => ({ subscriptionId: 'shared' }) } as never, crypto, capture);
      },
      inject: [MongoService, OrgStore, EVENT_SOURCE_REGISTRY, EVENT_RECORDS_REPO, DEDUPE_BARRIER,
        MongoAccountsRepo, MongoVmsRepo, MongoAuditRepo, CryptoService],
    }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); store = app.get(OrgStore);
    accounts = app.get(MongoAccountsRepo); sources = app.get(EVENT_SOURCE_REGISTRY); records = app.get(EVENT_RECORDS_REPO);
    dedupe = app.get(DEDUPE_BARRIER); events = app.get(MtEventsService);
  }, 60000);
  afterAll(async () => { await app?.close(); if (previousKey === undefined) delete process.env.SECRETS_KEY; else process.env.SECRETS_KEY = previousKey; });
  beforeEach(() => {
    const repo = app.get(IngestDeliveryRepo), original = repo.record.bind(repo);
    jest.spyOn(repo, 'record').mockImplementation((...args) => {
      const write = original(...args); deliveryWrites.push(write); return write;
    });
  });
  afterEach(async () => { await Promise.all(deliveryWrites.splice(0)); jest.restoreAllMocks(); onRead = null; });
  async function harness() {
    const userId = 'fixture' + randomUUID().replace(/-/g, '');
    const org = await app.get(OrgService).createOrg({ name: 'Capture fixture' }, userId);
    const ctx: OrgContext = { orgId: org._id, userId, role: 'org-admin', subtreeIds: [org._id] };
    const account = await accounts.create(ctx, { name: 'shared', subscriptionId: 'shared', azureTenantId: 'tenant',
      source: 'sp-secret', spClientId: 'app-principal', spSecretEnc: 'fake-not-used', isDefault: true }, 1);
    const name = 'vm' + randomUUID().replace(/-/g, ''), resourceId = `/subscriptions/shared/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${name}`;
    live = { azureId: resourceId, name, resourceGroup: 'rg', region: 'eastus', size: 'D2s_v5', priority: 'spot', powerState: 'running', vmId: 'vm-one',
      tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: account.spOrgNonce } };
    const source: EventSourceDoc = { _id: 'es' + randomUUID().replace(/-/g, ''), orgId: ctx.orgId, accountId: account._id,
      provider: 'azure', subscriptionId: 'shared', authMode: 'eventgrid-secret', ingestSecretId: 'fixture-version',
      ingestSecretEnc: app.get(CryptoService).encrypt('capture-fixture-secret'), expectedSubscriptionName: 'capture-sub', status: 'active', createdAt: new Date() };
    await sources.insert(source); await causes.observe(ctx, { observationId: 'authorized-history', accountId: account._id,
      resourceId, vmId: 'vm-one', at: new Date('2026-11-03T10:00:00Z'), ownership: 'owned', priority: 'spot' });
    const payload = [{ id: 'event-one', eventType: 'Notification', subject: resourceId, eventTime: '2026-11-03T10:01:00Z',
      data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded', resourceHealthReason: SPOT_PREEMPTION_REASONS[0],
        resourceInfo: { properties: { reasonType: 'PlatformInitiated', summary: 'summary is not the cause reason' } } } }];
    const post = (secret = 'capture-fixture-secret', body: object = payload) => request(app.getHttpServer()).post(`/api/ingest/azure/${source._id}`)
      .set('x-spot-secret', secret).set('aeg-subscription-name', 'capture-sub').send(body);
    const record = () => records.get(ctx.orgId, recordIdOf(source._id, 'event-one'));
    return { ctx, account, source, resourceId, payload, post, record, live: live! };
  }
  const count = (ctx: OrgContext) => store.for(ctx.orgId).collection('stop_evidence').countDocuments({});
  async function resume(h: Awaited<ReturnType<typeof harness>>, owner = 'resumed') {
    const row = (await h.record())!;
    const claimed = await records.claimForDrain(h.ctx.orgId, row._id, owner, new Date(), new Date(Date.now() + 60000), false);
    expect(claimed).not.toBeNull(); await events.drainStoredRecord(claimed!);
  }
  it('captures historical down facts despite a running VM, preserving separate health fields and redelivery identity', async () => {
    const h = await harness(); await h.post().expect(200);
    const first = await h.record(); expect(first).toMatchObject({ state: 'superseded', stopCapturePending: false });
    expect(first?.stopCapture?.evidenceIds).toHaveLength(2); expect(first?.stopCapture?.recordedAt).toBeInstanceOf(Date);
    expect(await count(h.ctx)).toBe(2);
    const health = await store.for(h.ctx.orgId).collection('stop_evidence').findOne({ 'item.kind': 'health' });
    expect(health?.item.health).toMatchObject({ reasonType: 'PlatformInitiated', summary: 'summary is not the cause reason' });
    await h.post().expect(200); expect(await count(h.ctx)).toBe(2); expect((await h.record())?.stopCapture).toEqual(first?.stopCapture);
    expect(await store.for(h.ctx.orgId).collection('audit').countDocuments({ action: 'evicted' })).toBe(0);
  });
  it('the durable source captures and resumes an applied eviction without either legacy marker or legacy eviction audit', async () => {
    const h = await harness(); h.live.powerState = 'deallocated';
    const legacy = jest.spyOn(MongoVmsRepo.prototype, 'setEvicted').mockRejectedValue(new Error('legacy marker writer'));
    await h.post().expect(200);
    const row = (await h.record())!; expect(row).toMatchObject({ state: 'applied', kind: 'evicted', stopCapturePending: false });
    expect(row.stopCapture?.evidenceIds).toHaveLength(2);
    await mongo.tenantDbForOrgStore().collection(eventRecordsCollectionName(h.ctx.orgId)).updateOne({ _id: row._id as never },
      { $set: { state: 'processing', decidedState: 'applied', leaseOwner: null, leaseExpiresAt: null } });
    await resume(h);
    expect((await h.record())?.state).toBe('applied'); expect(legacy).not.toHaveBeenCalled();
    expect(await store.for(h.ctx.orgId).collection('audit').countDocuments({ action: 'evicted' })).toBe(0);
    expect(await count(h.ctx)).toBe(2);
  });

  it('acknowledges expired capture receipts with a coverage limitation instead of recreating provider evidence', async () => {
    const h = await harness(); await h.post().expect(200);
    const tenant = store.for(h.ctx.orgId), rows = await tenant.collection('stop_evidence').find({}).toArray();
    // Coherent post-reclamation fixture; actual janitor atomicity is exercised by the horizon suite.
    for (const row of rows) await tenant.collection('stop_capture_receipts').insertOne({ _id: row._id, orgId: h.ctx.orgId,
      accountId: row.accountId, resourceId: row.resourceId, digest: row.digest, receivedAt: row.receivedAt,
      horizon: new Date(Date.now() - 90 * 86400000) });
    await tenant.collection('stop_evidence').deleteMany({}); await tenant.collection('stop_assignments').deleteMany({});
    const record = (await h.record())!;
    await mongo.tenantDbForOrgStore().collection(eventRecordsCollectionName(h.ctx.orgId)).updateOne({ _id: record._id as never },
      { $set: { state: 'processing', decidedState: null, stopCapturePending: true, leaseOwner: null, leaseExpiresAt: null }, $unset: { stopCapture: '' } });
    await resume(h);
    expect((await h.record())?.stopCapture).toMatchObject({ limitations: expect.arrayContaining(['retention-horizon']) });
    expect((await h.record())?.stopCapturePending).toBe(false); expect(await count(h.ctx)).toBe(0);
  });

  it('bad authentication never creates a capture task or admits evidence', async () => {
    const h = await harness(); await h.post('wrong-secret').expect(401);
    expect(await h.record()).toBeNull(); expect(await count(h.ctx)).toBe(0);
  });
  it('foreign subscription or nonce is rejected without cause admission or an outstanding capture obligation', async () => {
    const h = await harness(); h.payload[0].subject = h.resourceId.replace('/shared/', '/foreign/');
    await h.post().expect(200); expect(await h.record()).toMatchObject({ state: 'rejected', stopCapturePending: false }); expect(await count(h.ctx)).toBe(0);
    const other = await harness(); other.live.tags[TAG.spotOrg] = 'foreign-nonce'; await other.post().expect(200);
    expect(await other.record()).toMatchObject({ state: 'rejected', stopCapturePending: false }); expect(await count(other.ctx)).toBe(0);
  });
  it('crash after normalized ACK insertion leaves discoverable capture work even before the dedupe hash exists', async () => {
    const h = await harness(), fault = jest.spyOn(dedupe, 'claim').mockRejectedValueOnce(Error('after ACK fixture crash'));
    try { await h.post().expect(500); } finally { fault.mockRestore(); }
    expect(await h.record()).toMatchObject({ state: 'pending', stopCapturePending: true }); expect(await count(h.ctx)).toBe(0);
    expect((await records.listPending(h.ctx.orgId, 10)).map(r => r._id)).toContain((await h.record())!._id);
    await resume(h); expect(await count(h.ctx)).toBe(2); expect(await h.record()).toMatchObject({ state: 'superseded', stopCapturePending: false });
  });
  it('partial evidence and receipt roll back together; a disabled source can finish its already authenticated task', async () => {
    const h = await harness(), original = causes.capture.bind(causes);
    const fault = jest.spyOn(causes, 'capture').mockImplementationOnce(async (...args) => { await original(...args); throw Error('capture transaction abort'); });
    try { await h.post().expect(500); } finally { fault.mockRestore(); }
    expect(await count(h.ctx)).toBe(0); expect((await h.record())?.stopCapture).toBeUndefined();
    expect(await h.record()).toMatchObject({ state: 'pending', stopCapturePending: true });
    await sources.setStatus(h.ctx.orgId, h.source._id, 'disabled'); await resume(h);
    expect(await count(h.ctx)).toBe(2); expect((await h.record())?.stopCapture?.evidenceIds).toHaveLength(2);
  });
  it('a takeover between fresh API read and capture prevents the stale inline owner from admitting facts', async () => {
    const h = await harness(); let once = false;
    onRead = async () => { if (once) return; once = true; const row = (await h.record())!;
      await records.claimForDrain(h.ctx.orgId, row._id, 'new-owner', new Date(), new Date(Date.now() + 60000), false); };
    await h.post().expect(200); expect(await count(h.ctx)).toBe(0); expect((await h.record())?.stopCapture).toBeUndefined();
    onRead = null; await events.drainStoredRecord((await h.record())!); expect(await count(h.ctx)).toBe(2);
  });
  it('account nonce changing during the fresh read invalidates capture even when the old live snapshot passed the gate', async () => {
    const h = await harness(); onRead = async () => {
      await store.for(h.ctx.orgId).collection<AccountDoc>('accounts').updateOne({ _id: h.account._id }, { $set: { spOrgNonce: 'changed-nonce' } });
    };
    await h.post().expect(500); expect(await count(h.ctx)).toBe(0); expect((await h.record())?.stopCapture).toBeUndefined();
    expect((await h.record())?.stopCapturePending).toBe(true);
  });
  it('an expired current lease admits no facts; pending capture survives 99 attempts and resumes after a new claim', async () => {
    const h = await harness(); live = null; await h.post().expect(200); const row = (await h.record())!;
    const expired = await records.claimForDrain(h.ctx.orgId, row._id, 'expired', new Date(), new Date(Date.now() - 1000), false);
    expect(await capture.capture(h.ctx, h.source, h.account, expired!, h.live)).toBe(false); expect(await count(h.ctx)).toBe(0);
    expect(decideDrainClaim({ ...row, attempts: 99, receivedAt: new Date(0) }, Date.now(), 1000).action).toBe('claim');
    live = h.live; await resume(h, 'new-after-expiry'); expect(await count(h.ctx)).toBe(2);
  });
  it('failure after receipt insertion rolls back both facts and receipt; replay admits exactly one copy', async () => {
    const h = await harness(), original = records.recordStopCapture.bind(records);
    const fault = jest.spyOn(records, 'recordStopCapture').mockImplementationOnce(async (...args) => { await original(...args); throw Error('after receipt abort'); });
    try { await h.post().expect(500); } finally { fault.mockRestore(); }
    expect(await count(h.ctx)).toBe(0); expect((await h.record())?.stopCapture).toBeUndefined(); expect((await h.record())?.stopCapturePending).toBe(true);
    await resume(h); expect(await count(h.ctx)).toBe(2); expect((await h.record())?.stopCapture?.evidenceIds).toHaveLength(2);
  });
  it('source routing changing during the fresh read is fenced before any facts are admitted', async () => {
    const h = await harness(); onRead = async () => {
      await mongo.registryCollection<EventSourceDoc>('event_sources').updateOne({ _id: h.source._id }, { $set: { subscriptionId: 'foreign' } });
    };
    await h.post().expect(500); expect(await count(h.ctx)).toBe(0); expect((await h.record())?.stopCapture).toBeUndefined();
  });
  it('a changed stored normalized payload cannot replace an already captured immutable receipt', async () => {
    const h = await harness(); await h.post().expect(200); const row = (await h.record())!, receipt = row.stopCapture;
    await records.setState(h.ctx.orgId, row._id, { state: 'processing', decidedState: null, stopCapturePending: true,
      normalized: { ...row.normalized, status: 'Failed' } });
    await expect(capture.capture(h.ctx, h.source, h.account, (await h.record())!, h.live)).rejects.toThrow('facts changed');
    expect(await count(h.ctx)).toBe(2); expect((await h.record())?.stopCapture).toEqual(receipt);
  });
  it('missing configured app identity does not turn an unidentified caller into a proven customer action', async () => {
    const h = await harness();
    await store.for(h.ctx.orgId).collection<AccountDoc>('accounts').updateOne({ _id: h.account._id }, { $unset: { spClientId: '' } });
    await h.post('capture-fixture-secret', [{ ...h.payload[0], data: { ...h.payload[0].data, caller: 'unresolved-principal' } }]).expect(200);
    const operation = await store.for(h.ctx.orgId).collection('stop_evidence').findOne({ 'item.kind': 'operation' });
    expect(operation?.item.operation.caller).toBe('absent');
  });
  it('invalid provider occurrence time receives an explicit limitation receipt, never receipt-time cause evidence', async () => {
    const h = await harness(); h.payload[0].eventTime = 'not-a-time'; await h.post().expect(200);
    const row = await h.record(); expect(row?.occurredAt).toBeNull(); expect(row?.stopCapturePending).toBe(false);
    expect(row?.stopCapture?.evidenceIds).toEqual([]); expect(row?.stopCapture?.limitations).toContain('invalid-occurrence-or-facts');
    expect(await count(h.ctx)).toBe(0);
  });
  async function priorMirror(h: Awaited<ReturnType<typeof harness>>) {
    await store.for(h.ctx.orgId).collection('vms').insertOne({ _id: 'prior-mirror' as never, orgId: h.ctx.orgId,
      accountId: h.account._id, azureId: h.resourceId, name: h.live.name, vmId: 'vm-one',
      vmIdSeenAt: new Date('2026-11-03T10:00:00Z'), powerState: 'running', observedPowerVersion: 0 });
  }
  it('fresh nonce loss closes only the prior own mirror history, without retaining foreign facts or changing power', async () => {
    const h = await harness(); await priorMirror(h); h.live.tags[TAG.spotOrg] = 'foreign-nonce';
    await h.post().expect(200);
    expect(await h.record()).toMatchObject({ state: 'rejected', stopCapturePending: false,
      stopCapture: { evidenceIds: [], limitations: ['ownership-lost:history-only'] } });
    expect(await count(h.ctx)).toBe(0);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(1);
    const mirror = await app.get(MongoVmsRepo).getByAzureId(h.ctx, h.resourceId);
    expect(mirror).toMatchObject({ vmId: 'vm-one', powerState: 'running', observedPowerVersion: 0 });
    await h.post().expect(200);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(1);
  });
  it('record takeover during the read prevents stale ownership loss history', async () => {
    const h = await harness(); await priorMirror(h); h.live.tags[TAG.spotOrg] = 'foreign-nonce';
    onRead = async () => { const row = (await h.record())!;
      await records.claimForDrain(h.ctx.orgId, row._id, 'loss-takeover', new Date(), new Date(Date.now() + 60000), false); };
    await h.post().expect(200);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(0);
    expect((await h.record())?.stopCapture).toBeUndefined();
    onRead = null; await events.drainStoredRecord((await h.record())!);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(1);
  });
  it('credential rotation during the read refuses history and leaves capture pending for retry', async () => {
    const h = await harness(); await priorMirror(h); h.live.tags[TAG.spotOrg] = 'foreign-nonce';
    onRead = async () => { await store.for(h.ctx.orgId).collection('accounts').updateOne({ _id: h.account._id } as never,
      { $set: { credentialGeneration: 'rotated' } }); };
    await h.post().expect(500);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(0);
    expect(await h.record()).toMatchObject({ state: 'pending', stopCapturePending: true });
  });
  it('an unreachable fresh read does not invent source disappearance or close prior history', async () => {
    const h = await harness(); await priorMirror(h); live = null; await h.post().expect(200);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(0);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ until: null })).toBe(1);
    expect(await h.record()).toMatchObject({ state: 'pending', stopCapturePending: true });
  });
  it('a crash after the history receipt rolls history and capture receipt back together', async () => {
    const h = await harness(); await priorMirror(h); h.live.tags[TAG.spotOrg] = 'foreign-nonce';
    const original = records.recordStopCapture.bind(records);
    const fault = jest.spyOn(records, 'recordStopCapture').mockImplementationOnce(async (...args) => {
      await original(...args); throw Error('loss receipt crash');
    });
    try { await h.post().expect(500); } finally { fault.mockRestore(); }
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(0);
    expect((await h.record())?.stopCapture).toBeUndefined();
    expect(await h.record()).toMatchObject({ state: 'pending', stopCapturePending: true });
    await resume(h);
    expect(await store.for(h.ctx.orgId).collection('stop_history').countDocuments({ ownership: 'mismatch' })).toBe(1);
  });

});
