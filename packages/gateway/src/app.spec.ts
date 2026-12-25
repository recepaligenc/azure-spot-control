/**
 * Edge-to-upstream integration of the gateway app (supertest + a REAL local upstream http server): the BFF
 * login flow (mock IdP), the signed-context forward, machine-route pass-through, CSRF, and the §3.3/§3.4
 * security invariants (spoofed context stripped; machine routes never get a user context; /auth/admin blocked).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import { importSPKI, jwtVerify } from 'jose';
import { INTERNAL_CONTEXT_HEADER } from '@idlezero/contracts';
import { buildApp } from './app';
import type { GatewayConfig } from './config';
import { ContextSigner } from './context-signer';
import { makeCsrf } from './csrf';
import { GatewayError } from './errors';
import { MockOidc } from './oidc-mock';
import type { OrgDirectory, ResolvedOrgContext } from './org-directory';
import type { KcSessionDoc } from './routes/session';

// ── stubs ─────────────────────────────────────────────────────────────────────────────────────────────────
const LINKED = { iss: 'https://mock.idp/realms/idlezero', sub: 'mock-user-1' };

function stubDirectory(): OrgDirectory {
  const stub = {
    async identityFor(idp: { iss: string; sub: string }) {
      return idp.iss === LINKED.iss && idp.sub === LINKED.sub
        ? { _id: 'l1', ...LINKED, userId: 'u1', linkedAt: new Date() }
        : null;
    },
    async defaultOrgIdFor(userId: string) {
      return userId === 'u1' ? 'oaaa' : null;
    },
    async membershipFor(userId: string, orgId: string) {
      return userId === 'u1' && orgId === 'oaaa' ? { _id: 'm1', userId, orgId, role: 'org-admin' } : null;
    },
    async listOrgsFor() {
      return [{ orgId: 'oaaa', name: 'A', role: 'org-admin', suspended: false }];
    },
    async resolveContext(userId: string, orgId: string | null | undefined): Promise<ResolvedOrgContext> {
      if (userId !== 'u1' || orgId !== 'oaaa') throw new GatewayError('not_a_member', 'not a member of the active org');
      return { userId, orgId, role: 'org-admin', subtreeIds: ['oaaa'], ipAllowlist: [] };
    },
    async assertCanActivate(userId: string, orgId: string) {
      if (userId !== 'u1' || orgId !== 'oaaa') throw new GatewayError('not_a_member', 'not a member of that org');
    },
    provisionCalls: [] as Array<{ iss: string; sub: string }>,
    async provisionFirstLogin(idp: { iss: string; sub: string }) {
      this.provisionCalls.push(idp);
      return { _id: 'l2', iss: idp.iss, sub: idp.sub, userId: 'u1', linkedAt: new Date() };
    },
  };
  return stub as unknown as OrgDirectory;
}

function stubKcSessions() {
  const rows: KcSessionDoc[] = [];
  return {
    rows,
    async insertOne(doc: KcSessionDoc) {
      rows.push(doc);
    },
    find(q: Partial<KcSessionDoc>) {
      return { toArray: async () => rows.filter((r) => Object.entries(q).every(([k, v]) => r[k as keyof KcSessionDoc] === v)) };
    },
    async deleteMany(q: Partial<KcSessionDoc>) {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (Object.entries(q).every(([k, v]) => rows[i][k as keyof KcSessionDoc] === v)) rows.splice(i, 1);
      }
      return { deletedCount: 0 };
    },
  } as unknown as Parameters<typeof buildApp>[0]['kcSessions'] & { rows: KcSessionDoc[] };
}

interface Captured {
  url?: string;
  method?: string;
  headers?: http.IncomingHttpHeaders;
  body?: string;
}

function startUpstream(): Promise<{ server: http.Server; port: number; captured: Captured }> {
  const captured: Captured = {};
  const server = http.createServer((req, res) => {
    captured.url = req.url;
    captured.method = req.method;
    captured.headers = req.headers;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      captured.body = body;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ upstream: 'ok' }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port, captured })),
  );
}

// ── harness ───────────────────────────────────────────────────────────────────────────────────────────────
async function makeHarness(opts?: { require2fa?: boolean; identity?: ConstructorParameters<typeof MockOidc>[0]; webOrigin?: string; jitProvision?: boolean }) {
  const upstream = await startUpstream();
  const kc = await startUpstream();
  const cfg: GatewayConfig = {
    port: 0,
    apiTarget: `http://127.0.0.1:${upstream.port}`,
    keycloakTarget: `http://127.0.0.1:${kc.port}`,
    oidcIssuer: 'https://mock.idp/realms/idlezero',
    oidcClientId: 'idlezero-gateway',
    oidcClientSecret: 'x',
    publicOrigin: 'http://gw.test',
    sessionSecret: 'test-session-secret-0123456789-0123456789',
    sessionKeyring: { activeKid: 'test', keys: { test: Buffer.alloc(32, 1).toString('base64') } },
    csrfSecret: 'test-csrf-secret',
    mongoUri: 'unused',
    mongoDb: 'unused',
    webOrigin: opts?.webOrigin ?? 'http://gw.test',
    require2fa: opts?.require2fa ?? false,
    jitProvision: opts?.jitProvision ?? false, // default OFF in the harness — JIT paths are asserted explicitly
    mockIdp: true,
    isProd: false,
  };
  const signer = await ContextSigner.create();
  const store = new session.MemoryStore();
  const kcSessions = stubKcSessions();
  const oidc = new MockOidc(opts?.identity);
  const app = buildApp({
    cfg,
    oidc,
    dir: stubDirectory(),
    signer,
    csrf: makeCsrf(cfg.csrfSecret, false),
    sessionStore: store,
    kcSessions,
  });
  const close = () => {
    upstream.server.close();
    kc.server.close();
  };
  return { app, signer, oidc, upstream, kc, kcSessions, store, close };
}

/** Complete the mock login and return an authenticated agent. */
async function login(app: express.Express) {
  const agent = request.agent(app);
  const start = await agent.get('/session/login').expect(302);
  const callbackPath = new URL(start.headers.location, 'http://gw.test').pathname + new URL(start.headers.location, 'http://gw.test').search;
  await agent.get(callbackPath).expect(302);
  return agent;
}

describe('gateway app (edge integration)', () => {
  it.each([
    ['POST', '/api/mt/express/handoff/redeem'], ['GET', '/api/mt/express/handoff/session'],
    ['POST', '/api/mt/express/handoff/discover'], ['POST', '/api/mt/express/handoff/scope'],
    ['POST', '/api/mt/express/handoff/grant'], ['GET', '/api/mt/express/handoff/code-callback'],
    ['POST', '/api/mt/express/handoff/authorize'],
  ])('Express guest %s %s forwards without an application context or session', async (method, path) => {
    const h = await makeHarness();
    try {
      const call = method === 'POST' ? request(h.app).post(path).send({ guest: true }) : request(h.app).get(path);
      const res = await call.set('x-idlezero-internal-context', 'spoofed').set('x-express-handoff', 'guest-test-header').expect(200);
      expect(h.upstream.captured.url).toBe(path);
      expect(h.upstream.captured.headers!['x-idlezero-internal-context']).toBeUndefined();
      expect(h.upstream.captured.headers!['x-express-handoff']).toBe('guest-test-header');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(h.kcSessions.rows).toHaveLength(0);
    } finally { h.close(); }
  });
  it.each(['/session/me', '/session/orgs', '/session/org', '/api/mt/vms'])('%s rejects an expired absolute lifetime', async path => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      const csrf = (await agent.get('/session/csrf')).body.token as string;
      const sid = h.kcSessions.rows[0].sessionId;
      const data = await new Promise<session.SessionData>((resolve, reject) => h.store.get(sid, (err, data) => err ? reject(err) : resolve(data!)));
      data.createdAt = Date.now() - 8 * 86400_000;
      await new Promise<void>((resolve, reject) => h.store.set(sid, data, err => err ? reject(err) : resolve()));
      if (path === '/session/org') await agent.post(path).set('x-csrf-token', csrf).send({ orgId: 'oaaa' }).expect(401);
      else await agent.get(path).expect(401);
      expect(h.upstream.captured.url).toBeUndefined();
    } finally { h.close(); }
  });

  it.each(['/session/me', '/session/orgs', '/session/org'])('%s refreshes an expired access token through the shared validator', async path => {
    const h = await makeHarness({ identity: { accessExpiresAt: Math.floor(Date.now() / 1000) - 10, refreshToken: 'mock-refresh-OK' } });
    try {
      const refresh = jest.spyOn(h.oidc, 'refresh');
      const agent = await login(h.app);
      if (path === '/session/org') {
        const csrf = (await agent.get('/session/csrf')).body.token as string;
        await agent.post(path).set('x-csrf-token', csrf).send({ orgId: 'oaaa' }).expect(200);
      } else await agent.get(path).expect(200);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  it('backchannel partial failure retains only the failed join and a retry destroys the remaining session', async () => {
    const h = await makeHarness();
    try {
      const first = await login(h.app);
      const second = await login(h.app);
      const failedId = h.kcSessions.rows[0].sessionId;
      const destroy = h.store.destroy.bind(h.store);
      const spy = jest.spyOn(h.store, 'destroy').mockImplementation((sid, cb) => sid === failedId ? cb?.(new Error('test persistence unavailable')) : destroy(sid, cb));
      await request(h.app).post('/session/backchannel-logout').type('form').send({ logout_token: 'mock-logout:mock-sid-1' }).expect(503);
      expect(h.kcSessions.rows.map(row => row.sessionId)).toEqual([failedId]);
      await first.get('/session/me').expect(200);
      await second.get('/session/me').expect(401);
      spy.mockRestore();
      await request(h.app).post('/session/backchannel-logout').type('form').send({ logout_token: 'mock-logout:mock-sid-1' }).expect(200);
      expect(h.kcSessions.rows).toHaveLength(0);
      await first.get('/session/me').expect(401);
    } finally { h.close(); }
  });

  it('cloud callback is authenticated and carries a signed session binding; missing auth redirects to a fixed outcome', async () => {
    const h = await makeHarness();
    try {
      const denied = await request(h.app).get('/api/mt/azure-interactive/callback?state=private&code=private').expect(303);
      expect(denied.headers.location).toBe('http://gw.test/accounts?azure_connection=expired');
      expect(h.upstream.captured.url).toBeUndefined();
      const agent = await login(h.app);
      await agent.get('/api/mt/azure-interactive/callback?state=private&code=private').expect(200);
      const sent = h.upstream.captured.headers![INTERNAL_CONTEXT_HEADER] as string;
      const key = await importSPKI(h.signer.publicKeyPem, 'ES256');
      const verified = await jwtVerify(sent, key, { issuer: 'idlezero-gateway', audience: 'idlezero-api' });
      expect(verified.payload.sessionBinding).toMatch(/^[a-f0-9]{64}$/);
      expect(verified.payload.p).toBe('/api/mt/azure-interactive/callback');
    } finally { h.close(); }
  });

  it('BFF login: /session/login redirects, callback establishes the session, /session/me answers', async () => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      const me = await agent.get('/session/me').expect(200);
      expect(me.body).toMatchObject({ v: 1, userId: 'u1', activeOrgId: 'oaaa', role: 'org-admin', idp: LINKED });
      // the human display handle (preferred_username) is exposed so the UI shows it instead of the opaque userId
      expect(me.body.username).toBe('mockuser');
    } finally {
      h.close();
    }
  });

  it('cookies from before the rename are removed when the sign-in completes, and not on an ordinary request', async () => {
    const h = await makeHarness();
    try {
      const removed = (res: { headers: Record<string, unknown> }) => ((res.headers['set-cookie'] as string[] | undefined) ?? [])
        .filter((c) => /Expires=Thu, 01 Jan 1970/.test(c)).map((c) => c.split('=', 1)[0]).sort();
      const agent = request.agent(h.app);
      const start = await agent.get('/session/login').expect(302);
      const location = new URL(start.headers.location, 'http://gw.test');
      const old = 'spot.gw.sid=stale; spot.sid=stale; spot.gw.csrf=stale'; // rename-keep
      const done = await agent.get(location.pathname + location.search).set('cookie', [...(start.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';', 1)[0]), old].join('; ')).expect(302);
      expect(removed(done)).toEqual(['spot.gw.csrf', 'spot.gw.sid', 'spot.sid']); // rename-keep
      const me = await agent.get('/session/me').expect(200); // the new session is in place
      expect(removed(me)).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('a request past the access-token expiry REFRESHES and proceeds (not 401) when the refresh token is valid', async () => {
    const past = Math.floor(Date.now() / 1000) - 10;
    const h = await makeHarness({ identity: { accessExpiresAt: past, refreshToken: 'mock-refresh-OK' } });
    try {
      const agent = await login(h.app);
      const res = await agent.get('/api/mt/vms');
      expect(res.status).not.toBe(401); // horizon crossed → refreshed → reached the upstream, NOT torn down
      expect(res.body).toMatchObject({ upstream: 'ok' });
    } finally {
      h.close();
    }
  });

  it('a REVOKED refresh token at the horizon → 401 (fail-closed) and NOTHING reaches the upstream', async () => {
    const past = Math.floor(Date.now() / 1000) - 10;
    const h = await makeHarness({ identity: { accessExpiresAt: past, refreshToken: 'mock-refresh-REVOKED' } });
    try {
      const agent = await login(h.app);
      await agent.get('/api/mt/vms').expect(401);
      expect(h.upstream.captured.url).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it('a refresh that returns NO expiry fails CLOSED → 401 (never disables the revocation horizon)', async () => {
    const past = Math.floor(Date.now() / 1000) - 10;
    const h = await makeHarness({ identity: { accessExpiresAt: past, refreshToken: 'mock-refresh-NOEXPIRY' } });
    try {
      const agent = await login(h.app);
      await agent.get('/api/mt/vms').expect(401);
      expect(h.upstream.captured.url).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it('a CONCURRENT burst past the horizon refreshes ONCE — single-flight (the create-screen 401 fix)', async () => {
    const past = Math.floor(Date.now() / 1000) - 10;
    const h = await makeHarness({ identity: { accessExpiresAt: past, refreshToken: 'mock-refresh-OK' } });
    try {
      const agent = await login(h.app);
      // a slow refresh guarantees all three requests overlap inside the single-flight window
      const spy = jest.spyOn(h.oidc, 'refresh').mockImplementation(async (rt: string) => {
        await new Promise((r) => setTimeout(r, 40));
        return { accessExpiresAt: Math.floor(Date.now() / 1000) + 300, refreshToken: rt };
      });
      const results = await Promise.all([
        agent.get('/api/mt/vms'),
        agent.get('/api/mt/vms'),
        agent.get('/api/mt/vms'),
      ]);
      for (const r of results) expect(r.status).not.toBe(401); // none self-inflicts a 401
      expect(spy).toHaveBeenCalledTimes(1); // the burst coalesced into a SINGLE Keycloak refresh
    } finally {
      h.close();
    }
  });

  it('an UNLINKED identity is refused 403 identity_not_linked — no session is established', async () => {
    const h = await makeHarness({ identity: { idp: { iss: 'https://mock.idp/realms/idlezero', sub: 'stranger' } } });
    try {
      const agent = request.agent(h.app);
      const start = await agent.get('/session/login').expect(302);
      const u = new URL(start.headers.location, 'http://gw.test');
      await agent.get(u.pathname + u.search).expect(403);
      await agent.get('/session/me').expect(401);
    } finally {
      h.close();
    }
  });

  it('2FA policy on + a password-only IdP login → 401 two_factor_required (fail closed, §4a)', async () => {
    const h = await makeHarness({ require2fa: true, identity: { authStrength: 'pwd' } });
    try {
      const agent = request.agent(h.app);
      const start = await agent.get('/session/login').expect(302);
      const u = new URL(start.headers.location, 'http://gw.test');
      const res = await agent.get(u.pathname + u.search).expect(401);
      expect(res.body.code).toBe('two_factor_required');
    } finally {
      h.close();
    }
  });

  it('/api without a session → 401, and NOTHING reaches the upstream', async () => {
    const h = await makeHarness();
    try {
      await request(h.app).get('/api/mt/vms').expect(401);
      expect(h.upstream.captured.url).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it('an authenticated /api GET forwards with a VERIFIABLE InternalContextV1 and strips a spoofed inbound context', async () => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      await agent.get('/api/mt/vms?x=1').set(INTERNAL_CONTEXT_HEADER, 'forged').expect(200);
      const sent = h.upstream.captured.headers![INTERNAL_CONTEXT_HEADER] as string;
      expect(sent).toBeDefined();
      expect(sent).not.toBe('forged');
      const key = await importSPKI(h.signer.publicKeyPem, 'ES256');
      const { payload } = await jwtVerify(sent, key, { issuer: 'idlezero-gateway', audience: 'idlezero-api' });
      expect(payload).toMatchObject({ v: 1, userId: 'u1', orgId: 'oaaa', role: 'org-admin', m: 'GET', p: '/api/mt/vms' });
      expect(payload.bh).toBeUndefined(); // no body hash on GET
      expect(h.upstream.captured.url).toBe('/api/mt/vms?x=1');
    } finally {
      h.close();
    }
  });

  it('a mutating /api call REQUIRES the CSRF header (403 without; 200 with) and binds the body hash', async () => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      await agent.post('/api/mt/vms/vm1/start').send({ a: 1 }).expect(403); // no csrf header
      const csrf = (await agent.get('/session/csrf').expect(200)).body.token as string;
      await agent.post('/api/mt/vms/vm1/start').set('x-csrf-token', csrf).send({ a: 1 }).expect(200);
      const key = await importSPKI(h.signer.publicKeyPem, 'ES256');
      const { payload } = await jwtVerify(h.upstream.captured.headers![INTERNAL_CONTEXT_HEADER] as string, key);
      expect(payload.m).toBe('POST');
      expect(typeof payload.bh).toBe('string');
      expect(h.upstream.captured.body).toBe(JSON.stringify({ a: 1 }));
    } finally {
      h.close();
    }
  });

  it('native API cookie routes only with the feature enabled and never carries spoofed context', async () => {
    // ROUTING only. Decision D14 (2026-09-22) briefly moved this onto the personal-sign-in switch; review showed
    // `idlezero.sid` is also the password and corporate-SSO session, so that cut them all off. The personal-Microsoft
    // session is now refused by the API's session guard from the session's recorded source — see
    // packages/api/src/auth/session-auth.guard.spec.ts — and this gate is exactly what it was before.
    const old = process.env.AZURE_INTERACTIVE_ENABLED;
    const h = await makeHarness();
    try {
      process.env.AZURE_INTERACTIVE_ENABLED = 'false';
      await request(h.app).get('/api/mt/azure-interactive/status').set('cookie', 'idlezero.sid=opaque').expect(401);
      expect(h.upstream.captured.url).toBeUndefined();
      process.env.AZURE_INTERACTIVE_ENABLED = 'true';
      await request(h.app).get('/api/mt/azure-interactive/status').set('cookie', 'idlezero.sid=opaque').set(INTERNAL_CONTEXT_HEADER, 'forged').expect(200);
      expect(h.upstream.captured.headers![INTERNAL_CONTEXT_HEADER]).toBeUndefined();
      expect(h.upstream.captured.headers!.cookie).toContain('idlezero.sid=opaque');
      // Cookie presence chooses routing only; the real API still validates its session and CSRF.
      h.upstream.captured.url = undefined;
      await request(h.app).get('/api/mt/azure-interactive/status').set('cookie', 'idlezero.sid=opaque; idlezero.gw.sid=invalid').expect(401);
      expect(h.upstream.captured.url).toBeUndefined();
    } finally { if (old === undefined) delete process.env.AZURE_INTERACTIVE_ENABLED; else process.env.AZURE_INTERACTIVE_ENABLED = old; h.close(); }
  });

  it('the gateway does NOT read the personal-sign-in switch — that decision lives at the API (D14)', async () => {
    // A password or corporate-SSO session must keep routing no matter what the personal-sign-in switch says.
    const oldI = process.env.AZURE_INTERACTIVE_ENABLED;
    const oldP = process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const h = await makeHarness();
    try {
      process.env.AZURE_INTERACTIVE_ENABLED = 'true';
      process.env.AUTH_PERSONAL_SIGNIN_ENABLED = 'false';
      await request(h.app).get('/api/mt/azure-interactive/status').set('cookie', 'idlezero.sid=opaque').expect(200);
    } finally {
      if (oldI === undefined) delete process.env.AZURE_INTERACTIVE_ENABLED; else process.env.AZURE_INTERACTIVE_ENABLED = oldI;
      if (oldP === undefined) delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED; else process.env.AUTH_PERSONAL_SIGNIN_ENABLED = oldP;
      h.close();
    }
  });

  it('gateway signs a stable session binding that differs between browser logins', async () => {
    const h = await makeHarness();
    try {
      const a = await login(h.app), b = await login(h.app);
      const key = await importSPKI(h.signer.publicKeyPem, 'ES256');
      const binding = async (agent: Awaited<ReturnType<typeof login>>) => {
        await agent.get('/api/mt/azure-interactive/status').expect(200);
        return (await jwtVerify(h.upstream.captured.headers![INTERNAL_CONTEXT_HEADER] as string, key)).payload.sessionBinding;
      };
      const first = await binding(a);
      expect(first).toMatch(/^[a-f0-9]{64}$/);
      expect(await binding(a)).toBe(first);
      expect(await binding(b)).not.toBe(first);
    } finally { h.close(); }
  });

  it('machine routes pass through RAW with NO session and NO user context (§3.4)', async () => {
    const h = await makeHarness();
    try {
      await request(h.app)
        .post('/api/ingest/src1')
        .set('content-type', 'application/octet-stream')
        .set(INTERNAL_CONTEXT_HEADER, 'forged')
        .send('raw-hmac-body')
        .expect(200);
      expect(h.upstream.captured.url).toBe('/api/ingest/src1');
      expect(h.upstream.captured.body).toBe('raw-hmac-body'); // byte-identical (HMAC survives)
      expect(h.upstream.captured.headers![INTERNAL_CONTEXT_HEADER]).toBeUndefined(); // never a user context
    } finally {
      h.close();
    }
  });

  it('/auth/* proxies to Keycloak but /auth/admin is BLOCKED (owner rule: Keycloak only via the gateway)', async () => {
    const h = await makeHarness();
    try {
      await request(h.app).get('/auth/realms/idlezero/.well-known/openid-configuration').expect(200);
      expect(h.kc.captured.url).toBe('/auth/realms/idlezero/.well-known/openid-configuration');
      await request(h.app).get('/auth/admin/master/console').expect(403);
    } finally {
      h.close();
    }
  });

  it('org switch: valid org 200 + sticky; foreign org 403 (no side effect)', async () => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      const csrf = (await agent.get('/session/csrf').expect(200)).body.token as string;
      await agent.post('/session/org').set('x-csrf-token', csrf).send({ orgId: 'oaaa' }).expect(200);
      await agent.post('/session/org').set('x-csrf-token', csrf).send({ orgId: 'oevil' }).expect(403);
      await agent.post('/session/org').set('x-csrf-token', csrf).send({ orgId: 'INVALID ID' }).expect(400);
    } finally {
      h.close();
    }
  });

  it('back-channel logout kills the matching BFF session (next request 401)', async () => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      await agent.get('/session/me').expect(200);
      await request(h.app)
        .post('/session/backchannel-logout')
        .type('form')
        .send({ logout_token: 'mock-logout:mock-sid-1' })
        .expect(200);
      await agent.get('/session/me').expect(401);
    } finally {
      h.close();
    }
  });

  it('an invalid back-channel logout token → 400, sessions untouched', async () => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      await request(h.app).post('/session/backchannel-logout').type('form').send({ logout_token: 'garbage' }).expect(400);
      await agent.get('/session/me').expect(200);
    } finally {
      h.close();
    }
  });

  it('X-Idlezero-Org is the per-request org input — validated EVERY  request; a foreign org 403s, malformed 403s', async () => {
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      await agent.get('/api/mt/vms').set('x-idlezero-org', 'oaaa').expect(200); // member org — ok
      await agent.get('/api/mt/vms').set('x-idlezero-org', 'oevil').expect(403); // non-member — resolveContext refuses
      await agent.get('/api/mt/vms').set('x-idlezero-org', 'INVALID ID').expect(403); // grammar refused before lookup
    } finally {
      h.close();
    }
  });

  it('ENCODED /auth/admin variants are blocked too (canonicalized match)', async () => {
    const h = await makeHarness();
    try {
      await request(h.app).get('/auth/%61dmin/master/console').expect(403);
      await request(h.app).get('/auth//admin/master').expect(403);
    } finally {
      h.close();
    }
  });

  it('REVOCATION horizon: an expired access token + a REVOKED refresh → 401 and the session dies', async () => {
    const h = await makeHarness({
      identity: { accessExpiresAt: Math.floor(Date.now() / 1000) - 10, refreshToken: 'mock-refresh-REVOKED' },
    });
    try {
      const agent = await login(h.app);
      const res = await agent.get('/api/mt/vms').expect(401);
      expect(res.body.message).toMatch(/revoked/i);
      await agent.get('/session/me').expect(401); // session destroyed, not just this request
      expect(h.upstream.captured.url).toBeUndefined(); // nothing reached the api
    } finally {
      h.close();
    }
  });

  it('REVOCATION horizon: an expired access token + a VALID refresh → refreshed transparently, request proceeds', async () => {
    const h = await makeHarness({
      identity: { accessExpiresAt: Math.floor(Date.now() / 1000) - 10, refreshToken: 'mock-refresh-ok' },
    });
    try {
      const agent = await login(h.app);
      await agent.get('/api/mt/vms').expect(200);
    } finally {
      h.close();
    }
  });

  it('api-PUBLIC surfaces (/api/health, /api/auth/*) pass through WITHOUT a session (legacy login keeps working)', async () => {
    const h = await makeHarness();
    try {
      await request(h.app).get('/api/health').expect(200);
      expect(h.upstream.captured.url).toBe('/api/health');
      await request(h.app).post('/api/auth/login').send({ username: 'a', password: 'b' }).expect(200);
      expect(h.upstream.captured.url).toBe('/api/auth/login');
      expect(h.upstream.captured.headers!['x-idlezero-internal-context']).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it('SESSION-GUARDED /api/auth/my-ip rides the USER lane: BFF session → signed context; no session → 401 (2026-07-19 fix)', async () => {
    // Regression: the blanket '/api/auth' public passthrough forwarded my-ip with NO credential the api could
    // use, so a BFF-authenticated create wizard always got 401 'Authentication required' from the api.
    const h = await makeHarness();
    try {
      const agent = await login(h.app);
      await agent.get('/api/auth/my-ip').expect(200);
      expect(h.upstream.captured.url).toBe('/api/auth/my-ip');
      const forwarded = h.upstream.captured.headers!['x-idlezero-internal-context'] as string;
      expect(forwarded).toBeDefined();
      const key = await importSPKI(h.signer.publicKeyPem, 'ES256');
      const { payload } = await jwtVerify(forwarded, key);
      expect(payload).toMatchObject({ v: 1, userId: 'u1', orgId: 'oaaa', m: 'GET', p: '/api/auth/my-ip' });
      // and WITHOUT a BFF session the user lane refuses it at the gateway — it no longer leaks through publicly
      await request(h.app).get('/api/auth/my-ip').expect(401);
    } finally {
      h.close();
    }
  });

  it('LEGACY coexistence: login → me → logout all pass through on the API cookie, no BFF session, no context (codex round-1)', async () => {
    // The legacy (non-Keycloak) flow authenticates at the API with its own idlezero.sid cookie + CSRF; the gateway
    // must forward these WITHOUT demanding a BFF session and WITHOUT minting a context — the api is the authority.
    const h = await makeHarness();
    try {
      const agent = request.agent(h.app); // NO BFF login
      await agent.post('/api/auth/login').send({ username: 'a', password: 'b' }).expect(200);
      await agent.get('/api/auth/me').expect(200);
      expect(h.upstream.captured.url).toBe('/api/auth/me');
      expect(h.upstream.captured.headers!['x-idlezero-internal-context']).toBeUndefined();
      await agent.post('/api/auth/logout').expect(200); // upstream stub answers 200; the api's own CSRF applies live
      expect(h.upstream.captured.url).toBe('/api/auth/logout');
      expect(h.upstream.captured.headers!['x-idlezero-internal-context']).toBeUndefined();
    } finally {
      h.close();
    }
  });

  describe('split-domain mode (web and gateway on different origins)', () => {
    const WEB = 'http://web.test';
    it('preflight from the WEB origin → 204 with credentials; a FOREIGN origin gets no CORS grant', async () => {
      const h = await makeHarness({ webOrigin: WEB });
      try {
        const ok = await request(h.app).options('/api/mt/vms').set('origin', WEB).expect(204);
        expect(ok.headers['access-control-allow-origin']).toBe(WEB);
        expect(ok.headers['access-control-allow-credentials']).toBe('true');
        const evil = await request(h.app).options('/api/mt/vms').set('origin', 'http://evil.test');
        expect(evil.headers['access-control-allow-origin']).toBeUndefined();
      } finally {
        h.close();
      }
    });

    it('post-login redirect targets the WEB origin, not the gateway origin', async () => {
      const h = await makeHarness({ webOrigin: WEB });
      try {
        const agent = request.agent(h.app);
        const start = await agent.get('/session/login').expect(302);
        const u = new URL(start.headers.location, 'http://gw.test');
        const done = await agent.get(u.pathname + u.search).expect(302);
        expect(done.headers.location).toBe(WEB + '/');
      } finally {
        h.close();
      }
    });
  });

  it('JIT ON: an UNLINKED identity is PROVISIONED on first login and gets a session (owner rule: KC owns users)', async () => {
    const h = await makeHarness({ jitProvision: true, identity: { idp: { iss: 'https://mock.idp/realms/idlezero', sub: 'brand-new' }, username: 'newbie' } });
    try {
      const agent = await login(h.app);
      await agent.get('/session/me').expect(200);
    } finally {
      h.close();
    }
  });

  it('JIT OFF: the unlinked identity still gets 403 identity_not_linked (fail closed)', async () => {
    const h = await makeHarness({ jitProvision: false, identity: { idp: { iss: 'https://mock.idp/realms/idlezero', sub: 'brand-new' } } });
    try {
      const agent = request.agent(h.app);
      const start = await agent.get('/session/login').expect(302);
      const u = new URL(start.headers.location, 'http://gw.test');
      await agent.get(u.pathname + u.search).expect(403);
    } finally {
      h.close();
    }
  });
});
