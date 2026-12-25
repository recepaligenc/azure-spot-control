import { Test } from '@nestjs/testing';
import { SchedulerRegistry } from '@nestjs/schedule';
import { OrgService } from '../src/org/org.service';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { OutboxRelayRepo, type RelayDoc } from '../src/org/mt-domains/outbox-relay.repo';
import { OutboxRelayService, OUTBOX_RELAY_CONFIG } from '../src/org/mt-domains/outbox-relay.service';
import { OUTBOX_PUBLISHER } from '../src/org/mt-domains/kafka-outbox.publisher';
import { eventBytes } from '../src/org/mt-domains/outbox-policy';
import { seedUser } from './seed-user';
import { AuthService } from '../src/auth/auth.service';
import { assertMongoIfRequired } from './mongo-guard';
import type { OrgContext } from '../src/org/org.service';

describe('durable outbox relay real Mongo/HTTP', () => {
  let app: INestApplication; let mongo: MongoService; let store: OrgStore; let repo: OutboxRelayRepo; let relay: OutboxRelayService;
  let ctx: OrgContext; let agent: ReturnType<typeof request.agent>; let csrf: string;
  const send = jest.fn(async () => ({ topic: 'idlezero.domain-events.v1', partition: 0, offset: '1' }));
  let seq = 0;
  const rows = (orgId = ctx.orgId) => store.for(orgId).collection<RelayDoc>('outbox');
  const insert = async (invalid = false) => {
    const id = 'event' + ++seq;
    const doc: RelayDoc = { _id: id, orgId: ctx.orgId, type: 'domain.unverified.v1', createdAt: new Date().toISOString(), state: 'pending',
      payload: { eventId: id, orgId: ctx.orgId, domainId: 'domain1', ownershipEpoch: 1, type: 'domain.unverified.v1', domain: 'example.test', reason: 'released', correlationId: 'c1', at: new Date().toISOString() } };
    if (invalid) doc.payload.ownershipEpoch = -1;
    await rows().insertOne(doc); return doc;
  };
  beforeAll(async () => {
    // No timer: drive the same real service explicitly with its config enabled only for this test.
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OUTBOX_RELAY_CONFIG).useValue({ enabled: false, brokers: [], intervalMs: 2000 })
      .overrideProvider(OUTBOX_PUBLISHER).useValue({ publish: send, close: async () => {} }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init();
    mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    // Other suites in this worker may leave deliberate malformed org fixtures. This suite drives an all-org worker;
    // establish its own clean database, as the shared wired harness does, before asserting exact outcomes.
    if (mongo.isConnected()) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    store = app.get(OrgStore); repo = app.get(OutboxRelayRepo); relay = app.get(OutboxRelayService);
    await seedUser(app, 'relay-admin', await AuthService.hash('Sup3r-Secret-Pw!'), 'operator');
    agent = request.agent(app.getHttpServer()); csrf = (await agent.get('/api/auth/csrf')).body.csrfToken;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username: 'relay-admin', password: 'Sup3r-Secret-Pw!' }).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Relay Org' }).expect(201)).body.orgId;
    ctx = { orgId, userId: 'relay-actor', role: 'org-admin', subtreeIds: [orgId] }; await store.ensureProvisioned(orgId);
  });
  beforeEach(async () => { await rows().deleteMany({}); send.mockClear(); });
  afterAll(async () => { await app?.close(); });

  it('boots real composition root and defaults off without a broker', async () => {
    expect(await relay.runOnce()).toEqual([]);
    expect((await agent.get('/api/v1/mt/domain-outbox').expect(200)).body.enabled).toBe(false);
    await request(app.getHttpServer()).get('/api/v1/mt/domain-outbox').expect(401);
  });
  const driven = () => new OutboxRelayService(repo, mongo, app.get(OrgService), app.get(SchedulerRegistry),
    { publish: send, close: async () => {} }, { enabled: true, intervalMs: 2000, brokers: ['localhost:29094'] });
  it('real service dispatches accepted sends and durably defers unknown responses', async () => {
    const doc = await insert(); const worker = driven();
    expect(await worker.runOnce()).toContain('dispatched');
    expect(send).toHaveBeenCalledWith(ctx.orgId, doc._id, expect.any(String));
    await insert(); send.mockRejectedValueOnce(new Error('response lost after send'));
    expect(await worker.runOnce()).toContain('retry-scheduled');
    const state = await repo.status(ctx.orgId); expect(state.pending).toBe(1); expect(state.quarantined).toBe(0);
    expect(await worker.runOnce()).toEqual([]); await worker.onModuleDestroy();
  });
  it('bad source identity is quarantined before sending, without leaking its payload', async () => {
    const doc = await insert(); await rows().updateOne({ _id: doc._id }, { $set: { 'payload.orgId': 'foreign' } });
    const worker = driven(); expect(await worker.runOnce()).toContain('quarantined'); expect(send).not.toHaveBeenCalled();
    await worker.onModuleDestroy();
  });
  it('shutdown drains held publication, blocks new passes, and closes publisher last', async () => {
    await insert(); let release!: () => void; let entered!: () => void;
    const ready = new Promise<void>(r => { entered = r; }); const held = new Promise<void>(r => { release = r; });
    const close = jest.fn(async () => {});
    const worker = new OutboxRelayService(repo, mongo, app.get(OrgService), app.get(SchedulerRegistry),
      { publish: async () => { entered(); await held; return { topic: 'x', partition: 0, offset: '1' }; }, close },
      { enabled: true, intervalMs: 2000, brokers: [] });
    const pass = worker.runOnce(); await ready; const shutdown = worker.onModuleDestroy();
    await Promise.resolve(); expect(close).not.toHaveBeenCalled(); expect(await worker.runOnce()).toEqual([]);
    release(); await pass; await shutdown; expect(close).toHaveBeenCalledTimes(1); expect(await worker.runOnce()).toEqual([]);
  });
  it('two instances claim once; expired owners cannot ack, defer or quarantine', async () => {
    const doc = await insert(); const claimed = await Promise.all([repo.claim(ctx.orgId), repo.claim(ctx.orgId)]);
    expect(claimed.filter(Boolean)).toHaveLength(1); const stale = claimed.find(Boolean)!;
    await rows().updateOne({ _id: doc._id }, { $set: { 'relay.leaseUntil': new Date(0) } });
    expect(await repo.acknowledge(ctx.orgId, stale, { topic: 'x', partition: 0, offset: '1' })).toBe(false);
    expect(await repo.defer(ctx.orgId, stale, 1000)).toBe(false); expect(await repo.quarantine(ctx.orgId, stale, 'invalid-event')).toBe(false);
    const fresh = (await repo.claim(ctx.orgId))!; expect(fresh.relay!.leaseToken).not.toBe(stale.relay!.leaseToken);
    expect(await repo.acknowledge(ctx.orgId, fresh, { topic: 'x', partition: 0, offset: '1' })).toBe(true);
  });
  it('restart after send before ack preserves eventId and pending recovery', async () => {
    const doc = await insert(); const first = (await repo.claim(ctx.orgId))!;
    await send(); // accepted external write; simulated process dies before acknowledge
    expect((await rows().findOne({ _id: doc._id }))!.state).toBe('pending');
    await rows().updateOne({ _id: doc._id }, { $set: { 'relay.leaseUntil': new Date(0) } });
    const restarted = new OutboxRelayRepo(store, mongo, app.get(MongoAuditRepo));
    const second = (await restarted.claim(ctx.orgId))!;
    expect(JSON.parse(eventBytes(ctx.orgId, second)).eventId).toBe(doc._id);
    expect(second.relay!.attempts).toBe(2); expect(await restarted.acknowledge(ctx.orgId, second, await send())).toBe(true);
  });
  it('retry due time persists, prevents tight retry, and survives new repo instance', async () => {
    await insert(); const first = (await repo.claim(ctx.orgId))!;
    expect(await repo.defer(ctx.orgId, first, 300_000)).toBe(true); expect(await repo.claim(ctx.orgId)).toBeNull();
    const restored = (await rows().findOne({ _id: first._id }))!; expect(restored.relay!.code).toBe('broker-unavailable');
    await rows().updateOne({ _id: first._id }, { $set: { 'relay.nextAttemptAt': new Date(0) } });
    expect((await new OutboxRelayRepo(store, mongo, app.get(MongoAuditRepo)).claim(ctx.orgId))!.relay!.attempts).toBe(2);
  });
  it('poison remains durable; one failure fact feeds the real notification center; API hides payload', async () => {
    const doc = await insert(true); const claimed = (await repo.claim(ctx.orgId))!;
    expect(await repo.quarantine(ctx.orgId, claimed, 'invalid-event')).toBe(true);
    expect(await repo.quarantine(ctx.orgId, claimed, 'invalid-event')).toBe(false);
    const state = (await agent.get('/api/v1/mt/domain-outbox').expect(200)).body;
    expect(state.quarantined).toBe(1); expect(state.failed[0]).toMatchObject({ id: doc._id, revision: 1, code: 'invalid-event' });
    expect(JSON.stringify(state)).not.toContain('example.test');
    const notices = (await agent.get('/api/mt/notifications').expect(200)).body;
    expect(notices.some((n: { text: string; kind: string }) => n.kind === 'health' && n.text.includes('failed-event queue'))).toBe(true);
    expect(await repo.claim(ctx.orgId)).toBeNull();
  });
  it('audit failure rolls quarantine back instead of leaving a silent dead letter', async () => {
    await insert(); const row = (await repo.claim(ctx.orgId))!;
    const broken = new OutboxRelayRepo(store, mongo, { append: async () => { throw new Error('audit down'); } } as unknown as MongoAuditRepo);
    await expect(broken.quarantine(ctx.orgId, row, 'invalid-event')).rejects.toThrow('audit down');
    expect((await rows().findOne({ _id: row._id }))!.state).toBe('pending');
  });
  it('corrupt stamps stay unpublished and are counted without exposing foreign data', async () => {
    const doc = await insert(); await rows().updateOne({ _id: doc._id }, { $set: { orgId: 'foreign-stamp' } });
    expect(await repo.claim(ctx.orgId)).toBeNull();
    const state = (await agent.get('/api/v1/mt/domain-outbox').expect(200)).body;
    expect(state.integrityBlocked).toBe(1); expect(JSON.stringify(state)).not.toContain('foreign-stamp');
  });
  it('poison diagnostics never return invalid IDs/types/codes/timestamps or payloads', async () => {
    const doc = await insert(); await rows().deleteOne({ _id: doc._id });
    await rows().insertOne({ ...doc, _id: 'secret\nidentifier', type: 'secret\ntype' as never, createdAt: 'secret-time', state: 'quarantined',
      relay: { attempts: 1, leaseToken: null, leaseUntil: null, nextAttemptAt: null, quarantineRevision: 1, code: 'secret-code' } });
    const state = (await agent.get('/api/v1/mt/domain-outbox').expect(200)).body;
    expect(state.failed[0]).toMatchObject({ id: null, type: 'unsupported', code: 'invalid-event', createdAt: null });
    expect(JSON.stringify(state)).not.toContain('secret');
  });
  it('HTTP manual replay succeeds once and revoked membership role applies immediately', async () => {
    const doc = await insert(); await repo.quarantine(ctx.orgId, (await repo.claim(ctx.orgId))!, 'invalid-event');
    await agent.post(`/api/v1/mt/domain-outbox/${doc._id}/retry`).set('x-csrf-token', csrf).send({ revision: 1, reason: 'fixed consumer deployment' }).expect(204);
    const memberships = mongo.registryCollection('memberships');
    const membership = await memberships.findOne({ orgId: ctx.orgId }); expect(membership).not.toBeNull();
    await memberships.updateOne({ _id: membership!._id }, { $set: { role: 'auditor' } });
    try {
      await agent.get('/api/v1/mt/domain-outbox').expect(403);
      await agent.post(`/api/v1/mt/domain-outbox/${doc._id}/retry`).set('x-csrf-token', csrf).send({ revision: 1, reason: 'denied' }).expect(403);
    } finally { await memberships.updateOne({ _id: membership!._id }, { $set: { role: membership!.role } }); }
  });
  it('operator replay is CAS/audited, preserves payload; old revision and cross-org access refuse', async () => {
    const doc = await insert(); await repo.quarantine(ctx.orgId, (await repo.claim(ctx.orgId))!, 'invalid-event');
    const other: OrgContext = { ...ctx, orgId: 'ootherrelay', subtreeIds: ['ootherrelay'] }; await store.ensureProvisioned(other.orgId);
    await expect(relay.retry(other, doc._id, 1, 'repaired')).rejects.toMatchObject({ status: 404 });
    await expect(relay.retry({ ...ctx, role: 'auditor' }, doc._id, 1, 'repaired')).rejects.toMatchObject({ status: 403 });
    const results = await Promise.allSettled([relay.retry(ctx, doc._id, 1, 'consumer repaired'), relay.retry(ctx, doc._id, 1, 'duplicate press')]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await rows().findOne({ _id: doc._id }))!.payload).toEqual(doc.payload);
    await agent.post(`/api/v1/mt/domain-outbox/${doc._id}/retry`).set('x-csrf-token', csrf).send({ revision: 1, reason: 'old' }).expect(409);
    await agent.post(`/api/v1/mt/domain-outbox/${doc._id}/retry`).set('x-csrf-token', csrf).send({ revision: 0, reason: '' }).expect(400);
    await agent.post(`/api/v1/mt/domain-outbox/${doc._id}/retry`).send({ revision: 1, reason: 'no CSRF' }).expect(403);
  });
});
