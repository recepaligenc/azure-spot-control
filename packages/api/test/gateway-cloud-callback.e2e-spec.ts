import { isIsolatedTestMongo } from './mongo-guard';
process.env.AZURE_INTERACTIVE_ENABLED = 'true';
process.env.AUTH_PERSONAL_SIGNIN_ENABLED = 'true'; // stale flags must not recreate application Microsoft login
process.env.AUTH_SSO_ENABLED = 'false';
process.env.AUTH_SSO_CLIENT_ID = 'gateway-connect-test';
process.env.AUTH_SSO_CLIENT_SECRET = 'gateway-connect-test-secret';
process.env.AZURE_INTERACTIVE_REDIRECT_URI = 'https://gateway.test/api/mt/azure-interactive/callback';
process.env.REQUIRE_2FA = 'false';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Express } from 'express';
import type { SessionData } from 'express-session';
import { MongoClient, type Db, type Document } from 'mongodb';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { EntraOidcProvider } from '../src/auth/oidc/entra-oidc.provider';
import { FakeEntra } from '../src/auth/oidc/test-entra';
import { OrgService } from '../src/org/org.service';
import { buildApp } from '../../gateway/src/app';
import type { GatewayConfig } from '../../gateway/src/config';
import { ContextSigner } from '../../gateway/src/context-signer';
import { makeCsrf } from '../../gateway/src/csrf';
import { MockOidc } from '../../gateway/src/oidc-mock';
import { OrgDirectory } from '../../gateway/src/org-directory';
import { createSessionCrypto } from '../../gateway/src/session-crypto';
import { createGatewaySessionStore, type GatewaySessionStore } from '../../gateway/src/session-store';
import type { KcSessionDoc } from '../../gateway/src/routes/session';

// ARM access belongs to a real Azure resource tenant, including for personal-account guests.
const TENANT = '33333333-2222-3333-4444-555555555555';
const SUB = '11111111-2222-3333-4444-555555555555';
const cookieHeaders = (headers: Record<string, unknown>): string[] => {
  const value = headers['set-cookie'];
  return Array.isArray(value) ? value as string[] : typeof value === 'string' ? [value] : [];
};
describe('Gateway → signed Nest context → cloud callback', () => {
  let api: INestApplication, gateway: Express, client: MongoClient, db: Db, store: GatewaySessionStore, dir: OrgDirectory;
  let entra: FakeEntra, exchange: jest.SpyInstance;
  const originalFetch = global.fetch;
  let sequence = 0;
  beforeAll(async () => {
    if (!isIsolatedTestMongo()) throw new Error('Use an isolated local or explicit CI Mongo worker');
    const signer = await ContextSigner.create(); process.env.GATEWAY_CONTEXT_PUBLIC_KEY = signer.publicKeyPem;
    entra = new FakeEntra({ clientId: 'gateway-connect-test' }); exchange = jest.spyOn(entra, 'exchangeCode');
    // This suite validates real gateway signing + Nest guards/session middleware. Provider transport is covered
    // separately by azure-interactive-connect.e2e-spec.ts; no external network is allowed here.
    global.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.origin !== 'https://management.azure.com') throw new Error('Unexpected external request');
      if (url.pathname === '/subscriptions') return new Response(JSON.stringify({ value: [{ subscriptionId: SUB, displayName: 'test' }] }), { status: 200 });
      if (url.pathname === '/tenants') return new Response(JSON.stringify({ value: [{ tenantId: TENANT, displayName: 'test' }] }), { status: 200 });
      throw new Error('Unexpected ARM request');
    }) as typeof fetch;
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(EntraOidcProvider).useValue(entra).compile();
    api = module.createNestApplication({ rawBody: true }); configureApp(api); await api.init(); await api.listen(0, '127.0.0.1');
    if (!api.get(MongoService).isConnected()) throw new Error('Local Mongo required');
    client = await MongoClient.connect(process.env.MONGO_URI!); db = client.db(process.env.MONGO_DB);
    await db.dropDatabase(); await api.get(MongoService).reconcileRegistryIndexes();
    dir = new OrgDirectory(db); await dir.ensureIndexes();
    const keyring = { activeKid: 'e2e', keys: { e2e: Buffer.alloc(32, 23).toString('base64') } };
    store = await createGatewaySessionStore(db, createSessionCrypto(keyring));
    const cfg: GatewayConfig = { port: 0, apiTarget: await api.getUrl(), keycloakTarget: 'http://127.0.0.1:1',
      oidcIssuer: 'https://mock.idp/realms/idlezero', oidcClientId: 'test', oidcClientSecret: 'test',
      publicOrigin: 'http://gateway.test', webOrigin: 'http://gateway.test', sessionSecret: 'test-gateway-session-secret-minimum-32-characters',
      sessionKeyring: keyring, csrfSecret: 'test-gateway-csrf-secret', mongoUri: process.env.MONGO_URI!, mongoDb: process.env.MONGO_DB!,
      require2fa: false, jitProvision: true, mockIdp: true, isProd: false };
    gateway = buildApp({ cfg, signer, dir, oidc: new MockOidc({ refreshToken: 'mock-refresh-OK' }), csrf: makeCsrf(cfg.csrfSecret, false), sessionStore: store,
      kcSessions: db.collection<KcSessionDoc>('gw_kc_sessions') });
  });
  afterAll(async () => { global.fetch = originalFetch; await client?.close(); await api?.close(); });
  async function login() {
    const agent = request.agent(gateway);
    const start = await agent.get('/session/login').expect(302);
    const location = new URL(start.headers.location);
    const response = await agent.get(location.pathname + location.search).expect(302);
    expect(cookieHeaders(response.headers).some(cookie => cookie.startsWith('idlezero.sid='))).toBe(false);
    const csrf = (await agent.get('/session/csrf').expect(200)).body.token as string;
    const me = (await agent.get('/session/me').expect(200)).body;
    return { agent, csrf, me };
  }
  async function start(user: Awaited<ReturnType<typeof login>>) {
    const response = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ tenantId: TENANT }).expect(201);
    expect(new URL(response.body.authorizeUrl).pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    const url = new URL(response.body.authorizeUrl), code = `test-code-${++sequence}`;
    entra.primeCode(code, { idToken: entra.mintIdToken({ tid: TENANT, oid: 'cloud-person', nonce: url.searchParams.get('nonce')! }), accessToken: 'arm-test-access', expiresIn: 3600 });
    return { code, state: url.searchParams.get('state')! };
  }
  it('gateway-only app login completes cloud consent without creating any API session or user', async () => {
    const user = await login(), q = await start(user);
    const usersBefore = await db.collection('users').countDocuments(), apiSessionsBefore = await db.collection('sessions').countDocuments();
    const result = await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302);
    expect(result.headers.location).toMatch(/^\/accounts\?azure_connection=connected&azure_connection_id=[0-9a-f]{48}$/);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['referrer-policy']).toBe('no-referrer');
    expect(cookieHeaders(result.headers).some(cookie => cookie.startsWith('idlezero.sid='))).toBe(false);
    const status = await user.agent.get('/api/mt/azure-interactive/status').expect(200);
    expect(status.body.connections).toHaveLength(1); expect(JSON.stringify(status.body)).not.toContain('arm-test-access');
    const connection = status.body.connections[0].id as string;
    const input = { connection, name: 'Gateway Azure', subscriptionId: SUB };
    await user.agent.post('/api/mt/azure-interactive/configure').send(input).expect(403);
    const configured = await user.agent.post('/api/mt/azure-interactive/configure').set('x-csrf-token', user.csrf).send(input).expect(201);
    expect(configured.body).toMatchObject({ id: connection, name: 'Gateway Azure', scope: { subscriptionId: SUB } });
    await user.agent.post('/api/mt/azure-interactive/disconnect').set('x-csrf-token', user.csrf).send({ connection }).expect(201);
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    expect(await db.collection('users').countDocuments()).toBe(usersBefore);
    expect(await db.collection('sessions').countDocuments()).toBe(apiSessionsBefore);
  });
  it('gateway-bound discovery automatically advances to Azure authorization and rejects another browser on both phases', async () => {
    const user = await login(), other = await login();
    const beforeUsers = await db.collection('users').countDocuments(), beforeSessions = await db.collection('sessions').countDocuments();
    const started = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({}).expect(201);
    const first = new URL(started.body.authorizeUrl);
    expect(first.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(first.searchParams.get('scope')).toBe('openid profile');
    const code = `identity-${++sequence}`;
    entra.primeCode(code, { idToken: entra.mintIdToken({ tid: TENANT, oid: 'cloud-person', nonce: first.searchParams.get('nonce')! }) });
    const q = { code, state: first.searchParams.get('state')! };
    expect((await other.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302)).headers.location).toContain('azure_connection=browser');
    const continued = await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302);
    const next = new URL(continued.headers.location);
    expect(next.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(next.searchParams.get('state')).not.toBe(q.state);
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    const armCode = `azure-${++sequence}`;
    entra.primeCode(armCode, { idToken: entra.mintIdToken({ tid: TENANT, oid: 'cloud-person', nonce: next.searchParams.get('nonce')! }), accessToken: 'arm-test-access', expiresIn: 3600 });
    const second = { code: armCode, state: next.searchParams.get('state')! };
    expect((await other.agent.get('/api/mt/azure-interactive/callback').query(second).expect(302)).headers.location).toContain('azure_connection=browser');
    expect((await user.agent.get('/api/mt/azure-interactive/callback').query(second).expect(302)).headers.location).toMatch(/^\/accounts\?azure_connection=connected&azure_connection_id=[0-9a-f]{48}$/);
    expect((await user.agent.get('/api/mt/azure-interactive/callback').query(second).expect(302)).headers.location).toContain('azure_connection=expired');
    expect(await db.collection('users').countDocuments()).toBe(beforeUsers);
    expect(await db.collection('sessions').countDocuments()).toBe(beforeSessions);
  });
  it('parallel start/status requests retain one gateway actor and consume callback state once', async () => {
    const user = await login(), before = exchange.mock.calls.length;
    const [q] = await Promise.all([start(user), ...Array.from({ length: 4 }, () => user.agent.get('/api/mt/azure-interactive/status').expect(200))]);
    const responses = await Promise.all([user.agent.get('/api/mt/azure-interactive/callback').query(q), user.agent.get('/api/mt/azure-interactive/callback').query(q)]);
    expect(responses.map(r => new URL(r.headers.location, 'https://app.test').searchParams.get('azure_connection')).sort()).toEqual(['connected', 'expired']);
    expect(exchange.mock.calls.length - before).toBe(1);
    expect(await db.collection('sessions').countDocuments()).toBe(0);
  });
  it('a second browser with the same user and a different active org cannot consume the initiating actor state', async () => {
    const user = await login(), second = await login(), q = await start(user), before = exchange.mock.calls.length;
    const otherBrowser = await second.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302);
    expect(otherBrowser.headers.location).toBe('/accounts?azure_connection=browser');
    const org = await api.get(OrgService).createOrg({ name: 'second workspace' }, user.me.userId);
    const otherOrg = await user.agent.get('/api/mt/azure-interactive/callback').set('x-idlezero-org', org._id).query(q).expect(302);
    expect(otherOrg.headers.location).toBe('/accounts?azure_connection=browser'); expect(exchange.mock.calls.length).toBe(before);
    expect((await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302)).headers.location).toMatch(/^\/accounts\?azure_connection=connected&azure_connection_id=[0-9a-f]{48}$/);
  });
  it('missing/deleted gateway sessions do not reach code exchange even with a forged context', async () => {
    const user = await login(), q = await start(user), before = exchange.mock.calls.length;
    const anonymous = await request(gateway).get('/api/mt/azure-interactive/callback').set('x-idlezero-internal-context', 'spoofed').query(q).expect(303);
    expect(anonymous.headers.location).toBe('http://gateway.test/accounts?azure_connection=expired');
    await request(gateway).post('/session/backchannel-logout').type('form').send({ logout_token: 'mock-logout:mock-sid-1' }).expect(200);
    const deleted = await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(303);
    expect(deleted.headers.location).toBe('http://gateway.test/accounts?azure_connection=expired'); expect(exchange.mock.calls.length).toBe(before);
  });
  it('a backchannel persistence failure reports 503, retains the join, and retries successfully in Mongo', async () => {
    const user = await login();
    const joins = await db.collection<KcSessionDoc>('gw_kc_sessions').find({}).toArray();
    expect(joins).toHaveLength(1);
    const failure = jest.spyOn(store, 'destroy').mockImplementation((_sid, callback) => callback?.(new Error('injected store failure')));
    try {
      await request(gateway).post('/session/backchannel-logout').type('form').send({ logout_token: 'mock-logout:mock-sid-1' }).expect(503);
      expect(await db.collection('gw_kc_sessions').countDocuments()).toBe(1);
      await user.agent.get('/session/me').expect(200);
    } finally { failure.mockRestore(); }
    await request(gateway).post('/session/backchannel-logout').type('form').send({ logout_token: 'mock-logout:mock-sid-1' }).expect(200);
    expect(await db.collection('gw_kc_sessions').countDocuments()).toBe(0);
    await user.agent.get('/session/me').expect(401);
  });
  it('signed requests never touch a co-present expired API session or revive its TTL', async () => {
    const user = await login();
    const sid = 'legacy-session-expired', expires = new Date(Date.now() + 500_000);
    const legacy = { cookie: { originalMaxAge: 7200_000, expires, httpOnly: true, path: '/' }, userId: user.me.userId, createdAt: Date.now() - 8 * 86400_000, authSource: 'password', authStrength: 'pwd' };
    const rows = db.collection<Document & { _id: string }>('sessions');
    await rows.insertOne({ _id: sid, expires, session: JSON.stringify(legacy) });
    // Installed cookie-signature has no declarations; use its actual signer for this legacy-cookie fixture.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const signature = require('cookie-signature') as { sign(value: string, secret: string): string };
    const cookie = `idlezero.sid=${encodeURIComponent('s:' + signature.sign(sid, process.env.SESSION_SECRET!))}`;
    const before = await rows.findOne({ _id: sid });
    const response = await user.agent.get('/api/mt/azure-interactive/status').set('Cookie', cookie).expect(200);
    expect(cookieHeaders(response.headers).some(value => value.startsWith('idlezero.sid='))).toBe(false);
    expect(await rows.findOne({ _id: sid })).toEqual(before);
    await request(gateway).get('/api/mt/azure-interactive/status').set('Cookie', cookie).expect(401);
    expect(await rows.findOne({ _id: sid })).toBeNull();
  });
  it('legacy plaintext gateway rows cannot authenticate and allow a fresh encrypted login', async () => {
    const user = await login();
    const joins = await db.collection<KcSessionDoc>('gw_kc_sessions').find({}).sort({ createdAt: -1 }).toArray();
    const sid = joins[0].sessionId;
    const data = await new Promise<SessionData>((resolve, reject) => store.get(sid, (err, data) => err ? reject(err) : resolve(data!)));
    await db.collection<Document & { _id: string }>('gw_sessions').updateOne({ _id: sid }, { $set: { session: data } });
    await user.agent.get('/session/me').expect(401);
    const response = await user.agent.get('/session/login').expect(302), location = new URL(response.headers.location);
    await user.agent.get(location.pathname + location.search).expect(302);
    await user.agent.get('/session/me').expect(200);
  });
});
