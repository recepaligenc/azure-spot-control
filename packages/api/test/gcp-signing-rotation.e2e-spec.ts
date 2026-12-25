import { isLocalTestMongo } from './mongo-guard';
process.env.REQUIRE_2FA = 'false';
process.env.AUTH_SSO_ENABLED = 'false';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync } from 'node:crypto';
import { createLocalJWKSet, jwtVerify, type JWK } from 'jose';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService, type OrgContext, type OrgDoc } from '../src/org/org.service';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { CloudConnectionsRepo, type CloudConnectionDoc } from '../src/org/mt-cloud-connections/cloud-connections.repo';
import { CloudConnectionsService } from '../src/org/mt-cloud-connections/cloud-connections.service';
import { ConnectionArtifactsService } from '../src/org/mt-onboarding/connection-artifacts.service';
import { CloudConnectionFactory } from '../src/providers/cloud-connection-factory';
import { AwsLiveSdk } from '../src/providers/aws/aws-live-sdk';
import { GcpWorkloadAssertion } from '../src/providers/gcp/gcp-workload-assertion.port';
import { seedUser } from './seed-user';

// Only Google's wire responses are simulated. HTTP/session/guards, signing, STS request,
// impersonation, project validation, inventory parsing and Mongo CAS remain production code.
describe('GCP uploaded JWKS rotation with real signatures and Mongo CAS', () => {
  let app: INestApplication, mongo: MongoService, repo: CloudConnectionsRepo;
  let a: Awaited<ReturnType<typeof signIn>>, b: Awaited<ReturnType<typeof signIn>>;
  const issuer = 'https://gateway.test/oidc/cloud';
  const oldPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const nextPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = (key: typeof oldPair.privateKey) => key.export({ format: 'pem', type: 'pkcs8' }).toString();
  const keys = [{ kid: 'old', privateKeyPem: pem(oldPair.privateKey) }, { kid: 'next', privateKeyPem: pem(nextPair.privateKey) }];
  const publicKey = (kid: string, pair = kid === 'old' ? oldPair : nextPair): JWK => ({ ...pair.publicKey.export({ format: 'jwk' }), kty: 'EC', kid, alg: 'ES256', use: 'sig' });
  const trusts = new Map<string, { subject: string; uploaded: JWK[] }>();
  const signedKids: string[] = [];
  let partial = false, holdInventory: (() => Promise<void>) | null = null;
  let fetchSpy: jest.SpyInstance;
  const originalEnv = Object.fromEntries(['GCP_WIF_ISSUER', 'GCP_WIF_KEY_ID', 'GCP_WIF_SIGNING_KEY_PEM', 'GCP_WIF_SIGNING_KEYRING_JSON'].map(name => [name, process.env[name]]));
  function configure(defaultKid = 'old', legacyKid: string | null = 'old', entries = keys) {
    process.env.GCP_WIF_ISSUER = issuer;
    delete process.env.GCP_WIF_KEY_ID; delete process.env.GCP_WIF_SIGNING_KEY_PEM;
    process.env.GCP_WIF_SIGNING_KEYRING_JSON = JSON.stringify({ v: 1, defaultKid, ...(legacyKid ? { legacyKid } : {}), keys: entries });
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  beforeAll(async () => {
    const local = isLocalTestMongo();
    const ci = process.env.CI === 'true' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '') && /^mongodb:\/\/(localhost|127\.0\.0\.1):27017\//.test(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || !(local || ci)) throw new Error('Use the isolated e2e.sh or CI Mongo job');
    configure();
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === 'https://sts.googleapis.com/v1/token') {
        const body = JSON.parse(String(init?.body));
        const trust = trusts.get(body.audience);
        if (!trust) return json({ error: 'identity-untrusted' }, 403);
        try {
          const verified = await jwtVerify(body.subjectToken, createLocalJWKSet({ keys: trust.uploaded }), { issuer, audience: `https:${body.audience}`, algorithms: ['ES256'] });
          if (verified.payload.sub !== trust.subject || body.subjectTokenType !== 'urn:ietf:params:oauth:token-type:jwt') throw new Error('subject mismatch');
          signedKids.push(verified.protectedHeader.kid!);
        } catch { return json({ error: 'signature-or-identity-untrusted' }, 403); }
        return json({ access_token: 'fake-sts-token', token_type: 'Bearer', expires_in: 120 });
      }
      if (url.startsWith('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-sts-token');
        expect(JSON.parse(String(init?.body))).toMatchObject({ lifetime: '900s' });
        return json({ accessToken: 'fake-sa-token', expireTime: new Date(Date.now() + 900_000).toISOString() });
      }
      if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/customer-project') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-sa-token');
        return json({ name: 'projects/123456789012', projectId: 'customer-project', state: 'ACTIVE' });
      }
      if (url.startsWith('https://compute.googleapis.com/compute/v1/projects/customer-project/aggregated/instances?')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-sa-token');
        if (holdInventory) await holdInventory();
        return json(partial ? { items: {}, unreachables: ['zones/europe-west1-b'] } : { items: {} });
      }
      throw new Error(`Unexpected test network request: ${new URL(url).origin}`);
    });
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ rawBody: true }); configureApp(app); await app.init(); await app.listen(0, '127.0.0.1');
    mongo = app.get(MongoService); repo = app.get(CloudConnectionsRepo);
    if (!mongo.isConnected()) throw new Error('Local test Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    a = await signIn('gcp-rotation-owner-a', '198.51.100.91'); b = await signIn('gcp-rotation-owner-b', '198.51.100.92');
  }, 120000); // Two fresh indexed organizations; this setup budget is not an API latency assertion.
  beforeEach(() => { configure(); partial = false; holdInventory = null; fetchSpy.mockClear(); signedKids.length = 0; });
  afterAll(async () => {
    await app?.close(); fetchSpy?.mockRestore();
    for (const [name, value] of Object.entries(originalEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
  async function signIn(username: string, ip: string) {
    const password = 'Correct-Horse-Battery-1';
    const userId = await seedUser(app, username, await AuthService.hash(password), 'operator');
    const agent = request.agent(app.getHttpServer()).set('x-forwarded-for', ip);
    const firstCsrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', firstCsrf).send({ username, password }).expect(200);
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    if (!(await mongo.registryCollection('memberships').findOne({ userId }))) await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: username }).expect(201);
    const orgId = (await agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    const ctx: OrgContext = { userId, orgId, role: 'org-admin', subtreeIds: [orgId] };
    return { agent, csrf, userId, orgId, ctx };
  }
  function col() { return app.get(OrgStore).for(a.orgId).collection<CloudConnectionDoc>('cloud_connections'); }
  async function create() {
    const connection = (await a.agent.post('/api/mt/cloud-connections').set('x-csrf-token', a.csrf)
      .send({ provider: 'gcp', name: 'Rotation', projectId: 'customer-project', projectNumber: '123456789012' }).expect(201)).body;
    const doc = (await repo.get(a.ctx, connection.id))!;
    trusts.set(doc.gcp!.audience.replace(/^https:/, ''), { subject: `${a.orgId}:${connection.id}`, uploaded: [publicKey('old')] });
    return connection.id as string;
  }
  async function trust(id: string, kids = ['old', 'next']) {
    const doc = (await repo.get(a.ctx, id))!;
    trusts.get(doc.gcp!.audience.replace(/^https:/, ''))!.uploaded = kids.map(kid => publicKey(kid));
  }
  async function input(id: string, targetKid = 'next') {
    const metadata = (await a.agent.get(`/api/mt/cloud-connections/${id}/signing-key`).expect(200)).body;
    return { targetKid, expectedGeneration: metadata.generation, jwksDigest: metadata.jwksDigest };
  }
  function promote(id: string, body: object) { return a.agent.post(`/api/mt/cloud-connections/${id}/signing-key/verify`).set('x-csrf-token', a.csrf).send(body); }
  function verify(id: string) { return a.agent.post(`/api/mt/cloud-connections/${id}/verify`).set('x-csrf-token', a.csrf).send({}); }
  function barrier() {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
    holdInventory = () => { entered(); return wait; };
    return { started, release };
  }
  it('changing the global default preserves the existing pin and publishes the complete public union without caches or secrets', async () => {
    const id = await create(); await verify(id).expect(201); configure('next');
    await verify(id).expect(201); expect(signedKids).toEqual(['old', 'old']);
    const fresh = await create(); expect((await repo.get(a.ctx, fresh))!.gcp!.signingKey!.kid).toBe('next');
    const setup = await a.agent.get(`/api/mt/cloud-connections/${id}/setup`).expect(200);
    expect(setup.headers['cache-control']).toBe('private, no-store');
    expect(setup.body.content).toContain('old'); expect(setup.body.content).toContain('next');
    expect(setup.body.content).not.toMatch(/PRIVATE KEY|\\"d\\"/);
    const metadata = await a.agent.get(`/api/mt/cloud-connections/${id}/signing-key`).expect(200);
    expect(metadata.headers['cache-control']).toBe('private, no-store');
    expect(metadata.body.current).toMatchObject({ kid: 'old', verifiedAt: expect.any(String) });
  });
  it('a customer with old-only uploaded JWKS keeps its old pin until the actual replacement chain completes', async () => {
    const id = await create(); await verify(id).expect(201); const before = (await repo.get(a.ctx, id))!;
    const args = await input(id);
    for (let i = 0; i < 2; i++) expect((await promote(id, args).expect(503)).body.code).toBe('signing-key-verification-failed');
    expect(await repo.get(a.ctx, id)).toMatchObject({ status: 'connected', generation: before.generation, gcp: { signingKey: { kid: 'old' } } });
    const audits = app.get(OrgStore).for(a.orgId).collection('audit');
    expect(await audits.countDocuments({ action: 'cloud.connection.signing-key-check-failed', detail: `${id} gcp` })).toBe(2);
    await trust(id); const response = await promote(id, args).expect(201);
    expect(response.body.connection).toMatchObject({ generation: before.generation + 1, signingKey: { kid: 'next', status: 'available' } });
    await verify(id).expect(201); expect(signedKids.at(-1)).toBe('next');
    await promote(id, await input(id)).expect(201);
    expect((await repo.get(a.ctx, id))!.generation).toBe(before.generation + 1);
    expect(await audits.countDocuments({ providerEventId: `${id}:first-inventory` })).toBe(1);
    expect(await audits.countDocuments({ providerEventId: `${id}:signing-key:${before.generation + 1}:next` })).toBe(1);
  });
  it('stale generation, stale public digest and injected candidate fields fail before provider requests', async () => {
    const id = await create(), args = await input(id); fetchSpy.mockClear();
    await promote(id, { ...args, expectedGeneration: 99 }).expect(409);
    await promote(id, { ...args, jwksDigest: '0'.repeat(64) }).expect(409);
    await promote(id, { ...args, privateKeyPem: 'attacker' }).expect(400);
    await promote(id, { ...args, targetKid: '../old' }).expect(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('rotation enforces app authentication, CSRF, tenant isolation and current admin role', async () => {
    const id = await create(), args = await input(id); fetchSpy.mockClear();
    await request(app.getHttpServer()).get(`/api/mt/cloud-connections/${id}/signing-key`).expect(401);
    await a.agent.post(`/api/mt/cloud-connections/${id}/signing-key/verify`).send(args).expect(403);
    await b.agent.get(`/api/mt/cloud-connections/${id}/signing-key`).expect(404);
    await b.agent.post(`/api/mt/cloud-connections/${id}/signing-key/verify`).set('x-csrf-token', b.csrf).send(args).expect(404);
    await mongo.registryCollection('memberships').updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } });
    try { await a.agent.get(`/api/mt/cloud-connections/${id}/signing-key`).expect(403); await promote(id, args).expect(403); }
    finally { await mongo.registryCollection('memberships').updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } }); }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('historical absent and null pins bind only the explicit legacy kid once, even when the default is new', async () => {
    for (const nullValue of [false, true]) {
      const id = await create();
      if (nullValue) await col().updateOne({ _id: id }, { $set: { 'gcp.signingKey': null } } as never);
      else await col().updateOne({ _id: id }, { $unset: { 'gcp.signingKey': '' } });
      configure('next'); await verify(id).expect(201); await verify(id).expect(201);
      expect(await repo.get(a.ctx, id)).toMatchObject({ generation: 2, gcp: { signingKey: { kid: 'old', source: 'sts-verified' } } });
      expect(signedKids.at(-1)).toBe('old'); configure();
    }
  });
  it('an unbound connection with no legacy identity has explicit recovery, but ordinary mint never adopts the default', async () => {
    const id = await create(); await col().updateOne({ _id: id }, { $unset: { 'gcp.signingKey': '' } }); configure('next', null);
    expect((await verify(id).expect(503)).body.code).toBe('signing-key-unavailable'); expect(fetchSpy).not.toHaveBeenCalled();
    await a.agent.get(`/api/mt/cloud-connections/${id}/setup`).expect(200);
    const args = await input(id); await promote(id, args).expect(503); expect((await repo.get(a.ctx, id))!.gcp!.signingKey).toBeUndefined();
    await trust(id, ['next']); partial = true; await promote(id, args).expect(503); expect((await repo.get(a.ctx, id))!.gcp!.signingKey).toBeUndefined();
    partial = false; await promote(id, args).expect(201);
    expect(await repo.get(a.ctx, id)).toMatchObject({ generation: 2, gcp: { signingKey: { kid: 'next' } } });
  });
  it('disconnect while Google verification is in flight invalidates its generation and blocks promotion', async () => {
    const id = await create(); await trust(id); const args = await input(id), gate = barrier();
    const pending = promote(id, args).then(r => r); await gate.started;
    await a.agent.post(`/api/mt/cloud-connections/${id}/disconnect`).set('x-csrf-token', a.csrf).send({}).expect(201);
    gate.release(); expect((await pending).status).toBe(409);
    expect(await repo.get(a.ctx, id)).toMatchObject({ generation: 2, status: 'disconnected', gcp: { signingKey: { kid: 'old' } } });
  });
  it.each(['demotion', 'suspension'])('%s while Google verification is in flight prevents promotion', async mode => {
    const id = await create(); await trust(id); const args = await input(id), gate = barrier();
    const pending = promote(id, args).then(r => r); await gate.started;
    if (mode === 'demotion') await mongo.registryCollection('memberships').updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'viewer' } });
    else await mongo.registryCollection<OrgDoc>('orgs').updateOne({ _id: a.orgId }, { $set: { suspendedAt: new Date() } });
    try { gate.release(); expect((await pending).status).toBe(503); }
    finally {
      await mongo.registryCollection('memberships').updateOne({ userId: a.userId, orgId: a.orgId }, { $set: { role: 'org-admin' } });
      await mongo.registryCollection<OrgDoc>('orgs').updateOne({ _id: a.orgId }, { $set: { suspendedAt: null } });
    }
    expect(await repo.get(a.ctx, id)).toMatchObject({ generation: 1, gcp: { signingKey: { kid: 'old' } } });
  });
  it('missing private material is observable and does not silently fall back; explicit different-key recovery remains possible', async () => {
    const id = await create(); await verify(id).expect(201); configure('next', 'next', [keys[1]]);
    const list = (await a.agent.get('/api/mt/cloud-connections').expect(200)).body;
    expect(list.find((c: { id: string }) => c.id === id).signingKey).toMatchObject({ kid: 'old', status: 'unavailable' });
    fetchSpy.mockClear(); expect((await verify(id).expect(503)).body.code).toBe('signing-key-unavailable'); expect(fetchSpy).not.toHaveBeenCalled();
    await trust(id, ['next']); await promote(id, await input(id)).expect(201);
    expect((await repo.get(a.ctx, id))!.gcp!.signingKey!.kid).toBe('next');
  });
  it('two service replicas can prove the same candidate, but only one Mongo generation CAS wins', async () => {
    const id = await create(); await trust(id); const args = await input(id);
    const service = app.get(CloudConnectionsService);
    const replica = new CloudConnectionsService(repo, app.get(CloudConnectionFactory), app.get(AwsLiveSdk), app.get(GcpWorkloadAssertion), app.get(ConnectionArtifactsService), app.get(MongoAuditRepo), app.get(OrgService));
    let reached = 0, both!: () => void, release!: () => void;
    const ready = new Promise<void>(r => { both = r; }), wait = new Promise<void>(r => { release = r; });
    holdInventory = async () => { if (++reached === 2) both(); await wait; };
    const pending = Promise.allSettled([service.verifySigningKey(a.ctx, id, args), replica.verifySigningKey(a.ctx, id, args)]);
    await ready; release(); const results = await pending;
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(await repo.get(a.ctx, id)).toMatchObject({ generation: 2, gcp: { signingKey: { kid: 'next' } } });
  });
  it('lost Mongo acknowledgement after an actual committed promotion reports unknown outcome and preserves the saved pin', async () => {
    const id = await create(); await trust(id); const args = await input(id), original = repo.promoteSigningKey.bind(repo);
    const spy = jest.spyOn(repo, 'promoteSigningKey').mockImplementationOnce(async (...params) => { await original(...params); throw new Error('lost acknowledgement after committed write'); });
    try { expect((await promote(id, args).expect(503)).body.code).toBe('signing-key-result-unknown'); }
    finally { spy.mockRestore(); }
    expect(await repo.get(a.ctx, id)).toMatchObject({ generation: 2, gcp: { signingKey: { kid: 'next' } } });
    expect(await app.get(OrgStore).for(a.orgId).collection('audit').countDocuments({ action: 'cloud.connection.signing-key-check-failed', detail: `${id} gcp` })).toBe(0);
    await promote(id, await input(id)).expect(201); expect((await repo.get(a.ctx, id))!.generation).toBe(2);
  });
});
