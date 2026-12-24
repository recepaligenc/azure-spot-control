process.env.COST_SNAPSHOT_DISABLED = '1';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { seedUser } from './seed-user';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { StopRuntimeWorker } from '../src/mt-events/stop-runtime/runtime-worker';
import { assertMongoIfRequired } from './mongo-guard';

const password = 'Fixture-Only-Stop-Read!';
describe('Published stop reads — real AppModule/session/org guard/HTTP/Mongo', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore;
  let a: Awaited<ReturnType<typeof harness>>, b: Awaited<ReturnType<typeof harness>>;
  async function harness(username: string) {
    const agent = request.agent(app.getHttpServer());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username, password }).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: username }).expect(201)).body.orgId;
    const ctx: OrgContext = { orgId, userId: username, role: 'org-admin', subtreeIds: [orgId] };
    const causes = new DurableCauseStore(store, mongo), resourceId = '/subscriptions/shared/resourcegroups/r/providers/microsoft.compute/virtualmachines/read';
    const saved = await causes.capture(ctx, { accountId: 'account', resourceId, sourceId: 'fixture', providerEventId: 'stop',
      facts: { kind: 'worker', occurredAt: '2026-11-01T00:00:00Z', worker: { transition: 'running->down' } } });
    for (let i = 0; i < 200; i++) {
      const result = await new StopRuntimeWorker(store, mongo).drain(ctx, 'http-fixture', { maxSteps: 8, maxDurationMs: 10000 });
      if (result.outcome === 'idle') return { agent, ctx, groupId: saved.event.groupId };
      expect(result.outcome).toBe('budget-exhausted');
    }
    throw Error('HTTP fixture projection did not finish');
  }
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); store = app.get(OrgStore);
    const hash = await AuthService.hash(password);
    for (const username of ['stop-read-a', 'stop-read-b']) await seedUser(app, username, hash, 'operator');
    a = await harness('stop-read-a'); b = await harness('stop-read-b');
  }, 120000);
  afterAll(async () => { await app?.close(); });
  const route = (id: string) => '/api/mt/stop-causes/' + id;
  it('requires a real authenticated organization and does not admit another tenant group', async () => {
    await request(app.getHttpServer()).get(route(a.groupId)).expect(401);
    const own = await a.agent.get(route(a.groupId)).expect(200);
    expect(own.body).toMatchObject({ provenance: 'durable', replayable: true, pending: false, effectsPending: true });
    expect(own.body.entries).toHaveLength(1);
    const foreign = await b.agent.get(route(a.groupId)).expect(404);
    expect(JSON.stringify(foreign.body)).not.toContain(own.body.entries[0].episodeKey);
  });
  it('rejects malformed limits, arrays, operator injection, unknown keys and incomplete cursors', async () => {
    for (const suffix of ['?take=0', '?take=101', '?take=-1', '?take=1&take=2', '?take[$ne]=1', '?afterOrdinal=1', '?unknown=1', '?publicationId=bad']) {
      await a.agent.get(route(a.groupId) + suffix).expect(400);
    }
  });
  it('binds a public cursor to its publication and returns no provider payload or private references', async () => {
    const own = await a.agent.get(route(a.groupId)).expect(200);
    expect(JSON.stringify(own.body)).not.toMatch(/snapshotRef|membersRef|providerEventId|sourceDigest/);
    await a.agent.get(route(a.groupId) + '?publicationId=' + 'f'.repeat(64) + '&afterOrdinal=0').expect(409);
    const repeat = await a.agent.get(route(a.groupId) + '?publicationId=' + own.body.publicationId + '&afterOrdinal=0').expect(200);
    expect(repeat.body.entries).toEqual(own.body.entries);
  });
});
