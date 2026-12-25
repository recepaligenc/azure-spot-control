import { isLocalTestMongo } from './mongo-guard';
process.env.REQUIRE_2FA = 'false';
process.env.AUTH_SSO_ENABLED = 'false';

import { ForbiddenException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { AwsLiveSdk } from '../src/providers/aws/aws-live-sdk';
import type { AwsCostSnapshot, AwsCostWindow } from '../src/providers/aws/aws-cost-snapshot';
import type { CloudCostBudget } from '../src/org/mt-cloud-connections/cloud-cost-budget.repo';
import { AwsCostSdk } from '../src/providers/aws/aws-cost-sdk';
import { AwsControlSdk } from '../src/providers/aws/aws-control-sdk';
import { CloudPowerRepo } from '../src/org/mt-cloud-connections/cloud-power.repo';
import { OrgService } from '../src/org/org.service';
import { GcpLiveTransport } from '../src/providers/gcp/gcp-live-transport';
import { seedUser } from './seed-user';
import type { CloudConnectionDoc } from '../src/org/mt-cloud-connections/cloud-connections.repo';
import type { CloudInventoryV1, CloudVmDetailsV1 } from '../../contracts/src/cloud-connections';

describe('app account → scoped cloud connection → real Mongo lifecycle (provider I/O stubbed)', () => {
  let app: INestApplication, mongo: MongoService;
  let a: Awaited<ReturnType<typeof signIn>>, b: Awaited<ReturnType<typeof signIn>>;
  const empty = (): CloudInventoryV1 => ({ complete: true, resources: [], errors: [], asOf: new Date().toISOString() });
  const inventory = jest.fn(async (): Promise<CloudInventoryV1> => empty());
  const detail = (doc: CloudConnectionDoc, resourceId: string): CloudVmDetailsV1 => ({ connectionId: doc._id, generation: doc.generation, provider: doc.provider, id: resourceId, name: 'example-vm', location: 'eu-west-1', state: 'running', machineType: 'e2-medium', provisioning: 'spot', rootStorage: 'persistent', localStorage: 'unknown', asOf: new Date().toISOString(), management: { power: 'not-enabled', eligibility: 'not-assessed' },
    ...(doc.provider === 'aws' ? { awsPowerFacts: { spotRequestType: 'persistent' as const, spotRequestState: 'active' as const, stopProtection: 'disabled' as const } } : {}) });
  const vm = jest.fn(async (doc: CloudConnectionDoc, resourceId: string): Promise<CloudVmDetailsV1> => detail(doc, resourceId));
  const savedControlFlag = process.env.AWS_CONTROL_ENABLED;
  let fakeProviderWrites = 0;
  const write = async (_doc: CloudConnectionDoc, _id: string, action: 'start' | 'stop', before: () => Promise<void>) => { await before(); fakeProviderWrites++; return { status: 'accepted' as const, state: action === 'start' ? 'pending' : 'stopping' }; };
  const control = { enabled: () => process.env.AWS_CONTROL_ENABLED === 'true', path: () => 'node' as const, verifyControl: jest.fn(async () => undefined), executePower: jest.fn(write) };
  let costEnabled = false;
  const billing = { enabled: () => costEnabled, path: () => 'node' as const, verifyTrust: jest.fn(async (_doc: CloudConnectionDoc): Promise<void> => undefined), query: jest.fn(async (_doc: CloudConnectionDoc, _budget: CloudCostBudget, _window: AwsCostWindow, _before: () => Promise<void>): Promise<AwsCostSnapshot> => { throw new Error('Billed queries forbidden in trust setup tests'); }) };
  const aws = { vm, configured: () => true, vendorPrincipal: () => 'arn:aws:iam::987654321098:role/vendor', inventory };
  beforeAll(async () => {
    process.env.AWS_CONTROL_ENABLED = 'true';
    const local = isLocalTestMongo();
    const ci = process.env.CI === 'true' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '') && /^mongodb:\/\/(localhost|127\.0\.0\.1):27017\//.test(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || !(local || ci)) throw new Error('Run through scripts/e2e.sh or the isolated CI test Mongo job');
    delete process.env.GCP_WIF_SIGNING_KEYRING_JSON;
    process.env.GCP_WIF_ISSUER = 'https://gateway.test/oidc/cloud'; process.env.GCP_WIF_KEY_ID = 'e2e';
    process.env.GCP_WIF_SIGNING_KEY_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AwsLiveSdk).useValue(aws).overrideProvider(AwsControlSdk).useValue(control).overrideProvider(AwsCostSdk).useValue(billing).overrideProvider(GcpLiveTransport).useValue({ inventory, vm }).compile();
    app = module.createNestApplication({ rawBody: true }); configureApp(app); await app.init(); await app.listen(0, '127.0.0.1');
    mongo = app.get(MongoService); if (!mongo.isConnected()) throw new Error('Local Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    a = await signIn('cloud-owner-a', '198.51.100.81'); b = await signIn('cloud-owner-b', '198.51.100.82');
  });
  afterAll(async () => { await app?.close(); if (savedControlFlag === undefined) delete process.env.AWS_CONTROL_ENABLED; else process.env.AWS_CONTROL_ENABLED = savedControlFlag; });
  afterEach(async () => { fakeProviderWrites = 0; costEnabled = false; billing.verifyTrust.mockReset().mockResolvedValue(undefined); billing.query.mockReset().mockRejectedValue(new Error('No default paid provider query')); control.verifyControl.mockReset().mockResolvedValue(undefined); control.executePower.mockReset().mockImplementation(write); if (a) await app.get(OrgStore).for(a.orgId).collection<{ _id: string; fencedAt?: Date | null; resolution?: unknown }>('cloud_power').deleteMany({}); inventory.mockReset().mockResolvedValue(empty()); vm.mockReset().mockImplementation(async (doc, resourceId) => detail(doc, resourceId)); });
  async function signIn(username: string, ip: string) {
    const password = 'Correct-Horse-Battery-1';
    const userId = await seedUser(app, username, await AuthService.hash(password), 'operator');
    const agent = request.agent(app.getHttpServer()).set('x-forwarded-for', ip);
    const firstCsrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', firstCsrf).send({ username, password }).expect(200);
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    if (!(await mongo.registryCollection('memberships').findOne({ userId }))) await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: username }).expect(201);
    const orgId = (await agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    return { agent, csrf, userId, orgId };
  }
  async function create(user = a, provider: 'aws' | 'gcp' = 'aws') {
    const body = provider === 'aws' ? { provider, name: 'AWS test', accountId: '123456789012', regions: ['eu-west-1'] }
      : { provider, name: 'Google test', projectId: 'customer-project', projectNumber: '123456789012' };
    return (await user.agent.post('/api/mt/cloud-connections').set('x-csrf-token', user.csrf).send(body).expect(201)).body;
  }
  it('requires app authentication and rejects caller-supplied trust fields before persisting', async () => {
    await request(app.getHttpServer()).get('/api/mt/cloud-connections/readiness').expect(401);
    const before = (await a.agent.get('/api/mt/cloud-connections').expect(200)).body.length;
    await a.agent.post('/api/mt/cloud-connections').set('x-csrf-token', a.csrf).send({ provider: 'aws', name: 'bad', accountId: '123456789012', regions: ['eu-west-1'], externalId: 'attacker-chosen' }).expect(400);
    expect((await a.agent.get('/api/mt/cloud-connections').expect(200)).body).toHaveLength(before);
  });
  it.each(['aws', 'gcp'] as const)('%s create/setup/verify uses its own tenant and deduplicates an empty-success metric', async provider => {
    const usersBefore = await mongo.registryCollection('users').countDocuments();
    const connection = await create(a, provider);
    expect(connection).toMatchObject({ provider, status: 'pending', capabilities: { inventory: true, power: false, cost: false, automation: false } });
    expect(connection).not.toHaveProperty('aws'); expect(connection).not.toHaveProperty('gcp');
    const setup = (await a.agent.get(`/api/mt/cloud-connections/${connection.id}/setup`).expect(200)).body;
    expect(setup.sha256).toMatch(/^[a-f0-9]{64}$/); expect(setup.content.length).toBeGreaterThan(100);
    expect(setup.sha256).toBe(createHash('sha256').update(setup.content).digest('hex'));
    if (provider === 'aws') {
      const template = JSON.parse(setup.content);
      expect(template.Parameters.CustomerAccountId.Default).toBe('123456789012');
      expect(template.Parameters.ExternalId.Default).toMatch(/^[a-f0-9]{64}$/);
      expect(template.Parameters.RoleName.Default).toBe(`idlezero-inventory-${connection.id}`);
      // The committed template (infra/onboarding/aws/connection.yaml) trusts the vendor principal in two statements
      // since 2026-11-06: AssumeRole bound to the external id, plus SetSourceIdentity and TagSession so the session
      // keeps its source identity. Same exact shape as connection-artifacts.service.spec.ts pins.
      expect(template.Resources.InventoryRole.Properties.AssumeRolePolicyDocument.Statement).toEqual([
        { Effect: 'Allow', Principal: { AWS: { Ref: 'VendorPrincipal' } }, Action: ['sts:AssumeRole'], Condition: { StringEquals: { 'sts:ExternalId': { Ref: 'ExternalId' } } } },
        { Effect: 'Allow', Principal: { AWS: { Ref: 'VendorPrincipal' } }, Action: ['sts:SetSourceIdentity', 'sts:TagSession'] },
      ]);
      expect(template.Resources.InventoryRole.Properties.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['ec2:DescribeInstances'], Resource: '*' }]);
    } else {
      expect(setup.content).toContain(`${a.orgId}:${connection.id}`);
      expect(setup.content).toContain('https://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/');
      expect(setup.content).toContain('assertion.sub'); expect(setup.content).toContain('assertion.aud');
      const permissions = /permissions\s*=\s*(\[[^\]]+\])/.exec(setup.content);
      expect(JSON.parse(permissions![1])).toEqual(['compute.instances.list', 'resourcemanager.projects.get']);
      expect(setup.content).not.toMatch(/PRIVATE KEY|resource "google_service_account_key"/);
    }
    for (let i = 0; i < 2; i++) {
      const result = (await a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).expect(201)).body;
      expect(result).toMatchObject({ connection: { status: 'connected' }, inventory: { complete: true, resources: [] } });
    }
    const collection = app.get(OrgStore).for(a.orgId).collection('audit');
    expect(await collection.countDocuments({ providerEventId: `${connection.id}:started` })).toBe(1);
    expect(await collection.countDocuments({ providerEventId: `${connection.id}:first-inventory` })).toBe(1);
    expect(await mongo.registryCollection('users').countDocuments()).toBe(usersBefore);
  });
  it('another org cannot list, discover, verify, setup or disconnect the connection', async () => {
    const connection = await create();
    expect((await b.agent.get('/api/mt/cloud-connections').expect(200)).body.some((c: { id: string }) => c.id === connection.id)).toBe(false);
    await b.agent.get(`/api/mt/cloud-connections/${connection.id}/setup`).expect(404);
    await b.agent.get(`/api/mt/cloud-connections/${connection.id}/inventory`).expect(404);
    await b.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', b.csrf).send({}).expect(404);
    await b.agent.post(`/api/mt/cloud-connections/${connection.id}/disconnect`).set('x-csrf-token', b.csrf).send({}).expect(404);
  });
  it('a viewer can read verified inventory but cannot create, inspect trust setup, verify or disconnect', async () => {
    const connection = await create();
    await a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).expect(201);
    const memberships = mongo.registryCollection('memberships');
    await memberships.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } });
    try {
      await a.agent.get(`/api/mt/cloud-connections/${connection.id}/inventory`).expect(200);
      await a.agent.get(`/api/mt/cloud-connections/${connection.id}/setup`).expect(403);
      for (const operation of ['verify', 'disconnect']) await a.agent.post(`/api/mt/cloud-connections/${connection.id}/${operation}`).set('x-csrf-token', a.csrf).send({}).expect(403);
      await a.agent.post('/api/mt/cloud-connections').set('x-csrf-token', a.csrf).send({ provider: 'aws', name: 'bad', accountId: '123456789012', regions: ['eu-west-1'] }).expect(403);
    } finally { await memberships.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
  });
  it('a Mongo generation change during a slow provider response prevents publishing the stale inventory', async () => {
    const connection = await create(); let release!: (result: CloudInventoryV1) => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    inventory.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
    const pending = a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).then(response => response);
    await started;
    await a.agent.post(`/api/mt/cloud-connections/${connection.id}/disconnect`).set('x-csrf-token', a.csrf).send({}).expect(201);
    release(empty()); expect((await pending).status).toBe(409);
    const doc = await app.get(OrgStore).for(a.orgId).collection('cloud_connections').findOne({ _id: connection.id });
    expect(doc).toMatchObject({ status: 'disconnected', generation: 2, firstInventoryAt: null });
    await a.agent.get(`/api/mt/cloud-connections/${connection.id}/inventory`).expect(409);
  });
  it.each(['aws', 'gcp'] as const)('%s detail is authenticated, scoped, bounded and leaves durable connection evidence unchanged', async provider => {
    const connection = await create(a, provider);
    const resourceId = provider === 'aws' ? 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc' : 'projects/123456789012/zones/europe-west1-b/instances/18446744073709551610';
    const path = `/api/mt/cloud-connections/${connection.id}/vm`;
    await request(app.getHttpServer()).get(path).query({ resourceId }).expect(401);
    await b.agent.get(path).query({ resourceId }).expect(404);
    await a.agent.get(path).query({ resourceId }).expect(409);
    await a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).expect(201);
    const col = app.get(OrgStore).for(a.orgId).collection('cloud_connections');
    const before = await col.findOne({ _id: connection.id });
    const calls = vm.mock.calls.length;
    for (const query of [{}, { resourceId: 'x'.repeat(513) }, { resourceId: ['a', 'b'] }, { resourceId, audience: 'attacker' }]) await a.agent.get(path).query(query).expect(400);
    await a.agent.get(path).query({ resourceId: resourceId.replace('123456789012', '999999999999') }).expect(400);
    expect(vm).toHaveBeenCalledTimes(calls);
    const memberships = mongo.registryCollection('memberships');
    await memberships.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } });
    try {
      const result = await a.agent.get(path).query({ resourceId }).expect(200);
      expect(result.headers['cache-control']).toBe('private, no-store');
      expect(result.body).toMatchObject({ id: resourceId, generation: connection.generation, management: { power: 'not-enabled', eligibility: 'not-assessed' } });
      if (provider === 'aws') expect(result.body.awsPowerFacts).toEqual({ spotRequestType: 'persistent', spotRequestState: 'active', stopProtection: 'disabled' });
      else expect(result.body.awsPowerFacts).toBeUndefined();
    } finally { await memberships.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
    expect(await col.findOne({ _id: connection.id })).toEqual(before);
  });
  it.each(['disconnect', 'rotation'] as const)('a real Mongo %s generation change discards an in-flight detail result', async change => {
    const connection = await create();
    await a.agent.post(`/api/mt/cloud-connections/${connection.id}/verify`).set('x-csrf-token', a.csrf).send({}).expect(201);
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vm.mockImplementationOnce((doc, resourceId) => { entered(); return new Promise(resolve => { release = () => resolve(detail(doc, resourceId)); }); });
    const path = `/api/mt/cloud-connections/${connection.id}/vm`;
    const pending = a.agent.get(path).query({ resourceId: 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc' }).then(response => response);
    await started;
    if (change === 'disconnect') await a.agent.post(`/api/mt/cloud-connections/${connection.id}/disconnect`).set('x-csrf-token', a.csrf).send({}).expect(201);
    else await app.get(OrgStore).for(a.orgId).collection('cloud_connections').updateOne({ _id: connection.id }, { $inc: { generation: 1 } });
    release(); expect((await pending).status).toBe(409);
  });

  const awsResource = 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc';
  async function enrolled() {
    const connection = await create();
    const base = `/api/mt/cloud-connections/${connection.id}`;
    await a.agent.post(base + '/verify').set('x-csrf-token', a.csrf).send({}).expect(201);
    const prepared = (await a.agent.post(base + '/control/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 1 }).expect(201)).body;
    await a.agent.post(base + '/control/verify').set('x-csrf-token', a.csrf).send({ expectedGeneration: prepared.generation, resourceId: awsResource, setupApplied: true }).expect(201);
    const row = (await a.agent.get('/api/mt/cloud-connections').expect(200)).body.find((r: { id: string }) => r.id === connection.id);
    const doc = await app.get(OrgStore).for(a.orgId).collection<CloudConnectionDoc>('cloud_connections').findOne({ _id: connection.id });
    return { base, row, doc: doc!, prepared };
  }
  const command = (generation: number, expectedPowerVersion = 0) => ({ expectedGeneration: generation, expectedPowerVersion, resourceId: awsResource, action: 'stop', requestId: randomBytes(16).toString('hex'), acknowledgeComputeCharges: false });
  it('prepares a separate control binding, preserves inventory trust and requires explicit owned setup verification', async () => {
    const connection = await create(), base = `/api/mt/cloud-connections/${connection.id}`;
    await a.agent.post(base + '/verify').set('x-csrf-token', a.csrf).send({}).expect(201);
    const col = app.get(OrgStore).for(a.orgId).collection<CloudConnectionDoc>('cloud_connections'), before = await col.findOne({ _id: connection.id });
    await a.agent.post(base + '/control/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 1, nonce: 'caller-selected' }).expect(400);
    const first = (await a.agent.post(base + '/control/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 1 }).expect(201)).body;
    const prepared = await col.findOne({ _id: connection.id });
    expect(prepared).toMatchObject({ generation: 2, aws: { roleArn: before!.aws!.roleArn, externalId: before!.aws!.externalId, control: { status: 'prepared', nonce: expect.stringMatching(/^i[a-f0-9]{24}$/) } } });
    expect(prepared!.aws!.control!.externalId).not.toBe(before!.aws!.externalId);
    const repeat = (await a.agent.post(base + '/control/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2 }).expect(201)).body;
    expect(repeat).toEqual(first); expect(await col.findOne({ _id: connection.id })).toEqual(prepared);
    const template = JSON.parse(first.artifact.content); expect(template.Resources.InventoryRole).toBeUndefined(); expect(template.Parameters.RoleName.Default).toBe(`idlezero-control-${connection.id}`);
    await a.agent.post(base + '/control/verify').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2, resourceId: awsResource, setupApplied: false }).expect(400);
    await b.agent.get(base + '/control/setup').expect(404);
    await b.agent.post(base + '/control/prepare').set('x-csrf-token', b.csrf).send({ expectedGeneration: 2 }).expect(404);
    expect(control.verifyControl).not.toHaveBeenCalled(); expect(fakeProviderWrites).toBe(0);
  });
  it('publishes enabled control only after generation-bound verification, never secrets', async () => {
    const h = await enrolled(); expect(h.row).toMatchObject({ generation: 3, capabilities: { power: true }, awsControl: { status: 'verified' } });
    expect(JSON.stringify(h.row)).not.toContain(h.doc.aws!.control!.externalId); expect(JSON.stringify(h.row)).not.toContain(h.doc.aws!.externalId);
    const result = (await a.agent.get(h.base + '/vm').query({ resourceId: awsResource }).expect(200)).body;
    expect(result.management).toEqual({ power: 'enabled', eligibility: 'not-assessed' }); expect(fakeProviderWrites).toBe(0);
  });
  it('records one accepted command, survives replay, observes completion and rejects delayed old intents', async () => {
    const h = await enrolled(), value = command(h.row.generation);
    const result = (await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(202)).body;
    expect(result).toMatchObject({ status: 'accepted', powerVersion: 1 }); expect(fakeProviderWrites).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/payloadHash|fencedAt|nonce|externalId|actorUserId/);
    const again = (await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(202)).body; expect(again).toEqual(result); expect(fakeProviderWrites).toBe(1);
    vm.mockImplementation(async (doc, resourceId) => ({ ...detail(doc, resourceId), state: 'stopped' }));
    expect((await a.agent.get(h.base + '/power/' + value.requestId).expect(200)).body.status).toBe('observed');
    expect((await a.agent.get(h.base + '/power-pending').query({ resourceId: awsResource }).expect(200)).body).toEqual({ version: 1, pending: null });
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(command(h.row.generation, 0)).expect(409); expect(fakeProviderWrites).toBe(1);
    expect((await a.agent.get(h.base + '/power-requests').expect(200)).body).toHaveLength(1);
  });
  it('never retries a lost response or unlocks it merely because the VM matches the target state', async () => {
    const h = await enrolled(), value = command(h.row.generation);
    control.executePower.mockImplementationOnce(async (_d, _r, _a, before) => { await before(); fakeProviderWrites++; throw new Error('sensitive-lost-response'); });
    expect((await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(202)).body.status).toBe('outcome-unknown');
    vm.mockImplementation(async (doc, resourceId) => ({ ...detail(doc, resourceId), state: 'stopped' }));
    expect((await a.agent.get(h.base + '/power/' + value.requestId).expect(200)).body).toMatchObject({ status: 'outcome-unknown', observedState: 'stopped' });
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(command(h.row.generation, 1)).expect(409);
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(202); expect(fakeProviderWrites).toBe(1); expect(control.executePower).toHaveBeenCalledTimes(1);
    const pending = (await a.agent.get(h.base + '/power-pending').query({ resourceId: awsResource }).expect(200)).body; expect(pending.pending.status).toBe('outcome-unknown'); expect(pending.version).toBe(1);
  });
  it('revocation during provider preflight prevents the dispatch fence', async () => {
    const h = await enrolled(), value = command(h.row.generation); let entered!: () => void, release!: () => void;
    const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
    control.executePower.mockImplementationOnce(async (_d, _r, _a, before) => { entered(); await gate; await before(); fakeProviderWrites++; return { status: 'accepted', state: 'stopping' }; });
    const operation = a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).then(r => r); await started;
    try { await a.agent.post(h.base + '/control/revoke').set('x-csrf-token', a.csrf).send({ expectedGeneration: h.row.generation }).expect(201); }
    finally { release(); }
    expect((await operation).body.status).toBe('failed'); expect(fakeProviderWrites).toBe(0);
    const op = await app.get(OrgStore).for(a.orgId).collection<{ _id: string; fencedAt?: Date | null; resolution?: unknown }>('cloud_power').findOne({ _id: 'req:' + value.requestId }); expect(op!.fencedAt).toBeNull();
  });
  it('membership removal during preflight prevents the dispatch fence', async () => {
    const h = await enrolled(), value = command(h.row.generation); let entered!: () => void, release!: () => void;
    const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
    control.executePower.mockImplementationOnce(async (_d, _r, _a, before) => { entered(); await gate; await before(); fakeProviderWrites++; return { status: 'accepted', state: 'stopping' }; });
    const operation = a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).then(r => r); await started;
    const members = mongo.registryCollection('memberships');
    try { await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } }); release(); expect((await operation).body.status).toBe('failed'); expect(fakeProviderWrites).toBe(0); }
    finally { release(); await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
  });
  it('requires operator/admin power rights and an explicit start charge acknowledgment', async () => {
    const h = await enrolled(), value = command(h.row.generation), members = mongo.registryCollection('memberships');
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send({ ...value, action: 'start' }).expect(400);
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send({ ...value, nonce: 'forged' }).expect(400);
    await b.agent.post(h.base + '/power').set('x-csrf-token', b.csrf).send(value).expect(404);
    try {
      await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } });
      await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(403);
      await a.agent.post(h.base + '/control/revoke').set('x-csrf-token', a.csrf).send({ expectedGeneration: h.row.generation }).expect(403);
    } finally { await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
    expect(fakeProviderWrites).toBe(0);
  });
  it('closes uncertain requests only by explicit admin attestation, preserving their fence and intent version', async () => {
    const h = await enrolled(), value = command(h.row.generation);
    control.executePower.mockImplementationOnce(async (_d, _r, _a, before) => { await before(); fakeProviderWrites++; throw new Error('lost'); });
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(202);
    const resolve = h.base + '/power/' + value.requestId + '/resolve', body = { expectedGeneration: h.row.generation, providerSettled: true, reason: 'Confirmed the earlier AWS operation has finished independently.' };
    await a.agent.post(resolve).set('x-csrf-token', a.csrf).send(body).expect(409);
    const col = app.get(OrgStore).for(a.orgId).collection<{ _id: string; fencedAt?: Date | null; lastDispatchAt?: Date; resolution?: unknown }>('cloud_power');
    await col.updateOne({ _id: 'req:' + value.requestId }, { $set: { fencedAt: new Date(Date.now() - 180_000) } });
    // A later intent→power phase owns a new dispatch window even if its first fence is old.
    await a.agent.post(resolve).set('x-csrf-token', a.csrf).send(body).expect(409);
    await col.updateOne({ _id: 'req:' + value.requestId }, { $set: { lastDispatchAt: new Date(Date.now() - 180_000) } });
    await a.agent.post(resolve).set('x-csrf-token', a.csrf).send({ ...body, providerSettled: false }).expect(400);
    const resolved = (await a.agent.post(resolve).set('x-csrf-token', a.csrf).send(body).expect(201)).body;
    expect(resolved).toMatchObject({ status: 'operator-closed', code: 'operator-attested', powerVersion: 1 });
    const saved = await col.findOne({ _id: 'req:' + value.requestId }); expect(saved!.fencedAt).toBeInstanceOf(Date); expect(saved!.resolution).toMatchObject({ kind: 'operator-attestation', actorUserId: a.userId, reason: body.reason });
    expect((await a.agent.get(h.base + '/power-pending').query({ resourceId: awsResource }).expect(200)).body).toEqual({ version: 1, pending: null });
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(202); expect(fakeProviderWrites).toBe(1);
    await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(command(h.row.generation, 0)).expect(409);
  });
  it('keeps journal access after disconnect but performs no provider reads', async () => {
    const h = await enrolled(), value = command(h.row.generation); await a.agent.post(h.base + '/power').set('x-csrf-token', a.csrf).send(value).expect(202);
    await a.agent.post(h.base + '/disconnect').set('x-csrf-token', a.csrf).send({}).expect(201); const calls = vm.mock.calls.length;
    expect((await a.agent.get(h.base + '/power/' + value.requestId).expect(200)).body.status).toBe('accepted'); expect(vm).toHaveBeenCalledTimes(calls);
    expect((await a.agent.get(h.base + '/power-requests').expect(200)).body).toHaveLength(1); await b.agent.get(h.base + '/power-requests').expect(404);
  });
  it('uses real Mongo transactions to roll back both connection fencing and the command on failure', async () => {
    const h = await enrolled(), store = app.get(OrgStore), repo = app.get(CloudPowerRepo), context = await app.get(OrgService).resolveContext(a.userId, a.orgId);
    const value = command(h.row.generation) as Parameters<CloudPowerRepo['claim']>[2], claimed = await repo.claim(context, h.doc, value);
    const failing = Object.create(store) as OrgStore;
    failing.withTransaction = async (fn, options) => store.withTransaction(async session => { await fn(session); throw new Error('forced rollback after both writes'); }, options);
    await expect(new CloudPowerRepo(failing).fence(context, h.doc, claimed.record)).rejects.toThrow('forced rollback');
    const current = await store.for(a.orgId).collection<CloudConnectionDoc>('cloud_connections').findOne({ _id: h.doc._id });
    expect(current!.aws!.control!.dispatchFence).toBe(0); expect((await repo.get(context, h.doc._id, value.requestId))!.fencedAt).toBeNull();
  });
  it('a real Mongo dispatch fence conflicts with revocation until the transaction commits', async () => {
    const h = await enrolled(), store = app.get(OrgStore), repo = app.get(CloudPowerRepo), context = await app.get(OrgService).resolveContext(a.userId, a.orgId);
    const value = command(h.row.generation) as Parameters<CloudPowerRepo['claim']>[2], claimed = await repo.claim(context, h.doc, value);
    let entered!: () => void, release!: () => void; const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
    const held = Object.create(store) as OrgStore;
    held.withTransaction = async (fn, options) => store.withTransaction(async session => { const result = await fn(session); entered(); await gate; return result; }, options);
    const fencing = new CloudPowerRepo(held).fence(context, h.doc, claimed.record); await started;
    try { await expect(store.for(a.orgId).collection<CloudConnectionDoc>('cloud_connections').findOneAndUpdate({ _id: h.doc._id }, { $set: { 'aws.control.status': 'revoked' } }, { maxTimeMS: 250 })).rejects.toMatchObject({ code: 50 }); }
    finally { release(); await fencing; }
    expect((await repo.get(context, h.doc._id, value.requestId))!.status).toBe('dispatching');
    expect((await store.for(a.orgId).collection<CloudConnectionDoc>('cloud_connections').findOne({ _id: h.doc._id }))!.aws!.control!.dispatchFence).toBe(1);
  });
  it('two independent repositories cannot claim two commands at the same intent version', async () => {
    const h = await enrolled(), store = app.get(OrgStore), context = await app.get(OrgService).resolveContext(a.userId, a.orgId);
    const one = new CloudPowerRepo(store), two = new CloudPowerRepo(store), value = command(h.row.generation) as Parameters<CloudPowerRepo['claim']>[2];
    const results = await Promise.allSettled([one.claim(context, h.doc, value), two.claim(context, h.doc, { ...value, requestId: randomBytes(16).toString('hex') })]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect(results.filter(r => r.status === 'rejected')).toHaveLength(1); expect((await one.pending(context, h.doc._id, awsResource)).version).toBe(1);
  });

  async function billingPrepared() {
    const row = await create(), base = `/api/mt/cloud-connections/${row.id}`;
    await a.agent.post(base + '/verify').set('x-csrf-token', a.csrf).send({}).expect(201);
    const result = (await a.agent.post(base + '/billing/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 1 }).expect(201)).body;
    return { row, base, result };
  }
  it('prepares independent primary-view billing trust and preserves original inventory and shared ownership', async () => {
    const h = await billingPrepared(), col = app.get(OrgStore).for(a.orgId).collection<CloudConnectionDoc>('cloud_connections');
    const doc = (await col.findOne({ _id: h.row.id }))!;
    expect(doc.generation).toBe(2); expect(doc.aws!.billing!.ownershipNonce).toBe(doc.aws!.ownershipNonce);
    expect(doc.aws!.billing!.externalId).not.toBe(doc.aws!.externalId);
    const stack = JSON.parse(h.result.artifact.content);
    expect(stack.Resources.InventoryRole).toBeUndefined(); expect(stack.Resources.BillingRole).toBeDefined();
    expect(stack.Parameters.RoleName.Default).toBe(`idlezero-billing-${h.row.id}`);
    const policy = stack.Resources.BillingRole.Properties.Policies[0].PolicyDocument;
    expect(policy.Statement).toContainEqual({ Effect: 'Allow', Action: ['ce:GetCostAndUsage'], Resource: ['arn:aws:billing::123456789012:billingview/primary'] });
    expect(JSON.stringify(policy)).not.toMatch(/ec2:|Create|Update|Delete|Modify/);
    expect((await a.agent.post(h.base + '/billing/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2 }).expect(201)).body).toEqual(h.result);
    await a.agent.post(h.base + '/control/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2 }).expect(201);
    const both = (await col.findOne({ _id: h.row.id }))!;
    expect(both.aws!.control!.nonce).toBe(doc.aws!.billing!.ownershipNonce);
    expect(both.aws!.roleArn).toBe(doc.aws!.roleArn); expect(both.aws!.externalId).toBe(doc.aws!.externalId);
    expect(billing.query).not.toHaveBeenCalled(); expect(fakeProviderWrites).toBe(0);
  });
  it('verifies only billing trust, publishes no secret and never claims a paid cost permission check', async () => {
    const h = await billingPrepared();
    await a.agent.post(h.base + '/billing/verify').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2, setupApplied: false }).expect(400);
    const verified = (await a.agent.post(h.base + '/billing/verify').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2, setupApplied: true }).expect(201)).body;
    expect(verified).toMatchObject({ generation: 3, trustVerified: true, costPermissionChecked: false, billedQueries: 0 });
    const row = (await a.agent.get('/api/mt/cloud-connections').expect(200)).body.find((r: { id: string }) => r.id === h.row.id);
    expect(row).toMatchObject({ awsBilling: { status: 'trust-verified', verification: 'trust-only' }, capabilities: { cost: false } });
    const doc = await app.get(OrgStore).for(a.orgId).collection<CloudConnectionDoc>('cloud_connections').findOne({ _id: h.row.id });
    expect(JSON.stringify(row)).not.toContain(doc!.aws!.billing!.externalId); expect(row).not.toHaveProperty('aws');
    expect(billing.verifyTrust).toHaveBeenCalledTimes(1); expect(billing.query).not.toHaveBeenCalled();
    await a.agent.post(h.base + '/billing/revoke').set('x-csrf-token', a.csrf).send({ expectedGeneration: 3 }).expect(201);
    expect(billing.query).not.toHaveBeenCalled();
  });
  it('denies foreign tenants, viewers and caller-supplied billing trust fields', async () => {
    const h = await billingPrepared();
    await b.agent.get(h.base + '/billing/setup').expect(404);
    await a.agent.post(h.base + '/billing/prepare').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2, ownershipNonce: 'forged' }).expect(400);
    const members = mongo.registryCollection('memberships');
    try {
      await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } });
      await a.agent.get(h.base + '/billing/setup').expect(403);
      await a.agent.post(h.base + '/billing/verify').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2, setupApplied: true }).expect(403);
    } finally { await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
    expect(billing.verifyTrust).not.toHaveBeenCalled(); expect(billing.query).not.toHaveBeenCalled();
  });
  it('admin revocation during a billing trust check prevents publishing verified authority', async () => {
    const h = await billingPrepared(); let entered!: () => void, release!: () => void;
    const started = new Promise<void>(r => { entered = r; }), wait = new Promise<void>(r => { release = r; });
    billing.verifyTrust.mockImplementationOnce(async () => { entered(); await wait; });
    const operation = a.agent.post(h.base + '/billing/verify').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2, setupApplied: true }).then(r => r); await started;
    const members = mongo.registryCollection('memberships');
    try {
      await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } }); release(); expect((await operation).status).toBe(403);
      const doc = await app.get(OrgStore).for(a.orgId).collection<CloudConnectionDoc>('cloud_connections').findOne({ _id: h.row.id });
      expect(doc!.aws!.billing!.status).toBe('prepared');
    } finally { release(); await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
    expect(billing.query).not.toHaveBeenCalled();
  });

  async function paidAllowance() {
    const h = await billingPrepared();
    await a.agent.post(h.base + '/billing/verify').set('x-csrf-token', a.csrf).send({ expectedGeneration: 2, setupApplied: true }).expect(201);
    costEnabled = true;
    const approval = { expectedGeneration: 3, approvalId: randomBytes(16).toString('hex'), maxRequests: 1, acknowledgePaidQueries: true };
    const budget = (await a.agent.post(h.base + '/cost/approve').set('x-csrf-token', a.csrf).send(approval).expect(201)).body;
    return { ...h, approval, budget, command: { expectedGeneration: 3, budgetId: budget.budgetId, requestId: randomBytes(16).toString('hex'), acknowledgePaidQuery: true } };
  }
  it('persists a single explicitly approved cost result and serves cache/replay without more provider queries', async () => {
    const h = await paidAllowance();
    expect(h.budget.estimatedMaximumQueryChargesUsd).toBe('0.01');
    const again = (await a.agent.post(h.base + '/cost/approve').set('x-csrf-token', a.csrf).send(h.approval).expect(201)).body;
    expect(again.expiresAt).toBe(h.budget.expiresAt);
    billing.query.mockImplementationOnce(async (doc, _budget, window, before) => {
      await before(); return { status: 'available', code: 'tagged-slice-coverage-unverified', scope: 'tagged-usage-slice', accountId: doc.scopeId,
        window, amount: '12.34', currency: 'USD', collectedAt: new Date().toISOString(), estimated: true, providerDataThrough: null, coverage: 'unverified', completeAccountBill: false };
    });
    const first = (await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send(h.command).expect(201)).body;
    expect(first.snapshot.amount).toBe('12.34'); expect(first.latest.state).toBe('finished');
    const replay = (await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send(h.command).expect(201)).body;
    expect(replay.replay).toBe(true);
    const cached = (await a.agent.get(h.base + '/cost').expect(200)).body;
    expect(cached.snapshot.amount).toBe('12.34'); expect(cached.source).toBe('persisted-only');
    expect(JSON.stringify(cached)).not.toMatch(/externalId|ownershipNonce|authorizationHash/);
    await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send({ ...h.command, requestId: randomBytes(16).toString('hex') }).expect(409);
    expect(billing.query).toHaveBeenCalledTimes(1);
  });
  it('retains ambiguous paid outcomes without retry or invented zero cost', async () => {
    const h = await paidAllowance();
    billing.query.mockImplementationOnce(async (_doc, _budget, _window, before) => { await before(); throw new Error('Lost response'); });
    const response = (await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send(h.command).expect(201)).body;
    expect(response.latest.state).toBe('outcome-unknown'); expect(response.snapshot).toBeNull();
    await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send(h.command).expect(201);
    expect(billing.query).toHaveBeenCalledTimes(1);
  });
  it('preserves definite billing denials and truthfully refuses a missing allowance revocation', async () => {
    const h = await paidAllowance();
    billing.query.mockImplementationOnce(async (_doc, _budget, _window, before) => { await before(); throw new ForbiddenException({ code: 'cost-forbidden' }); });
    const response = (await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send(h.command).expect(201)).body;
    expect(response.latest).toMatchObject({ state: 'failed', code: 'cost-forbidden' }); expect(response.snapshot).toBeNull();
    await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send(h.command).expect(201);
    expect(billing.query).toHaveBeenCalledTimes(1);
    await a.agent.post(h.base + '/cost/revoke').set('x-csrf-token', a.csrf).send({ expectedGeneration: 3, budgetId: 'budget:' + 'f'.repeat(32) }).expect(404);
    await a.agent.post(h.base + '/cost/revoke').set('x-csrf-token', a.csrf).send({ expectedGeneration: 3, budgetId: h.budget.budgetId }).expect(201);
    await a.agent.post(h.base + '/cost/revoke').set('x-csrf-token', a.csrf).send({ expectedGeneration: 3, budgetId: h.budget.budgetId }).expect(201);
  });
  it('allows auditors cached financial reads only and rejects foreign, forged and unacknowledged cost queries', async () => {
    const h = await paidAllowance();
    await b.agent.get(h.base + '/cost').expect(404);
    await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send({ ...h.command, acknowledgePaidQuery: false }).expect(400);
    await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send({ ...h.command, accountId: '999999999999' }).expect(400);
    const members = mongo.registryCollection('memberships');
    try {
      await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'auditor' } });
      await a.agent.get(h.base + '/cost').expect(200);
      await a.agent.post(h.base + '/cost/query').set('x-csrf-token', a.csrf).send(h.command).expect(403);
      await a.agent.post(h.base + '/cost/approve').set('x-csrf-token', a.csrf).send(h.approval).expect(403);
      await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } });
      await a.agent.get(h.base + '/cost').expect(403);
    } finally { await members.updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
    expect(billing.query).not.toHaveBeenCalled();
  });

});
