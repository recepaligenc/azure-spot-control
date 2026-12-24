process.env.COST_SNAPSHOT_DISABLED = '1';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SchedulerRegistry } from '@nestjs/schedule';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService, type OrgContext } from '../src/org/org.service';
import { AuthService } from '../src/auth/auth.service';
import { seedUser } from './seed-user';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { StopRuntimeMode } from '../src/mt-events/stop-runtime/runtime-mode';
import { StopRuntimeScheduler } from '../src/mt-events/stop-runtime/runtime-scheduler';
import { ProviderStopCapture } from '../src/mt-events/stop-runtime/provider-capture';
import { WorkerStopObservation } from '../src/mt-events/stop-runtime/worker-observation';
import { MtEventsService } from '../src/mt-events/mt-events.service';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { eventRecordsCollectionName } from '../src/mt-events/event-store';
import { assertMongoIfRequired } from './mongo-guard';

const resourceId = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/enabled';
describe('Durable runtime enabled — actual AppModule DI, scheduler, guarded HTTP and activation refusal', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, scheduler: StopRuntimeScheduler;
  let agent: ReturnType<typeof request.agent>, ctx: OrgContext, groupId: string, previousMode: string | undefined;
  beforeAll(async () => {
    previousMode = process.env.STOP_RUNTIME_MODE; process.env.STOP_RUNTIME_MODE = 'durable-v1';
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init();
    mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); store = app.get(OrgStore);
    const password = 'Fixture-Only-Enabled!'; await seedUser(app, 'enabled-user', await AuthService.hash(password), 'operator');
    agent = request.agent(app.getHttpServer());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username: 'enabled-user', password }).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'enabled-org' }).expect(201)).body.orgId;
    ctx = { orgId, userId: 'enabled-user', role: 'org-admin', subtreeIds: [orgId] };
    scheduler = app.get(StopRuntimeScheduler);
    const causes = app.get(DurableCauseStore);
    await causes.observe(ctx, { observationId: 'owned', accountId: 'account', resourceId, vmId: 'vm-one',
      at: new Date('2026-11-01T00:00:00Z'), ownership: 'owned', priority: 'spot' });
    groupId = (await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'stop',
      facts: { kind: 'worker', occurredAt: '2026-11-01T00:01:00Z', worker: { transition: 'running->down' } } })).event.groupId;
  }, 60000);
  afterAll(async () => { await app?.close(); if (previousMode === undefined) delete process.env.STOP_RUNTIME_MODE; else process.env.STOP_RUNTIME_MODE = previousMode; });
  it('refuses legacy rollback after durable capture even before the first publication exists', async () => {
    const tenant = store.for(ctx.orgId);
    expect(await tenant.collection('stop_publications').countDocuments({})).toBe(0);
    expect(await tenant.collection('stop_evidence').countDocuments({})).toBe(1);
    process.env.STOP_RUNTIME_MODE = 'legacy'; const legacyMode = new StopRuntimeMode(); process.env.STOP_RUNTIME_MODE = 'durable-v1';
    const rollback = new StopRuntimeScheduler(legacyMode, mongo, store, app.get(OrgService), app.get(SchedulerRegistry));
    await expect(rollback.validateActivation()).rejects.toThrow('reviewed rollback migration');
    expect(await tenant.collection('stop_publications').countDocuments({})).toBe(0);
    expect(await tenant.collection('stop_evidence').countDocuments({})).toBe(1);
    expect(await tenant.collection('stop_groups').findOne({ _id: groupId } as never)).toMatchObject({ pending: true });
    await scheduler.validateActivation();
  });
  it('injects the same enabled composition into both producers and drains real publication/effects without legacy marker calls', async () => {
    expect(app.get(StopRuntimeMode).enabled).toBe(true);
    expect((app.get(MtEventsService) as unknown as { stopCapture: unknown }).stopCapture).toBe(app.get(ProviderStopCapture));
    expect((app.get(MtReconcileService) as unknown as { stopObservations: unknown }).stopObservations).toBe(app.get(WorkerStopObservation));
    const legacy = jest.spyOn(MongoVmsRepo.prototype, 'setEvicted').mockRejectedValue(new Error('legacy writer must not run'));
    try {
      await scheduler.validateActivation();
      for (let i = 0; i < 50; i++) { await scheduler.runOnce(); if (scheduler.getStatus().lastOutcome === 'idle') break; if (i === 49) throw Error('Enabled runtime did not settle'); }
      expect(scheduler.getStatus()).toMatchObject({ enabled: true, armed: false, running: false, lastOutcome: 'idle' });
      expect(legacy).not.toHaveBeenCalled();
    } finally { legacy.mockRestore(); }
    const group = await store.for(ctx.orgId).collection('stop_groups').findOne({ _id: groupId } as never);
    expect(group).toMatchObject({ pending: false }); expect(group?.appliedEffectSequence).toBe(group?.nextEffectSequence);
    expect(await store.for(ctx.orgId).collection('audit').countDocuments({ action: 'stop-cause-corrected' })).toBe(1);
    expect(await store.for(ctx.orgId).collection('audit').countDocuments({ action: 'evicted' })).toBe(0);
  });
  it('serves exact durable summary and typed notifications through real authenticated HTTP', async () => {
    const summary = await agent.get('/api/mt/eviction').expect(200);
    expect(summary.body).toMatchObject({ evictions30d: 0, causeCoverage: { provenance: 'durable', coverage: 'retained', groups: 1 } });
    const notices = await agent.get('/api/mt/notifications').expect(200);
    expect(notices.body).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'health', stopCause: expect.objectContaining({ status: 'durable', classification: 'interrupted' }) })]));
    await request(app.getHttpServer()).get('/api/mt/eviction').expect(401);
  });
  it('binds box counts to its current incarnation and refuses unknown IDs, query injection and foreign boxes', async () => {
    const vms = store.for(ctx.orgId).collection('vms');
    await vms.insertOne({ _id: 'mirror' as never, orgId: ctx.orgId, accountId: 'account', azureId: resourceId, vmId: 'vm-one' });
    expect((await agent.get('/api/mt/stop-causes/vm/mirror').expect(200)).body).toMatchObject({ provenance: 'durable', groups: 1 });
    await vms.updateOne({ _id: 'mirror' as never }, { $set: { vmId: 'vm-two' } });
    expect((await agent.get('/api/mt/stop-causes/vm/mirror').expect(200)).body).toMatchObject({ provenance: 'durable', groups: 0, coverage: 'none' });
    await vms.updateOne({ _id: 'mirror' as never }, { $unset: { vmId: '' } });
    expect((await agent.get('/api/mt/stop-causes/vm/mirror').expect(200)).body)
      .toMatchObject({ provenance: 'durable', groups: 0, coverage: 'none', confirmed: 0 });
    await agent.get('/api/mt/stop-causes/vm/foreign-box').expect(404);
    await agent.get('/api/mt/stop-causes/vm/mirror?orgId=foreign').expect(400);
    await request(app.getHttpServer()).get('/api/mt/stop-causes/vm/mirror').expect(401);
  });

  it('refuses unsupported pre-release publications and an unreviewed rollback to legacy writers', async () => {
    const publications = store.for(ctx.orgId).collection('stop_publications');
    await publications.updateMany({}, { $unset: { revisionIdentityVersion: '' } });
    await expect(scheduler.validateActivation()).rejects.toThrow('explicit legacy schema migration');
    await publications.updateMany({}, { $set: { revisionIdentityVersion: 1 } });
    process.env.STOP_RUNTIME_MODE = 'legacy'; const legacyMode = new StopRuntimeMode(); process.env.STOP_RUNTIME_MODE = 'durable-v1';
    const rollback = new StopRuntimeScheduler(legacyMode, mongo, store, app.get(OrgService), app.get(SchedulerRegistry));
    await expect(rollback.validateActivation()).rejects.toThrow('reviewed rollback migration');
  });
  it('refuses pending legacy Azure work instead of mixing its old consequences into the enabled runtime', async () => {
    const records = mongo.tenantDbForOrgStore().collection(eventRecordsCollectionName(ctx.orgId));
    await records.insertOne({ _id: 'legacy' as never, orgId: ctx.orgId, state: 'processing', vmAzureId: resourceId, normalized: { provider: 'azure' } });
    await expect(scheduler.validateActivation()).rejects.toThrow('legacy Azure event work');
    await records.deleteOne({ _id: 'legacy' as never });
    await scheduler.validateActivation();
  });
});
