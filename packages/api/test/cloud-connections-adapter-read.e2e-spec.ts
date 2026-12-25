import { isIsolatedTestMongo } from './mongo-guard';
process.env.REQUIRE_2FA = 'false';
process.env.AUTH_SSO_ENABLED = 'false';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { MongoService } from '../src/mongo/mongo.service';
import { seedUser } from './seed-user';

/**
 * PLAT-P2-015 (slice 1 of design/AWS-CSHARP-ADAPTER-PLAN.md): with AWS_ADAPTER_CAPABILITIES=read the real AwsLiveSdk —
 * NOT overridden here — forwards inventory and VM reads to the adapter over HTTP. A local fake speaks the adapter's
 * contract (packages/contracts/src/aws-adapter.ts) and records every request, so this proves through the API that
 * (1) tenant and role checks run before any adapter call, (2) the binding and the service credential are what the
 * adapter receives, (3) the API builds its answers from the adapter's facts, (4) an unreachable adapter is a clean 503.
 */
describe('AWS reads through the C# adapter (real AwsLiveSdk, contract-speaking fake adapter, real Mongo)', () => {
  const CREDENTIAL = 'e2e-adapter-credential-0123456789abcdef0123';
  const VENDOR = 'arn:aws:iam::987654321098:role/vendor-runtime';
  const ACCOUNT = '123456789012';
  const RESOURCE = `arn:aws:ec2:eu-west-1:${ACCOUNT}:instance/i-0abc123`;
  const saved: Record<string, string | undefined> = {};
  const seen: Array<{ path: string; credential: string | undefined; body: Record<string, unknown> }> = [];
  let fake: Server, fakeUrl = '', app: INestApplication, mongo: MongoService;
  let a: Awaited<ReturnType<typeof signIn>>, b: Awaited<ReturnType<typeof signIn>>;

  const readBody = (req: IncomingMessage) => new Promise<string>(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); });

  beforeAll(async () => {
    if (!isIsolatedTestMongo()) throw new Error('Use an isolated local or explicit CI Mongo worker');
    fake = createServer(async (req, res) => {
      const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
      seen.push({ path: req.url ?? '', credential: req.headers['x-adapter-credential'] as string | undefined, body });
      res.setHeader('content-type', 'application/json');
      if (req.headers['x-adapter-credential'] !== CREDENTIAL) { res.statusCode = 401; res.end(JSON.stringify({ code: 'unauthenticated', message: 'Missing or invalid service credential' })); return; }
      if (req.url === '/v1/read/inventory') {
        res.end(JSON.stringify({ resources: [{ id: RESOURCE, name: 'adapter-vm', location: 'eu-west-1', state: 'running', spot: true }], complete: true, errors: [], asOf: new Date().toISOString() }));
        return;
      }
      if (req.url === '/v1/read/vm') {
        res.end(JSON.stringify({ region: 'eu-west-1',
          instance: { instanceId: 'i-0abc123', name: 'adapter-vm', state: 'running', instanceType: 'm7i.large', instanceLifecycle: 'spot', rootDeviceType: 'ebs' },
          localStorage: 'absent', powerFacts: { spotRequestType: 'persistent', spotRequestState: 'active', stopProtection: 'disabled' } }));
        return;
      }
      res.statusCode = 404; res.end(JSON.stringify({ code: 'adapter-error', message: 'unknown route' }));
    });
    await new Promise<void>(r => fake.listen(0, '127.0.0.1', r));
    fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    for (const k of ['AWS_ADAPTER_CAPABILITIES', 'AWS_ADAPTER_URL', 'AWS_ADAPTER_SERVICE_CREDENTIAL', 'AWS_VENDOR_ROLE_ARN']) saved[k] = process.env[k];
    Object.assign(process.env, { AWS_ADAPTER_CAPABILITIES: 'read', AWS_ADAPTER_URL: fakeUrl, AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL, AWS_VENDOR_ROLE_ARN: VENDOR });

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ rawBody: true }); configureApp(app); await app.init(); await app.listen(0, '127.0.0.1');
    mongo = app.get(MongoService); if (!mongo.isConnected()) throw new Error('Local Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    a = await signIn('adapter-read-owner-a', '198.51.100.91'); b = await signIn('adapter-read-owner-b', '198.51.100.92');
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>(r => (fake ? fake.close(() => r()) : r()));
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  async function signIn(username: string, ip: string) {
    const password = 'Correct-Horse-Battery-1';
    const userId = await seedUser(app, username, await AuthService.hash(password), 'operator');
    const agent = request.agent(app.getHttpServer()).set('x-forwarded-for', ip);
    const firstCsrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', firstCsrf).send({ username, password }).expect(200);
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    if (!(await mongo.registryCollection('memberships').findOne({ userId }))) await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: username }).expect(201);
    return { agent, csrf, userId };
  }

  it('verify, inventory and VM details are served from the adapter with the exact binding and credential', async () => {
    const connection = (await a.agent.post('/api/mt/cloud-connections').set('x-csrf-token', a.csrf)
      .send({ provider: 'aws', name: 'adapter read', accountId: ACCOUNT, regions: ['eu-west-1'] }).expect(201)).body;
    const template = JSON.parse((await a.agent.get(`/api/mt/cloud-connections/${connection.id}/setup`).expect(200)).body.content);
    seen.length = 0;

    const verified = (await a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).expect(201)).body;
    expect(verified).toMatchObject({ connection: { status: 'connected' }, inventory: { complete: true, resources: [{ id: RESOURCE, name: 'adapter-vm', spot: true }] } });
    const call = seen.find(s => s.path === '/v1/read/inventory')!;
    expect(call.credential).toBe(CREDENTIAL);
    expect(call.body).toMatchObject({ binding: { connectionId: connection.id, accountId: ACCOUNT, regions: ['eu-west-1'],
      roleArn: `arn:aws:iam::${ACCOUNT}:role/idlezero-inventory-${connection.id}`, externalId: template.Parameters.ExternalId.Default, vendorPrincipal: VENDOR } });

    seen.length = 0;
    const vm = (await a.agent.get(`/api/mt/cloud-connections/${connection.id}/vm`).query({ resourceId: RESOURCE }).expect(200)).body;
    expect(vm).toMatchObject({ id: RESOURCE, name: 'adapter-vm', state: 'running', machineType: 'm7i.large', provisioning: 'spot', rootStorage: 'persistent', localStorage: 'absent',
      awsPowerFacts: { spotRequestType: 'persistent', spotRequestState: 'active', stopProtection: 'disabled' } });
    expect(seen.map(s => s.path)).toEqual(['/v1/read/vm']);
    expect(seen[0].body).toMatchObject({ resourceId: RESOURCE, sessionPolicy: null });
    expect(JSON.stringify(vm)).not.toContain(CREDENTIAL);
    expect(JSON.stringify(verified)).not.toContain(template.Parameters.ExternalId.Default);
  });

  it('another org and a foreign resource are refused before any adapter call', async () => {
    const connection = (await a.agent.post('/api/mt/cloud-connections').set('x-csrf-token', a.csrf)
      .send({ provider: 'aws', name: 'adapter read 2', accountId: ACCOUNT, regions: ['eu-west-1'] }).expect(201)).body;
    // Verified first, so the foreign-resource check below is reached (an unverified connection answers 409 earlier).
    await a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).expect(201);
    seen.length = 0;
    await b.agent.get(`/api/mt/cloud-connections/${connection.id}/inventory`).expect(404);
    await b.agent.get(`/api/mt/cloud-connections/${connection.id}/vm`).query({ resourceId: RESOURCE }).expect(404);
    await b.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', b.csrf).send({}).expect(404);
    await a.agent.get(`/api/mt/cloud-connections/${connection.id}/vm`).query({ resourceId: 'arn:aws:ec2:eu-west-1:111111111111:instance/i-0abc123' }).expect(400);
    expect(seen).toHaveLength(0);
  });

  it('an unreachable adapter is a clean 503, never a 500 or a stale success', async () => {
    const connection = (await a.agent.post('/api/mt/cloud-connections').set('x-csrf-token', a.csrf)
      .send({ provider: 'aws', name: 'adapter read 3', accountId: ACCOUNT, regions: ['eu-west-1'] }).expect(201)).body;
    await a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).expect(201);
    process.env.AWS_ADAPTER_URL = 'http://127.0.0.1:1';
    try {
      const res = await a.agent.get(`/api/mt/cloud-connections/${connection.id}/vm`).query({ resourceId: RESOURCE });
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain(CREDENTIAL);
    } finally { process.env.AWS_ADAPTER_URL = fakeUrl; }
  });
});
