// Derive from the isolated run/worker DB; never share a fixture database with another suite.
if (process.env.MONGO_DB) process.env.MONGO_DB += '_interactive';
process.env.AZURE_INTERACTIVE_ENABLED = 'true';
// Old login flags cannot re-enable Microsoft application login; cloud authorization remains separate.
process.env.AUTH_PERSONAL_SIGNIN_ENABLED = 'true';
process.env.AUTH_SSO_CLIENT_ID = 'interactive-test-app';
process.env.AUTH_SSO_CLIENT_SECRET = 'interactive-test-secret';
process.env.AUTH_SSO_REDIRECT_URI = 'https://app.test/api/auth/oidc/callback';
process.env.AZURE_INTERACTIVE_REDIRECT_URI = 'https://app.test/api/mt/azure-interactive/callback';
process.env.AUTH_SSO_ENABLED = 'false';
process.env.AUTH_SSO_TENANT_ALLOWLIST = '';
process.env.REQUIRE_2FA = 'false';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { FakeEntra } from '../src/auth/oidc/test-entra';
import { assertMongoIfRequired } from './mongo-guard';
import { seedUser } from './seed-user';
import { AuthService } from '../src/auth/auth.service';
import { OrgStore } from '../src/org/org-store';
import { AzureDirectoryHistoryRepo } from '../src/org/repos/azure-directory-history.repo';
import { AzureConnectionMetricsRepo } from '../src/org/repos/azure-connection-metrics.repo';
import { ExpressGrantOperationRepo } from '../src/org/mt-onboarding/express-grant-operation.repo';
import type { AccountDoc } from '../src/org/repos/accounts.repo';
import type { ExpressAttemptDoc } from '../src/org/mt-onboarding/express-attempt.repo';

// A real resource tenant, not the shared Microsoft consumer directory.
const TENANT = '33333333-2222-3333-4444-555555555555';
const CONSUMER = '9188040d-6c67-4c5b-b112-36a304b66dad';
const SUB = '11111111-2222-3333-4444-555555555555';
const OTHER = '66666666-2222-3333-4444-555555555555';
const VM = `/subscriptions/${SUB}/resourceGroups/my-rg/providers/Microsoft.Compute/virtualMachines/my-spot`;

describe('Application login → Azure connection → actual transport (local provider server)', () => {
  let app: INestApplication, provider: http.Server, origin: string;
  const fetchOriginal = global.fetch;
  let entra: FakeEntra;
  let browserCounter = 0;
  const browser = () => request.agent(app.getHttpServer()).set('x-forwarded-for', `198.51.100.${++browserCounter}`);
  let counter = 0, powers = 0, denied = false, nextLink: string | undefined;
  const codes = new Map<string, { nonce: string; challenge: string; oid: string; amr?: string[]; tenant: string; identityOnly: boolean }>();
  const seenVerifier: string[] = [];
  const tokenAuthorities: string[] = [];
  const refreshGrants = new Map<string, string>();
  const armBearers = new Set(['local-arm-bearer']);
  let renewalRefused = false, refreshExchanges = 0;
  beforeAll(async () => {
    entra = new FakeEntra({ clientId: 'interactive-test-app' });
    provider = http.createServer(async (req, res) => {
      const u = new URL(req.url!, 'http://local');
      let raw = ''; for await (const chunk of req) raw += chunk.toString();
      const reply = (body: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (u.pathname === '/personal-azure.onmicrosoft.com/v2.0/.well-known/openid-configuration') return reply({ issuer: `https://login.microsoftonline.com/${TENANT}/v2.0` });
      if (u.pathname.endsWith('/token')) {
        tokenAuthorities.push(u.pathname);
        const body = new URLSearchParams(raw), c = codes.get(body.get('code') ?? '');
        if (body.get('grant_type') === 'refresh_token') {
          const old = body.get('refresh_token') ?? '', tenant = refreshGrants.get(old);
          if (renewalRefused || !tenant || u.pathname !== `/${tenant}/oauth2/v2.0/token` || body.get('client_secret') !== 'interactive-test-secret' || body.get('scope') !== 'https://management.azure.com/user_impersonation') return reply({ error: 'invalid_grant' }, 400);
          refreshExchanges++; refreshGrants.delete(old);
          const replacement = `local-refresh-${++counter}`, bearer = `renewed-arm-${counter}`;
          refreshGrants.set(replacement, tenant); armBearers.add(bearer);
          return reply({ access_token: bearer, refresh_token: replacement, token_type: 'Bearer', expires_in: 5400 });
        }
        if (!c || body.get('client_secret') !== 'interactive-test-secret') return reply({ error: 'invalid_grant' }, 400);
        const verifier = body.get('code_verifier') ?? '';
        if (createHash('sha256').update(verifier).digest('base64url') !== c.challenge) return reply({ error: 'invalid_grant' }, 400);
        codes.delete(body.get('code')!); seenVerifier.push(verifier);
        const refresh = !c.identityOnly && c.oid.startsWith('renew-') ? `local-refresh-${++counter}` : undefined;
        if (refresh) refreshGrants.set(refresh, c.tenant);
        return reply({ id_token: entra.mintIdToken({ tid: c.tenant, oid: c.oid, nonce: c.nonce, amr: c.amr }), ...(c.identityOnly ? {} : { access_token: 'local-arm-bearer', token_type: 'Bearer', expires_in: 3600, ...(refresh ? { refresh_token: refresh } : {}) }) });
      }
      if (u.pathname.endsWith('/keys')) return reply(entra.jwks);
      if (!armBearers.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))) return reply({}, 401);
      if (u.pathname === '/subscriptions') return reply({ value: [{ subscriptionId: SUB, displayName: 'My Azure' }] });
      if (u.pathname === '/tenants') return reply({ value: [{ tenantId: TENANT, displayName: 'My directory' }] });
      if (u.pathname.endsWith('/resourcegroups')) return reply({ value: [{ name: 'my-rg' }, { name: 'other-rg' }] });
      const vm = { id: VM, name: 'my-spot', location: 'westeurope', properties: { priority: 'Spot' }, tags: {} };
      if (u.pathname.endsWith('/virtualMachines')) return reply({ value: [vm], ...(nextLink ? { nextLink } : {}) });
      if (u.pathname === VM) return reply(vm);
      if (u.pathname === VM + '/start' || u.pathname === VM + '/deallocate') {
        if (denied) return reply({ error: { message: 'secret diagnostic' } }, 403);
        powers++; return reply({}, 202);
      }
      return reply({}, 404);
    });
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    // Only the transport destination is redirected. Nest DI uses the real Entra provider and real ARM methods.
    global.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      if (!['login.microsoftonline.com', 'management.azure.com'].includes(u.hostname)) throw new Error('Unexpected external network request');
      return fetchOriginal(origin + u.pathname + u.search, init);
    }) as typeof fetch;
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    // Keep one real listener alive: concurrent Supertest agents must not close each other's implicit listener.
    await app.listen(0, '127.0.0.1');
    const mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw new Error('This test requires local Mongo');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
  });
  afterAll(async () => { global.fetch = fetchOriginal; if (app?.get(MongoService).isConnected()) await app.get(MongoService).tenantDbForOrgStore().dropDatabase(); await app?.close(); await new Promise<void>(resolve => provider?.close(() => resolve())); });
  function prime(authorizeUrl: string, oid = 'person-a', amr?: string[], tenant = TENANT) {
    const u = new URL(authorizeUrl), code = `local-code-${++counter}`;
    codes.set(code, { nonce: u.searchParams.get('nonce')!, challenge: u.searchParams.get('code_challenge')!, oid, amr, tenant, identityOnly: u.searchParams.get('scope') === 'openid profile' });
    return { code, state: u.searchParams.get('state')! };
  }
  async function signIn(username: string) {
    const password = 'Correct-Horse-Battery-1';
    const userId = await seedUser(app, username, await AuthService.hash(password), 'operator');
    const agent = browser();
    const csrf0 = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf0).send({ username, password }).expect(200);
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    if (!(await app.get(MongoService).registryCollection('memberships').findOne({ userId }))) {
      await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: `${username} workspace` }).expect(201);
    }
    return { agent, csrf };
  }
  async function connect(user: Awaited<ReturnType<typeof signIn>>, oid = 'person-a') {
    const before = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections;
    const start = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({}).expect(201);
    expect(new URL(start.body.authorizeUrl).searchParams.get('scope')).toBe('openid profile');
    const first = await user.agent.get('/api/mt/azure-interactive/callback').query(prime(start.body.authorizeUrl, oid)).expect(302);
    expect(new URL(first.headers.location).pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual(before);
    const q = prime(first.headers.location, oid);
    const ret = await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302);
    expect(ret.headers.location).toContain('azure_connection=connected');
    const status = await user.agent.get('/api/mt/azure-interactive/status').expect(200);
    expect(JSON.stringify(status.body)).not.toContain('local-arm-bearer');
    expect(new URL(ret.headers.location, 'https://app.test').searchParams.get('azure_connection_id')).toBe(status.body.connections[0].id);
    return { id: status.body.connections[0].id as string, q };
  }
  it('persists private verified routing metadata across application sessions, then forgets it without keeping credentials', async () => {
    const user = await signIn('history-session');
    await connect(user);
    const status = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body;
    expect(status.directoryHistory).toEqual({ available: true, directories: [{ id: TENANT, name: 'My directory' }] });
    const orgId = (await user.agent.get('/api/orgs/context').expect(200)).body.orgId;
    const rows = await app.get(OrgStore).for(orgId).collection('azure_directory_history').find({}).toArray();
    expect(Object.keys(rows[0]).sort()).toEqual(['_id', 'orgId', 'userId', 'directories', 'expiresAt'].sort());
    expect(rows[0].directories[0].expiresAt.getTime() - rows[0].directories[0].verifiedAt.getTime()).toBe(90 * 86_400_000);
    const again = await signIn('history-session');
    const againStatus = (await again.agent.get('/api/mt/azure-interactive/status').expect(200)).body;
    expect(againStatus.connections).toEqual([]); expect(againStatus.directoryHistory).toEqual(status.directoryHistory);
    const stranger = await signIn('history-stranger');
    expect((await stranger.agent.get('/api/mt/azure-interactive/status').expect(200)).body.directoryHistory.directories).toEqual([]);
    const start = await again.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', again.csrf).send({}).expect(201);
    await again.agent.get('/api/mt/azure-interactive/callback').query(prime(start.body.authorizeUrl, 'consumer-person', undefined, CONSUMER)).expect(302).expect('Location', new RegExp(TENANT));
    await again.agent.post('/api/mt/azure-interactive/forget-directory').send({ tenantId: TENANT }).expect(403);
    await again.agent.post('/api/mt/azure-interactive/forget-directory').set('x-csrf-token', again.csrf).send({ tenantId: CONSUMER }).expect(400);
    await again.agent.post('/api/mt/azure-interactive/forget-directory').set('x-csrf-token', again.csrf).send({ tenantId: TENANT }).expect(201);
    expect((await again.agent.get('/api/mt/azure-interactive/status').expect(200)).body.directoryHistory.directories).toEqual([]);
    const repeated = await again.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', again.csrf).send({}).expect(201);
    await again.agent.get('/api/mt/azure-interactive/callback').query(prime(repeated.body.authorizeUrl, 'consumer-person', undefined, CONSUMER)).expect(302).expect('Location', /directory-required/);
  });
  it('isolates history by both application user and org, honors expiry, and fences an older remember after forget', async () => {
    const user = await signIn('history-repository');
    const orgId = (await user.agent.get('/api/orgs/context').expect(200)).body.orgId;
    const repo = app.get(AzureDirectoryHistoryRepo), actor = { orgId, userId: 'history-owner' };
    const old = new Date(Date.now() - 60_000);
    await repo.forget(actor, TENANT);
    expect(await repo.remember(actor, TENANT, 'Older callback', old)).toBe(false);
    expect((await repo.list(actor)).directories).toEqual([]);
    expect(await repo.remember(actor, TENANT, 'New authorization', new Date(Date.now() + 1))).toBe(true);
    expect((await repo.list({ ...actor, userId: 'other-person' })).directories).toEqual([]);
    expect((await repo.list({ ...actor, orgId: 'anotherorg' })).directories).toEqual([]);
    const rows = app.get(OrgStore).for(orgId).collection('azure_directory_history');
    await rows.updateMany({ userId: actor.userId }, { $set: { 'directories.0.expiresAt': new Date(0) } });
    expect((await repo.list(actor)).directories).toEqual([]);
    await repo.remember(actor, TENANT, 'Refreshed', new Date());
    await rows.updateMany({ userId: actor.userId }, { $set: { orgId: 'wrong-stamp' } });
    expect(await repo.list(actor)).toEqual({ available: false, directories: [] });
  });
  it('bounds history storage under arbitrary forgets and concurrent directory additions', async () => {
    const user = await signIn('history-bounds');
    const orgId = (await user.agent.get('/api/orgs/context').expect(200)).body.orgId;
    const repo = app.get(AzureDirectoryHistoryRepo), actor = { orgId, userId: 'bounded-owner' };
    const id = (i: number) => `${i.toString(16).padStart(8, '0')}-2222-3333-4444-555555555555`;
    await Promise.all(Array.from({ length: 110 }, (_, i) => repo.forget(actor, id(i))));
    const rows = app.get(OrgStore).for(orgId).collection('azure_directory_history');
    expect(await rows.countDocuments({ userId: actor.userId })).toBe(1);
    const results = await Promise.all(Array.from({ length: 110 }, (_, i) => repo.remember(actor, id(i), `$Directory ${i}`, new Date(Date.now() + 1000))));
    expect(results.filter(Boolean)).toHaveLength(100);
    expect((await repo.list(actor)).directories).toHaveLength(100);
    expect((await rows.findOne({ userId: actor.userId }))!.directories).toHaveLength(100);
    expect(await repo.remember(actor, 'ffffffff-2222-3333-4444-555555555555', 'Overflow', new Date(Date.now() + 1000))).toBe(false);
  });
  it('reports ended authorization when a user disconnects while callback metadata storage is pending', async () => {
    const user = await signIn('history-callback-cancel');
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const storing = new Promise<void>(resolve => { entered = resolve; });
    const spy = jest.spyOn(app.get(AzureDirectoryHistoryRepo), 'remember').mockImplementationOnce(async () => { entered(); await gate; return false; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const start = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ tenantId: TENANT }).expect(201);
      const callback = user.agent.get('/api/mt/azure-interactive/callback').query(prime(start.body.authorizeUrl)).then(response => response);
      await Promise.race([storing, new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error('History write was not reached')), 5000); })]);
      const connection = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections[0].id;
      await user.agent.post('/api/mt/azure-interactive/disconnect').set('x-csrf-token', user.csrf).send({ connection }).expect(201);
      release();
      const returned = await callback;
      expect(returned.status).toBe(302); expect(returned.headers.location).toContain('azure_connection=expired');
      expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    } finally { release(); clearTimeout(timer); spy.mockRestore(); }
  });
  it('keeps two same-directory identities with independent names/scopes, restores metadata and disconnects only the selected one', async () => {
    const user = await signIn('multi-named'), foreign = await signIn('multi-foreign');
    const first = await connect(user, 'work-person');
    const save = (input: Record<string, unknown>) => user.agent.post('/api/mt/azure-interactive/configure').set('x-csrf-token', user.csrf).send(input);
    await user.agent.post('/api/mt/azure-interactive/configure').send({ connection: first.id, name: 'Dev', subscriptionId: SUB }).expect(403);
    await save({ connection: first.id, name: '   ', subscriptionId: SUB }).expect(400);
    await save({ connection: first.id, name: 'Dev', subscriptionId: OTHER }).expect(403);
    await save({ connection: first.id, name: 'Dev', subscriptionId: SUB, resourceGroup: 'invisible' }).expect(403);
    await save({ connection: first.id, name: '  Development  ', subscriptionId: SUB, resourceGroup: 'my-rg' }).expect(201);
    const second = await connect(user, 'personal-guest');
    expect(second.id).not.toBe(first.id);
    await save({ connection: second.id, name: 'Production', subscriptionId: SUB, resourceGroup: 'other-rg' }).expect(201);
    const status = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body;
    expect(status.connections).toHaveLength(2);
    expect(status.connections.find((c: { id: string }) => c.id === first.id)).toMatchObject({ name: 'Development', scope: { subscriptionId: SUB, resourceGroup: 'my-rg' } });
    expect(status.connections.find((c: { id: string }) => c.id === second.id)).toMatchObject({ name: 'Production', scope: { subscriptionId: SUB, resourceGroup: 'other-rg' } });
    expect(JSON.stringify(status)).not.toMatch(/local-arm-bearer|work-person|personal-guest|verifier/);
    await foreign.agent.post('/api/mt/azure-interactive/configure').set('x-csrf-token', foreign.csrf).send({ connection: first.id, name: 'Stolen', subscriptionId: SUB }).expect(403);
    await foreign.agent.post('/api/mt/azure-interactive/disconnect').set('x-csrf-token', foreign.csrf).send({ connection: first.id }).expect(403);
    await user.agent.get('/api/mt/azure-interactive/vms').query({ connection: first.id, subscription: SUB, resourceGroup: 'my-rg' }).expect(200);
    await user.agent.get('/api/mt/azure-interactive/vms').query({ connection: first.id, subscription: SUB, resourceGroup: 'other-rg' }).expect(403);
    await user.agent.get('/api/mt/azure-interactive/vm').query({ connection: second.id, resourceId: VM }).expect(403);
    await user.agent.post('/api/mt/azure-interactive/enroll').set('x-csrf-token', user.csrf).send({ connection: second.id, resourceId: VM }).expect(403);
    await user.agent.post('/api/mt/azure-interactive/power').set('x-csrf-token', user.csrf).send({ connection: second.id, resourceId: VM, action: 'start' }).expect(403);
    // Removing an existing connection must not cancel a different account's in-progress authorization.
    const pending = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ tenantId: TENANT }).expect(201);
    await user.agent.post('/api/mt/azure-interactive/disconnect').set('x-csrf-token', user.csrf).send({ connection: second.id }).expect(201);
    let remaining = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections;
    expect(remaining).toHaveLength(1); expect(remaining[0].id).toBe(first.id); expect(remaining[0].name).toBe('Development');
    await user.agent.get('/api/mt/azure-interactive/callback').query(prime(pending.body.authorizeUrl, 'third-account')).expect(302);
    remaining = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections;
    expect(remaining).toHaveLength(2);
    await user.agent.post('/api/mt/azure-interactive/disconnect-session').set('x-csrf-token', user.csrf).send({}).expect(201);
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
  });
  it('renews the ARM grant through the real token transport while preserving the connection row and scope', async () => {
    const user = await signIn('renew-http'), other = await signIn('renew-foreign');
    const { id } = await connect(user, 'renew-person');
    await user.agent.post('/api/mt/azure-interactive/configure').set('x-csrf-token', user.csrf).send({ connection: id, name: 'Renewable dev', subscriptionId: SUB, resourceGroup: 'my-rg' }).expect(201);
    const before = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections[0];
    expect(before.canRenew).toBe(true);
    await user.agent.post('/api/mt/azure-interactive/renew').send({ connection: id }).expect(403);
    await other.agent.post('/api/mt/azure-interactive/renew').set('x-csrf-token', other.csrf).send({ connection: id }).expect(403);
    const count = refreshExchanges;
    for (let i = 0; i < 2; i++) {
      const renewed = (await user.agent.post('/api/mt/azure-interactive/renew').set('x-csrf-token', user.csrf).send({ connection: id }).expect(201)).body;
      expect(renewed).toMatchObject({ id, name: 'Renewable dev', scope: before.scope, canRenew: true, authorizationStatus: 'active' });
      expect(renewed.credentialVersion).toBeGreaterThan(before.credentialVersion);
      expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(before.expiresAt));
      expect(JSON.stringify(renewed)).not.toMatch(/local-refresh|renewed-arm|refresh_token/);
    }
    expect(refreshExchanges - count).toBe(2);
    await user.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB, resourceGroup: 'my-rg' }).expect(200);
    const q = (await user.agent.post('/api/mt/azure-interactive/reauthorize').set('x-csrf-token', user.csrf).send({ connection: id }).expect(201)).body;
    await user.agent.get('/api/mt/azure-interactive/callback').query(prime(q.authorizeUrl, 'different-person')).expect(302).expect('Location', /azure_connection=refused/);
    const same = (await user.agent.post('/api/mt/azure-interactive/reauthorize').set('x-csrf-token', user.csrf).send({ connection: id }).expect(201)).body;
    const returned = await user.agent.get('/api/mt/azure-interactive/callback').query(prime(same.authorizeUrl, 'renew-person')).expect(302);
    expect(new URL(returned.headers.location, 'https://app.test').searchParams.get('azure_connection_id')).toBe(id);
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toMatchObject([{ id, name: 'Renewable dev', scope: before.scope }]);
    renewalRefused = true;
    try {
      await user.agent.post('/api/mt/azure-interactive/renew').set('x-csrf-token', user.csrf).send({ connection: id }).expect(403);
      expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections[0]).toMatchObject({ id, name: 'Renewable dev', canRenew: false, authorizationStatus: 'reauth-required' });
    } finally { renewalRefused = false; }
  });
  it('first connection resolves a personal account resource directory before authorization and preserves application identity', async () => {
    const user = await signIn('personal-directory-entry');
    const me = (await user.agent.get('/api/auth/me').expect(200)).body;
    const count = await app.get(MongoService).registryCollection('users').countDocuments();
    const started = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf)
      .send({ tenantId: '  PERSONAL-AZURE.onmicrosoft.com  ' }).expect(201);
    const url = new URL(started.body.authorizeUrl);
    expect(url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('scope')).toContain('https://management.azure.com/user_impersonation');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const returned = await user.agent.get('/api/mt/azure-interactive/callback').query(prime(url.toString(), 'personal-account-guest')).expect(302);
    expect(returned.headers.location).toContain('azure_connection=connected');
    expect(tokenAuthorities.at(-1)).toBe(`/${TENANT}/oauth2/v2.0/token`);
    expect((await user.agent.get('/api/auth/me').expect(200)).body).toEqual(me);
    expect(await app.get(MongoService).registryCollection('users').countDocuments()).toBe(count);
    const status = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body;
    expect(status.connections[0].tenantId).toBe(TENANT);
    await user.agent.get('/api/mt/azure-interactive/vms').query({ connection: status.connections[0].id, subscription: SUB }).expect(200);
    expect(JSON.stringify(status)).not.toMatch(/local-arm-bearer|fixture-secret|verifier/);
    await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf)
      .send({ connection: status.connections[0].id, tenantId: OTHER }).expect(403);
  });
  it('personal discovery returns directory help, then a resource-directory retry connects without changing the app identity', async () => {
    const user = await signIn('personal-automatic-entry');
    const me = (await user.agent.get('/api/auth/me').expect(200)).body;
    const metricAttemptId = 'a'.repeat(48);
    const started = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ metricAttemptId }).expect(201);
    const url = new URL(started.body.authorizeUrl);
    expect(url.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('scope')).toBe('openid profile');
    const q = prime(url.toString(), 'consumer-person', undefined, CONSUMER);
    const returned = await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302);
    expect(returned.headers.location).toContain('azure_connection=directory-required');
    expect(tokenAuthorities.at(-1)).toBe('/common/oauth2/v2.0/token');
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    expect((await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302)).headers.location).toContain('azure_connection=expired');
    const retry = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf)
      .send({ metricAttemptId, tenantId: 'personal-azure.onmicrosoft.com' }).expect(201);
    // Guest oid is different in the resource directory; email/oid are not used to correlate across tenants.
    const connected = await user.agent.get('/api/mt/azure-interactive/callback').query(prime(retry.body.authorizeUrl, 'resource-guest-person')).expect(302);
    expect(connected.headers.location).toContain('azure_connection=connected');
    const status = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body;
    expect(status.connections[0].metricAttemptId).toBe(metricAttemptId);
    expect((await user.agent.get('/api/auth/me').expect(200)).body).toEqual(me);
  });
  it('personal sign-in automatically continues to one deduplicated workspace directory with no second start POST', async () => {
    const user = await signIn('personal-single-workspace'), stranger = await signIn('personal-other-workspace');
    const orgId = (await user.agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    const strangerOrg = (await stranger.agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    const accounts = app.get(OrgStore).for(orgId).collection('accounts');
    const foreign = app.get(OrgStore).for(strangerOrg).collection('accounts');
    // Metadata-only test fixtures: no service-principal credential, role grant or Azure operation.
    await accounts.insertMany([
      { _id: 'hint-legacy', name: 'Legacy directory', orgId, azureTenantId: TENANT.toUpperCase() },
      { _id: 'hint-azure', name: 'Same Azure directory', orgId, azureTenantId: TENANT, provider: 'azure' },
      { _id: 'hint-aws', name: 'Non-Azure hint', orgId, azureTenantId: OTHER, provider: 'aws' },
    ] as never[]);
    await foreign.insertOne({ _id: 'foreign', orgId: strangerOrg, azureTenantId: OTHER } as never);
    const before = (await user.agent.get('/api/auth/me').expect(200)).body;
    const metricAttemptId = 'f'.repeat(48);
    const start = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ metricAttemptId }).expect(201);
    const initial = new URL(start.body.authorizeUrl), q = prime(initial.toString(), 'consumer-object', undefined, CONSUMER);
    const next = await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302);
    const azure = new URL(next.headers.location);
    expect(azure.origin).toBe('https://login.microsoftonline.com');
    expect(azure.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(azure.searchParams.has('prompt')).toBe(false);
    for (const field of ['state', 'nonce', 'code_challenge']) expect(azure.searchParams.get(field)).not.toBe(initial.searchParams.get(field));
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    const proof = prime(azure.toString(), 'different-resource-guest');
    expect((await stranger.agent.get('/api/mt/azure-interactive/callback').query(proof).expect(302)).headers.location).toContain('azure_connection=browser');
    const connected = await user.agent.get('/api/mt/azure-interactive/callback').query(proof).expect(302);
    expect(connected.headers.location).toContain('azure_connection=connected');
    const status = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body;
    expect(status.connections).toHaveLength(1);
    expect(status.connections[0]).toMatchObject({ tenantId: TENANT, metricAttemptId });
    expect((await user.agent.get('/api/auth/me').expect(200)).body).toEqual(before);
    expect(await app.get(OrgStore).for(orgId).collection('azure_interactive_attempts').countDocuments()).toBe(1);
    expect(await accounts.countDocuments()).toBe(3);
    expect(JSON.stringify(status)).not.toMatch(/local-arm-bearer|verifier|nonce/);
    expect((await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302)).headers.location).toContain('azure_connection=expired');
  });
  it.each(['multiple', 'foreign-only', 'misfiled', 'overflow'])('keeps personal directory choice for %s workspace metadata', async scenario => {
    const user = await signIn(`personal-hint-${scenario}`), other = await signIn(`personal-hint-other-${scenario}`);
    const orgId = (await user.agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    const otherId = (await other.agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    const accounts = app.get(OrgStore).for(orgId).collection('accounts');
    if (scenario === 'foreign-only') await app.get(OrgStore).for(otherId).collection('accounts').insertOne({ _id: 'hint', orgId: otherId, azureTenantId: TENANT } as never);
    else if (scenario === 'misfiled') await accounts.insertOne({ _id: 'hint', orgId: otherId, azureTenantId: TENANT } as never);
    else if (scenario === 'multiple') await accounts.insertMany([TENANT, OTHER].map((azureTenantId, i) => ({ _id: `hint-${i}`, name: `Hint ${i}`, orgId, azureTenantId })) as never[]);
    else await accounts.insertMany(Array.from({ length: 1001 }, (_, i) => ({ _id: `hint-${i}`, name: `Hint ${i}`, orgId, azureTenantId: TENANT })) as never[]);
    const start = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({}).expect(201);
    const result = await user.agent.get('/api/mt/azure-interactive/callback').query(prime(start.body.authorizeUrl, 'consumer', undefined, CONSUMER)).expect(302);
    expect(result.headers.location).toContain('azure_connection=directory-required');
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    // Keep intentionally malformed test metadata out of unrelated worker/collection assertions.
    await accounts.deleteMany({}); await app.get(OrgStore).for(otherId).collection('accounts').deleteMany({});
  });
  it('automatic second authorization is still one-use and bound to the original browser, tenant and Microsoft account', async () => {
    const user = await signIn('auto-second-phase'), other = await signIn('auto-second-other');
    for (const returned of [{ tenant: OTHER, oid: 'person-a' }, { tenant: TENANT, oid: 'other-account' }, { tenant: TENANT, oid: 'person-a' }]) {
      const started = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({}).expect(201);
      const q = prime(started.body.authorizeUrl);
      const next = await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302);
      const nextUrl = new URL(next.headers.location);
      expect(nextUrl.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
      expect(nextUrl.searchParams.get('state')).not.toBe(q.state);
      expect((await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302)).headers.location).toContain('azure_connection=expired');
      const second = prime(nextUrl.toString(), returned.oid, undefined, returned.tenant);
      expect((await other.agent.get('/api/mt/azure-interactive/callback').query(second).expect(302)).headers.location).toContain('azure_connection=browser');
      const done = await user.agent.get('/api/mt/azure-interactive/callback').query(second).expect(302);
      expect(done.headers.location).toContain(returned.tenant === TENANT && returned.oid === 'person-a' ? 'azure_connection=connected' : 'azure_connection=refused');
      expect((await user.agent.get('/api/mt/azure-interactive/callback').query(second).expect(302)).headers.location).toContain('azure_connection=expired');
    }
  });
  it('initial directory selection requires application session and CSRF, and rejects invalid or consumer directories', async () => {
    const user = await signIn('invalid-directory-entry');
    await user.agent.post('/api/mt/azure-interactive/start').send({ tenantId: TENANT }).expect(403);
    const anonymous = browser(), csrf = (await anonymous.get('/api/auth/csrf').expect(200)).body.csrfToken;
    await anonymous.post('/api/mt/azure-interactive/start').set('x-csrf-token', csrf).send({ tenantId: TENANT }).expect(401);
    for (const tenantId of [CONSUMER, 'consumers', 'common', 'organizations', '', null, 'person@example.com', 'https://evil.test', '../other', 'unresolved.example']) {
      await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ tenantId }).expect(400);
    }
    expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
  });
  it('valid signatures from the wrong or consumer tenant do not satisfy a pinned initial directory', async () => {
    const user = await signIn('wrong-directory-return');
    for (const returnedTenant of [OTHER, CONSUMER]) {
      const started = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ tenantId: TENANT }).expect(201);
      const q = prime(started.body.authorizeUrl, 'personal-account-guest', undefined, returnedTenant);
      expect((await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302)).headers.location).toContain('azure_connection=refused');
      expect((await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
      expect((await user.agent.get('/api/mt/azure-interactive/callback').query(q).expect(302)).headers.location).toContain('azure_connection=expired');
    }
  });
  it('persists one interactive denominator across retries/directory selection and preserves first inventory after disconnect', async () => {
    const user = await signIn('metric-cohort');
    const orgId = (await user.agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    const rows = app.get(OrgStore).for(orgId).collection('azure_interactive_attempts');
    const metricAttemptId = 'd'.repeat(48);
    const started = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ metricAttemptId, tenantId: TENANT }).expect(201);
    const retry = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ metricAttemptId, tenantId: TENANT }).expect(201);
    expect(await rows.countDocuments()).toBe(1);
    const initial = await rows.findOne({ _id: metricAttemptId } as never);
    expect(initial?.firstVmInventoryAt).toBeUndefined();
    expect(JSON.stringify(initial)).not.toMatch(/local-arm-bearer|verifier|nonce|metric-cohort/);
    await user.agent.get('/api/mt/azure-interactive/callback').query(prime(retry.body.authorizeUrl)).expect(302);
    const connection = (await user.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections[0];
    expect(connection.metricAttemptId).toBe(started.body.metricAttemptId);
    const switchDirectory = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf)
      .send({ connection: connection.id, tenantId: TENANT, metricAttemptId: 'e'.repeat(48) }).expect(201);
    expect(switchDirectory.body.metricAttemptId).toBe(metricAttemptId);
    expect(new URL(started.body.authorizeUrl).searchParams.get('prompt')).toBe('select_account');
    expect(new URL(switchDirectory.body.authorizeUrl).searchParams.has('prompt')).toBe(false);
    expect(await rows.countDocuments()).toBe(1);
    await user.agent.get('/api/mt/azure-interactive/resource-groups').query({ connection: connection.id, subscription: SUB }).expect(200);
    expect((await rows.findOne({ _id: metricAttemptId } as never))?.firstVmInventoryAt).toBeUndefined();
    await user.agent.get('/api/mt/azure-interactive/vms').query({ connection: connection.id, subscription: SUB }).expect(200);
    const first = (await rows.findOne({ _id: metricAttemptId } as never))?.firstVmInventoryAt;
    expect(first).toBeInstanceOf(Date);
    await user.agent.get('/api/mt/azure-interactive/vms').query({ connection: connection.id, subscription: SUB }).expect(200);
    await user.agent.post('/api/mt/azure-interactive/disconnect').set('x-csrf-token', user.csrf).send({}).expect(201);
    const retained = await rows.findOne({ _id: metricAttemptId } as never);
    expect(retained?.firstVmInventoryAt).toEqual(first); expect(retained?.startedAt).toEqual(initial?.startedAt);
    expect(retained!.expiresAt.getTime() - retained!.startedAt.getTime()).toBe(90 * 86400_000);
  });
  it('binds runtime metrics transactionally and rejects old generation, scope and deleted-account completions', async () => {
    const user = await signIn('metric-runtime');
    const orgId = (await user.agent.get('/api/orgs/context').expect(200)).body.orgId as string;
    const ctx = { orgId, userId: 'metric-test', role: 'org-admin' as const, subtreeIds: [orgId] };
    const store = app.get(OrgStore).for(orgId);
    const attempts = store.collection<ExpressAttemptDoc>('express_attempts');
    const accounts = store.collection<AccountDoc>('accounts');
    const doc = { _id: 'metric-express', orgId, metricVersion: 1, state: 'granting', accountId: null,
      pendingAccount: { name: 'runtime' }, consentedTenantId: TENANT, scope: `/subscriptions/${SUB}/resourceGroups/my-rg`,
      startedAt: new Date(), operation: { owner: 'owner', cancellationRequested: false } } as ExpressAttemptDoc;
    await attempts.insertOne(doc);
    const saved = await app.get(ExpressGrantOperationRepo).complete(ctx, doc, 'owner', {} as never,
      { v: 1, clientId: 'app', principalId: 'principal', credentialRef: 'ref' });
    const account = (await accounts.findOne({ _id: saved!.accountId! }))!;
    expect(account.expressMetricBinding).toEqual({ metricVersion: 1, attemptId: doc._id, credentialGeneration: 1, scope: doc.scope!.toLowerCase() });
    expect((await attempts.findOne({ _id: doc._id }))?.firstRuntimeVmInventoryAt).toBeUndefined();
    const metrics = app.get(AzureConnectionMetricsRepo);
    await accounts.updateOne({ _id: account._id }, { $set: { scopeRg: 'other' } });
    expect(await metrics.recordExpressInventory(ctx, account)).toBe(false);
    await accounts.updateOne({ _id: account._id }, { $set: { scopeRg: 'my-rg', credentialGeneration: 2 } });
    expect(await metrics.recordExpressInventory(ctx, account)).toBe(false);
    await accounts.updateOne({ _id: account._id }, { $set: { credentialGeneration: 1 } });
    await attempts.updateOne({ _id: doc._id }, { $set: { 'runtimeMetricBinding.scope': 'changed' } });
    expect(await metrics.recordExpressInventory(ctx, account)).toBe(false);
    expect((await accounts.findOne({ _id: account._id }))?.expressMetricBinding?.firstInventoryAt).toBeUndefined();
    await attempts.updateOne({ _id: doc._id }, { $set: { 'runtimeMetricBinding.scope': doc.scope!.toLowerCase() } });
    const at = new Date(); expect(await metrics.recordExpressInventory(ctx, account, at)).toBe(true);
    expect(await metrics.recordExpressInventory(ctx, account, new Date(at.getTime() + 1))).toBe(true);
    expect((await attempts.findOne({ _id: doc._id }))?.firstRuntimeVmInventoryAt).toEqual(at);
    await accounts.deleteOne({ _id: account._id });
    expect(await metrics.recordExpressInventory(ctx, account)).toBe(false);
  });
  it('uses the configured web origin only for the post-login Azure return', async () => {
    const old = process.env.AZURE_INTERACTIVE_WEB_ORIGIN;
    process.env.AZURE_INTERACTIVE_WEB_ORIGIN = 'https://web.test';
    try {
      const user = await signIn('split-domain');
      const before = await app.get(MongoService).registryCollection('users').countDocuments();
      const start = await user.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', user.csrf).send({ tenantId: TENANT }).expect(201);
      const result = await user.agent.get('/api/mt/azure-interactive/callback').query(prime(start.body.authorizeUrl)).expect(302);
      expect(result.headers.location).toMatch(/^https:\/\/web\.test\/accounts\?azure_connection=connected&azure_connection_id=[0-9a-f]{48}$/);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.headers['referrer-policy']).toBe('no-referrer');
      expect(await app.get(MongoService).registryCollection('users').countDocuments()).toBe(before);
    } finally { if (old === undefined) delete process.env.AZURE_INTERACTIVE_WEB_ORIGIN; else process.env.AZURE_INTERACTIVE_WEB_ORIGIN = old; }
  });
  it('no app login means no cloud start or callback exchange', async () => {
    const agent = browser();
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    const before = seenVerifier.length;
    await agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', csrf).send({}).expect(401);
    await agent.get('/api/mt/azure-interactive/callback?state=invalid&code=invalid').expect(401);
    expect(seenVerifier).toHaveLength(before);
  });
  it('D14: a PASSWORD-signed-in user can Connect Microsoft and list VMs — with the personal sign-in OFF', async () => {
    // The owner removed the personal Microsoft SIGN-IN and kept Connect Microsoft (decision D14). Until this test,
    // every Connect Microsoft test here signed in WITH the personal sign-in, so nothing proved the connection
    // works for anyone else — which, after D14, is everyone. This one never touches the personal flow.
    const saved = process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    try {
      const username = `pw-connect-${Date.now()}`, password = 'Correct-Horse-Battery-1';
      await seedUser(app, username, await AuthService.hash(password), 'operator');
      const agent = browser();
      const csrf0 = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
      await agent.post('/api/auth/login').set('x-csrf-token', csrf0).send({ username, password }).expect(200);
      const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
      await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Password Org' }).expect(201);
      // The personal sign-in really is off for this test — its start route refuses.
      await agent.get('/api/auth/oidc/start?profile=personal').expect(404);

      const { id } = await connect({ agent, csrf });
      const vms = await agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(200);
      expect(vms.body[0]).toMatchObject({ id: VM });
      // The password session survived the whole round trip — the D14 guard refuses only personal-Microsoft ones.
      await agent.get('/api/auth/me').expect(200);
    } finally {
      if (saved === undefined) delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED; else process.env.AUTH_PERSONAL_SIGNIN_ENABLED = saved;
    }
  });

  it('application account has a private workspace and can discover, enroll and submit power without an SP account', async () => {
    const a = await signIn('person-a'), b = await signIn('person-b');
    const { id } = await connect(a);
    const vms = await a.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(200);
    expect(vms.body[0]).toMatchObject({ id: VM, priority: 'spot', enrolled: false });
    await a.agent.post('/api/mt/azure-interactive/power').set('x-csrf-token', a.csrf).send({ connection: id, resourceId: VM, action: 'start' }).expect(403);
    expect(powers).toBe(0);
    await a.agent.post('/api/mt/azure-interactive/enroll').set('x-csrf-token', a.csrf).send({ connection: id, resourceId: VM }).expect(201);
    const result = await a.agent.post('/api/mt/azure-interactive/power').set('x-csrf-token', a.csrf).send({ connection: id, resourceId: VM, action: 'start' }).expect(201);
    expect(result.body).toEqual({ action: 'start', status: 'submitted', auditRecorded: true }); expect(powers).toBe(1);
    expect((await b.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    await b.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(403);
    expect(seenVerifier.length).toBeGreaterThanOrEqual(1);
  });
  it('refuses subscription substitution and a second browser using the same Microsoft identity', async () => {
    const a = await signIn('person-a'), otherSession = await signIn('person-a'); const { id } = await connect(a);
    await a.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: OTHER }).expect(403);
    await otherSession.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(403);
  });
  it('consumes callback state and refuses a callback from another browser', async () => {
    const a = await signIn('callback-user'), b = await signIn('callback-other');
    const start = await a.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', a.csrf).send({ tenantId: TENANT }).expect(201);
    const q = prime(start.body.authorizeUrl);
    // The refusal is UNCHANGED; only its report got more specific (2026-09-25, finding
    // `interactive-first-discovery-failure-strands-the-customer`). It used to be `failed` for every cause, so this
    // assertion could not tell "another browser" from a dropped network — and neither could the customer.
    expect((await b.agent.get('/api/mt/azure-interactive/callback').query(q)).headers.location).toContain('azure_connection=browser');
    expect((await a.agent.get('/api/mt/azure-interactive/callback').query(q)).headers.location).toContain('connected');
    // A REPLAY of a consumed state: the entry is gone, which is the expiry answer, not a browser mismatch.
    expect((await a.agent.get('/api/mt/azure-interactive/callback').query(q)).headers.location).toContain('azure_connection=expired');
  });
  it('refuses unsafe pagination and Azure 403, and disconnect removes access', async () => {
    const a = await signIn('denied-user'); const { id } = await connect(a);
    nextLink = 'https://evil.test/steal';
    await a.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(503); nextLink = undefined;
    await a.agent.post('/api/mt/azure-interactive/enroll').set('x-csrf-token', a.csrf).send({ connection: id, resourceId: VM }).expect(201);
    const before = powers; denied = true;
    const r = await a.agent.post('/api/mt/azure-interactive/power').set('x-csrf-token', a.csrf).send({ connection: id, resourceId: VM, action: 'stop' }).expect(403);
    expect(r.body.code).toBe('azure-forbidden'); expect(powers).toBe(before); expect(JSON.stringify(r.body)).not.toContain('secret diagnostic'); denied = false;
    await a.agent.post('/api/mt/azure-interactive/disconnect').set('x-csrf-token', a.csrf).send({}).expect(201);
    await a.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(403);
  });
  it('logout removes the user token and a later login cannot revive the old connection', async () => {
    const a = await signIn('logout-user'); const { id } = await connect(a);
    await a.agent.post('/api/auth/logout').set('x-csrf-token', a.csrf).expect(204);
    await a.agent.get('/api/mt/azure-interactive/status').expect(401);
    const fresh = await signIn('logout-user');
    expect((await fresh.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual([]);
    await fresh.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(403);
  });
  it('expired tokens require reauthorization and perform no ARM operation', async () => {
    const a = await signIn('expiry-user'); const { id } = await connect(a);
    const now = Date.now(); const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 3_600_001);
    try { await a.agent.get('/api/mt/azure-interactive/vms').query({ connection: id, subscription: SUB }).expect(403); }
    finally { clock.mockRestore(); }
  });
  it.each(['personal', 'corporate'])('old %s login flags cannot create users or sessions', async profile => {
    process.env.AUTH_SSO_ENABLED = 'true'; process.env.AUTH_PERSONAL_SIGNIN_ENABLED = 'true';
    const db = app.get(MongoService), before = await db.registryCollection('users').countDocuments();
    const agent = browser();
    await agent.get(`/api/auth/oidc/start?profile=${profile}`).expect(404);
    await agent.get('/api/auth/oidc/callback?state=x&code=x').expect(404);
    await agent.get('/api/auth/me').expect(401);
    expect(await db.registryCollection('users').countDocuments()).toBe(before);
  });
  it('revoked membership prevents completing a pending connection', async () => {
    const a = await signIn('revoked-member');
    const start = await a.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token', a.csrf).send({ tenantId: TENANT }).expect(201);
    const db = app.get(MongoService), user = await db.registryCollection('users').findOne({ username: 'revoked-member' });
    await db.registryCollection('memberships').deleteMany({ userId: user!._id });
    const before = seenVerifier.length;
    await a.agent.get('/api/mt/azure-interactive/callback').query(prime(start.body.authorizeUrl)).expect(403);
    expect(seenVerifier).toHaveLength(before);
    expect(await db.registryCollection('memberships').countDocuments({ userId: user!._id })).toBe(0);
  });
});
