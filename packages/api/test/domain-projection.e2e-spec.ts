import request from 'supertest';
import { Kafka, type Consumer } from 'kafkajs';
import { DomainProjectionConsumer } from '../src/mt-activator/domain-projection.consumer';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { DefaultWakeStore } from '../src/mt-activator/wake-store';
import { DomainProjectionService } from '../src/mt-activator/domain-projection.service';
import { DomainBindingMaterializer, PermanentProjectionError } from '../src/mt-activator/domain-binding-materializer';
import { HostRegistryRepo } from '../src/mt-activator/host-registry.repo';
import { MtActivatorModule } from '../src/mt-activator/mt-activator.module';
import type { DomainEventV1 } from '@idlezero/contracts';
import { adminOfNewOrg, seedUsers, type Actor } from './box-templates-harness';
import { assertMongoIfRequired } from './mongo-guard';

describe('M6 consumer — real Mongo effects, ordering, isolation and durable replay', () => {
  let app: INestApplication, mongo: MongoService, source: OrgStore, service: DomainProjectionService, actor: Actor;
  let wake: DefaultWakeStore, registry: HostRegistryRepo;
  const material = { read: jest.fn(async () => ({ upstream: { scheme: 'https' as const, addr: '10.4.0.5', port: 443 }, signatureKid: 'fixture-key' })) };
  let sequence = 0;
  const base = () => ({ eventId: `m6-${++sequence}`, orgId: actor.orgId, domainId: 'domain1', ownershipEpoch: 1, correlationId: 'fixture', at: new Date().toISOString() });
  const verified = (epoch = 1): DomainEventV1 => ({ ...base(), type: 'domain.verified.v1', accountId: 'account1', domain: 'example.test', apexKind: 'subdomain', ownershipEpoch: epoch });
  const mapped = (revision = 1, epoch = 1): DomainEventV1 => ({ ...base(), type: 'domain.box-mapped.v1', accountId: 'account1', host: 'box.example.test', boxAzureId: '/fixture/vm', enabled: true, mappingRevision: revision, ownershipEpoch: epoch });
  const send = (event: DomainEventV1) => service.consume(actor.orgId, event, actor.orgId, event.eventId);
  async function authority(epoch = 1, ownership = 'verified', revision = 1, map = true) {
    const repo = source.for(actor.orgId);
    await repo.collection('domains').updateOne({ _id: 'domain1' } as never, { $set: { orgId: actor.orgId, accountId: 'account1', domain: 'example.test', ownershipEpoch: epoch, ownership } }, { upsert: true });
    await repo.collection('host_revisions').updateOne({ _id: 'box.example.test' } as never, { $set: { orgId: actor.orgId, revision } }, { upsert: true });
    if (map) await repo.collection('box_mappings').updateOne({ _id: 'box.example.test' } as never,
      { $set: { orgId: actor.orgId, domainId: 'domain1', accountId: 'account1', boxAzureId: '/fixture/vm', enabled: true, mappingRevision: revision } }, { upsert: true });
    else await repo.collection('box_mappings').deleteOne({ _id: 'box.example.test' } as never);
  }
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(DomainBindingMaterializer).useValue(material).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) return;
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    source = app.get(OrgStore); service = app.get(DomainProjectionService); wake = new DefaultWakeStore(mongo); registry = new HostRegistryRepo(wake);
    await seedUsers(app, ['m6-consumer-admin']); actor = await adminOfNewOrg(app, 'm6-consumer-admin', 'M6 Consumer');
  });
  afterAll(async () => { if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase(); await app?.close(); });
  beforeEach(async () => {
    if (!mongo.isConnected()) return;
    for (const name of ['host_registry', 'domain_projection', 'domain_projection_events'] as const) await wake.for(actor.orgId).collection(name).deleteMany({});
    await source.for(actor.orgId).collection('audit').deleteMany({}); await authority(); material.read.mockReset();
    material.read.mockResolvedValue({ upstream: { scheme: 'https', addr: '10.4.0.5', port: 443 }, signatureKid: 'fixture-key' });
  });
  it('projects a real host binding once; duplicates and concurrent delivery do not repeat the version/effect', async () => {
    if (!mongo.isConnected()) return;
    await send(verified()); const map = mapped();
    const outcomes = await Promise.all([send(map), send(map)]);
    expect(outcomes).toContain('applied');
    const before = await registry.getByHost(actor.ctx, 'box.example.test'); expect(before).toMatchObject({ enabled: true, projectionEpoch: 1, mappingRevision: 1 });
    expect(await send(map)).toBe('duplicate');
    expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.registryVersion).toBe(before?.registryVersion);
    expect(await wake.for(actor.orgId).collection('host_registry').countDocuments({})).toBe(1);
  });
  it('tombstones dominate delayed enable; future maps wait for exactly matching verified ownership', async () => {
    if (!mongo.isConnected()) return;
    await send(verified()); await send(mapped()); await authority(2, 'unverified');
    await send({ ...base(), type: 'domain.unverified.v1', domain: 'example.test', reason: 'released', ownershipEpoch: 2 });
    expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(false);
    expect(await wake.for(actor.orgId).collection('host_registry').findOne({ _id: 'box.example.test' } as never)).toMatchObject({ enabled: false });
    await send(verified(1)); expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(false);
    await authority(3, 'verified', 2); await send(mapped(2, 3));
    expect(await wake.for(actor.orgId).collection('host_registry').findOne({ _id: 'box.example.test' } as never)).toMatchObject({ enabled: false, projectionReady: true });
    expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(false);
    await send(verified(3)); expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(true);
    expect(await wake.for(actor.orgId).collection('host_registry').findOne({ _id: 'box.example.test' } as never)).toMatchObject({ enabled: true });
  });
  it('an unmap watermark survives replay of an older mapping', async () => {
    if (!mongo.isConnected()) return;
    await send(verified()); await send(mapped()); await authority(1, 'verified', 2, false);
    await send({ ...base(), type: 'domain.box-unmapped.v1', host: 'box.example.test', mappingRevision: 2 });
    await send(mapped(1)); expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(false);
    expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.mappingRevision).toBe(2);
  });
  it('disables an older route when a new authoritative mapping cannot obtain safe material, then restores only through audited repair', async () => {
    await send(verified()); await send(mapped()); await authority(1, 'verified', 2);
    await wake.for(actor.orgId).collection('host_registry').updateOne({ _id: 'box.example.test' } as never, { $set: { accountId: 'previous-account' } });
    material.read.mockRejectedValueOnce(new PermanentProjectionError('signing-identity-missing'));
    const event = mapped(2); expect(await send(event)).toBe('quarantined');
    expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(false);
    await service.retry(actor.ctx, event.eventId, 1, 'Key prerequisite repaired');
    expect(await send(event)).toBe('applied');
    expect(await registry.getByHost(actor.ctx, 'box.example.test')).toMatchObject({ enabled: true, mappingRevision: 2 });
  });
  it('closes an older route during a transient cloud outage and retries durably without advancing Kafka', async () => {
    await send(verified()); await send(mapped()); await authority(1, 'verified', 2);
    material.read.mockRejectedValueOnce(new Error('temporary network failure')); const event = mapped(2);
    await expect(send(event)).rejects.toThrow('projection-deferred');
    expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(false);
    const row = await wake.for(actor.orgId).collection('domain_projection_events').findOne({ _id: event.eventId } as never);
    expect(row).toMatchObject({ state: 'pending', attempts: 1, code: 'dependency-unavailable' });
    await wake.for(actor.orgId).collection('domain_projection_events').updateOne({ _id: event.eventId } as never, { $set: { nextAttemptAt: new Date(0) } });
    expect(await send(event)).toBe('applied'); expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(true);
  });
  it('never applies a forged org/header, changed event id payload or foreign source mapping', async () => {
    if (!mongo.isConnected()) return;
    const event = verified(); await send(event);
    await expect(service.consume('foreign', event, 'foreign', event.eventId)).rejects.toThrow('invalid-envelope');
    await expect(service.consume(actor.orgId, event, 'foreign', event.eventId)).rejects.toThrow('invalid-envelope');
    await expect(send({ ...event, ownershipEpoch: 2 })).rejects.toThrow('event-id-collision');
    await source.for(actor.orgId).collection('box_mappings').updateOne({ _id: 'box.example.test' } as never, { $set: { accountId: 'foreign' } });
    expect(await send(mapped())).toBe('quarantined'); expect(material.read).not.toHaveBeenCalled();
    expect(await registry.getByHost(actor.ctx, 'box.example.test')).toBeNull();
  });
  it('enforces HTTP session, role and request validation on the operator queue', async () => {
    await request(app.getHttpServer()).get('/api/v1/mt/domain-projection').expect(401);
    await request(app.getHttpServer()).post('/api/v1/mt/domain-projection/missing/retry').send({ revision: 1, reason: 'retry' }).expect(r => { expect([401, 403]).toContain(r.status); });
    await actor.agent.get('/api/v1/mt/domain-projection').expect(200);
    await actor.agent.post('/api/v1/mt/domain-projection/missing/retry').set('x-csrf-token', actor.csrf).send({ revision: 0, reason: '' }).expect(400);
    await actor.agent.post('/api/v1/mt/domain-projection/missing/retry').set('x-csrf-token', actor.csrf).send({ revision: 1, reason: 'retry' }).expect(404);
  });
  it('rolls back quarantine with its audit, then supports authorized revision-fenced replay after repair', async () => {
    if (!mongo.isConnected()) return;
    await send(verified()); const event = mapped(); material.read.mockRejectedValue(new PermanentProjectionError('signing-identity-missing'));
    const audit = app.select(MtActivatorModule).get(MongoAuditRepo, { strict: true }), spy = jest.spyOn(audit, 'append').mockRejectedValueOnce(new Error('injected audit failure'));
    await expect(send(event)).rejects.toThrow('injected audit failure'); spy.mockRestore();
    expect(await wake.for(actor.orgId).collection('domain_projection_events').findOne({ _id: event.eventId } as never)).toMatchObject({ state: 'pending', revision: 0 });
    expect(await source.for(actor.orgId).collection('audit').countDocuments({ action: 'domain-projection-failed' } as never)).toBe(0);
    expect(await send(event)).toBe('quarantined');
    const notices = (await actor.agent.get('/api/mt/notifications').expect(200)).body;
    expect(notices.some((n: { kind: string; text: string }) => n.kind === 'health' && n.text.includes('domain projection queue'))).toBe(true);
    await expect(service.retry({ ...actor.ctx, role: 'viewer' as never }, event.eventId, 1, 'reason')).rejects.toThrow('Operator role');
    await expect(service.retry(actor.ctx, event.eventId, 2, 'reason')).rejects.toThrow('changed');
    await expect(service.retry({ ...actor.ctx, orgId: 'foreign' }, event.eventId, 1, 'reason')).rejects.toThrow('No such');
    await service.retry(actor.ctx, event.eventId, 1, 'Signing identity configured by operator');
    material.read.mockResolvedValue({ upstream: { scheme: 'https', addr: '10.4.0.5', port: 443 }, signatureKid: 'fixture-key' });
    expect(await send(event)).toBe('applied');
    expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled).toBe(true);
    expect(await source.for(actor.orgId).collection('audit').countDocuments({ action: 'domain-projection-retry' } as never)).toBe(1);
  });
  it('persists transient retry state across a new service instance without acknowledging the effect', async () => {
    if (!mongo.isConnected()) return;
    await send(verified()); const event = mapped(); material.read.mockRejectedValue(new Error('temporary provider outage'));
    await expect(send(event)).rejects.toThrow('projection-deferred');
    expect(await wake.for(actor.orgId).collection('domain_projection_events').findOne({ _id: event.eventId } as never)).toMatchObject({ state: 'pending', attempts: 1 });
    const restarted = new DomainProjectionService(wake, source, mongo, app.get(MongoAuditRepo), material);
    await expect(restarted.consume(actor.orgId, event, actor.orgId, event.eventId)).rejects.toThrow('retry-scheduled');
    expect(await registry.getByHost(actor.ctx, 'box.example.test')).toBeNull();
  });
  (process.env.M6_TEST_KAFKA_BROKER ? it : it.skip)('recovers real Kafka delivery after effect commit / offset failure, then restarts without duplicate effects', async () => {
    const kafka = new Kafka({ clientId: 'm6-isolated-e2e', brokers: [process.env.M6_TEST_KAFKA_BROKER!], retry: { retries: 0 } });
    const admin = kafka.admin(), producer = kafka.producer();
    const topic = 'idlezero.domain-events.v1', groupId = 'idlezero.m6.domain-projection.v1';
    const env = { enabled: process.env.DOMAIN_CONSUMER_ENABLED, brokers: process.env.DOMAIN_KAFKA_BROKERS };
    let consumer = new DomainProjectionConsumer(service, mongo);
    const until = async (check: () => Promise<boolean>) => {
      const end = Date.now() + 35000;
      while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 200)); }
      throw new Error('Kafka fixture condition timed out');
    };
    try {
      await admin.connect();
      await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 1 }], waitForLeaders: true });
      const start = BigInt((await admin.fetchTopicOffsets(topic))[0].offset);
      await admin.setOffsets({ groupId, topic, partitions: [{ partition: 0, offset: start.toString() }] });
      await producer.connect();
      await send(verified()); const event = mapped();
      process.env.DOMAIN_CONSUMER_ENABLED = 'true'; process.env.DOMAIN_KAFKA_BROKERS = process.env.M6_TEST_KAFKA_BROKER;
      consumer.onApplicationBootstrap();
      const client = (consumer as unknown as { consumer: Consumer }).consumer;
      const commit = jest.spyOn(client, 'commitOffsets').mockRejectedValueOnce(new Error('fixture offset failure after durable effect'));
      await producer.send({ topic, messages: [{ key: actor.orgId, value: JSON.stringify(event), headers: { orgId: actor.orgId, eventId: event.eventId } }] });
      await until(async () => !!(await registry.getByHost(actor.ctx, 'box.example.test'))?.enabled);
      const version = (await registry.getByHost(actor.ctx, 'box.example.test'))!.registryVersion;
      await until(async () => {
        const offsets = await admin.fetchOffsets({ groupId, topics: [topic] });
        return BigInt(offsets[0]?.partitions[0]?.offset ?? '-1') >= start + 1n;
      });
      expect(commit).toHaveBeenCalledTimes(2); commit.mockRestore();
      expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.registryVersion).toBe(version);
      await consumer.onModuleDestroy(); consumer = new DomainProjectionConsumer(service, mongo); consumer.onApplicationBootstrap();
      await producer.send({ topic, messages: [
        { key: actor.orgId, value: JSON.stringify(event), headers: { orgId: actor.orgId, eventId: event.eventId } },
        { key: actor.orgId, value: JSON.stringify({ secret: 'NEVER_STORE_RAW_BODY' }), headers: { orgId: 'foreign', eventId: 'invalid' } },
      ] });
      await until(async () => {
        const offsets = await admin.fetchOffsets({ groupId, topics: [topic] });
        return BigInt(offsets[0]?.partitions[0]?.offset ?? '-1') >= start + 3n;
      });
      expect((await registry.getByHost(actor.ctx, 'box.example.test'))?.registryVersion).toBe(version);
      expect(await wake.for(actor.orgId).collection('domain_projection_events').countDocuments({ _id: event.eventId } as never)).toBe(1);
      const rejection = await mongo.registryCollection('domain_projection_rejections').findOne({ topic, offset: (start + 2n).toString() });
      expect(rejection).toMatchObject({ code: 'invalid-envelope' }); expect(JSON.stringify(rejection)).not.toContain('NEVER_STORE_RAW_BODY');
    } finally {
      await consumer.onModuleDestroy(); await producer.disconnect(); await admin.disconnect();
      if (env.enabled === undefined) delete process.env.DOMAIN_CONSUMER_ENABLED; else process.env.DOMAIN_CONSUMER_ENABLED = env.enabled;
      if (env.brokers === undefined) delete process.env.DOMAIN_KAFKA_BROKERS; else process.env.DOMAIN_KAFKA_BROKERS = env.brokers;
    }
  }, 100000);

});
