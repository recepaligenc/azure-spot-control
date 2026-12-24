import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { ASSISTANT_PROVIDER, type AssistantProvider } from '../src/org/mt-assistant/assistant-provider';
import { MtAssistantService } from '../src/org/mt-assistant/mt-assistant.service';

/**
 * ASSIST-F-004 — the personal Claude bridge in the booted app (real Mongo, a local fake bridge):
 * - composition root (plan A8): ASSISTANT_PROVIDER=claude-bridge binds the bridge provider, and the service holds it;
 * - the data-use notice (A10): status() returns the bridge's own statement with the confirmed date;
 * - the owner-only fence (A6): an organisation not on ASSISTANT_BRIDGE_ORG_IDS is refused (403) and the bridge
 *   receives no request at all.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'ab-admin', password: PW };
const KEYS = ['ASSISTANT_PROVIDER', 'ASSISTANT_BRIDGE_URL', 'ASSISTANT_BRIDGE_TOKEN', 'ASSISTANT_BRIDGE_PERSONAL_ACK', 'ASSISTANT_BRIDGE_ORG_IDS', 'ASSISTANT_BRIDGE_PRIVACY_CONFIRMED_ON'];

describe('ASSIST-F-004 assistant bridge wiring (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;
  let fake: Server;
  let bridgeCalls = 0;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    fake = createServer((req, res) => { bridgeCalls += 1; req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"output":{"kind":"answer","text":"x"}}'); });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const port = (fake.address() as AddressInfo).port;
    for (const k of KEYS) saved[k] = process.env[k];
    Object.assign(process.env, {
      ASSISTANT_PROVIDER: 'claude-bridge',
      ASSISTANT_BRIDGE_URL: `http://localhost:${port}`,
      ASSISTANT_BRIDGE_TOKEN: 'e2e-bridge-token',
      ASSISTANT_BRIDGE_PERSONAL_ACK: 'owner-only',
      ASSISTANT_BRIDGE_ORG_IDS: 'org-owner-only-not-this-one',
      ASSISTANT_BRIDGE_PRIVACY_CONFIRMED_ON: '2026-12-06',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
    await new Promise<void>((r) => fake.close(() => r()));
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('binds the bridge provider and the service holds that one instance', () => {
    const provider = app.get<AssistantProvider>(ASSISTANT_PROVIDER, { strict: false });
    expect(provider.name).toBe('bridge:claude-sonnet-5-5');
    expect(provider.paid).toBe(false);
    expect((app.get(MtAssistantService, { strict: false }) as unknown as { provider: unknown }).provider).toBe(provider);
  });

  it('status shows the bridge data-use notice; an organisation off the allow-list is refused and the bridge gets no request', async () => {
    if (!mongoOn) return;
    const agent = request.agent(app.getHttpServer());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'AB Org' }).expect(201)).body.orgId as string;
    await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId }).expect(200);

    const status = (await agent.get('/api/mt/assistant/status').expect(200)).body as { egressStatement: string };
    expect(status.egressStatement).toMatch(/personal Claude subscription/);
    expect(status.egressStatement).toMatch(/2026-12-06/);

    await agent.put('/api/mt/assistant/settings').set('x-csrf-token', csrf)
      .send({ enabled: true, sources: ['vm-status'], monthlyQuestionLimit: 10, retentionDays: 30 }).expect(200);
    const refused = await agent.post('/api/mt/assistant/ask').set('x-csrf-token', csrf).send({ text: 'why did my machine stop?' }).expect(403);
    expect(refused.body.message).toMatch(/not available in this organisation/);
    expect(bridgeCalls).toBe(0);
  });
});
