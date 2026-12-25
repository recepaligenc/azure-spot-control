import { UnauthorizedException } from '@nestjs/common';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { SignJWT, importPKCS8 } from 'jose';
import { INTERNAL_CONTEXT_AUD, INTERNAL_CONTEXT_HEADER, INTERNAL_CONTEXT_ISS } from '@idlezero/contracts';
import { GatewayContextService, requestUserId, type GatewayBoundRequest } from './gateway-context.service';

// A test-local signer producing tokens the way @idlezero/gateway does (the api never imports the gateway — §4.0).
function makeKeys() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    pkcs8: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    spki: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const BASE = {
  v: 1,
  userId: 'u1',
  idp: { iss: 'https://kc/realms/idlezero', sub: 'k1' },
  orgId: 'oaaa',
  role: 'org-admin',
  subtreeIds: ['oaaa'],
  orgStatus: 'active',
  authStrength: 'pwd+2fa',
  corrId: 'c1',
};

async function sign(pkcs8: string, claims: Record<string, unknown>, opts?: { iss?: string; aud?: string; ageSec?: number }) {
  const key = await importPKCS8(pkcs8, 'ES256');
  const now = Math.floor(Date.now() / 1000) - (opts?.ageSec ?? 0);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuer(opts?.iss ?? INTERNAL_CONTEXT_ISS)
    .setAudience(opts?.aud ?? INTERNAL_CONTEXT_AUD)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 60)
    .setJti(randomUUID())
    .sign(key);
}

function req(token: string | undefined, over?: Partial<GatewayBoundRequest>): GatewayBoundRequest {
  return {
    headers: token ? { [INTERNAL_CONTEXT_HEADER]: token } : {},
    method: 'GET',
    originalUrl: '/api/mt/vms',
    ...over,
  } as unknown as GatewayBoundRequest;
}

describe('GatewayContextService (InternalContextV1 verifier — fail closed, §3.3)', () => {
  const keys = makeKeys();
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV, GATEWAY_CONTEXT_PUBLIC_KEY: keys.spki };
    delete process.env.GATEWAY_CONTEXT_PUBLIC_KEY_FILE;
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  it('no header → null (session path runs)', async () => {
    const svc = new GatewayContextService();
    await expect(svc.verify(req(undefined))).resolves.toBeNull();
  });

  it('a presented header with NO configured key is REFUSED 401 — never silently ignored', async () => {
    delete process.env.GATEWAY_CONTEXT_PUBLIC_KEY;
    const svc = new GatewayContextService();
    await expect(svc.verify(req('anything'))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('a valid token verifies, attaches req.gatewayContext, and requestUserId resolves it', async () => {
    const svc = new GatewayContextService();
    const r = req(await sign(keys.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' }));
    const claims = await svc.verify(r);
    expect(claims).toMatchObject({ userId: 'u1', orgId: 'oaaa', role: 'org-admin' });
    expect(r.gatewayContext).toBe(claims);
    expect(requestUserId(r)).toBe('u1');
  });

  it('tampered/foreign signature → 401', async () => {
    const other = makeKeys();
    const svc = new GatewayContextService();
    const r = req(await sign(other.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' }));
    await expect(svc.verify(r)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('wrong iss/aud → 401', async () => {
    const svc = new GatewayContextService();
    await expect(svc.verify(req(await sign(keys.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' }, { iss: 'evil' })))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.verify(req(await sign(keys.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' }, { aud: 'evil' })))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('expired (older than the 60s TTL) → 401', async () => {
    const svc = new GatewayContextService();
    const r = req(await sign(keys.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' }, { ageSec: 120 }));
    await expect(svc.verify(r)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('method/path binding: a token minted for one request refuses another (§3.3 — not a reusable bearer)', async () => {
    const svc = new GatewayContextService();
    const token = await sign(keys.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' });
    await expect(svc.verify(req(token, { originalUrl: '/api/mt/accounts' }))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.verify(req(token, { method: 'DELETE' } as never))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('mutation: body hash must match the raw body; a mismatch → 401', async () => {
    const svc = new GatewayContextService();
    const body = Buffer.from('{"a":1}');
    const good = await sign(keys.pkcs8, { ...BASE, m: 'POST', p: '/api/mt/vms', bh: createHash('sha256').update(body).digest('hex') });
    const r = req(good, { method: 'POST', rawBody: body } as never);
    await expect(svc.verify(r)).resolves.toBeTruthy();
    const tampered = req(good, { method: 'POST', rawBody: Buffer.from('{"a":2}') } as never);
    await expect(new GatewayContextService().verify(tampered)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('mutation REPLAY (same jti twice) → 401 second time', async () => {
    const svc = new GatewayContextService();
    const body = Buffer.from('x');
    const token = await sign(keys.pkcs8, { ...BASE, m: 'POST', p: '/api/mt/vms', bh: createHash('sha256').update(body).digest('hex') });
    await expect(svc.verify(req(token, { method: 'POST', rawBody: body } as never))).resolves.toBeTruthy();
    await expect(svc.verify(req(token, { method: 'POST', rawBody: body } as never))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('the SAME request verified twice (global + route-level guard) is NOT a replay — returns the already-verified claims', async () => {
    // Regression: SessionAuthGuard runs twice on routes that ALSO declare @UseGuards(SessionAuthGuard) on top of
    // the global APP_GUARD; the second verify() of the same request must reuse req.gatewayContext, not trip the
    // jti replay guard (the "gateway context replayed" 401 on every mutating route through the gateway).
    const svc = new GatewayContextService();
    const body = Buffer.from('{"region":"westeurope"}');
    const token = await sign(keys.pkcs8, { ...BASE, m: 'POST', p: '/api/mt/cost/estimate', bh: createHash('sha256').update(body).digest('hex') });
    const r = req(token, { method: 'POST', originalUrl: '/api/mt/cost/estimate', rawBody: body } as never);
    const first = await svc.verify(r);
    expect(first).toMatchObject({ userId: 'u1' });
    await expect(svc.verify(r)).resolves.toBe(first);
    // and a GENUINE replay (a different request presenting the same token) still dies
    await expect(svc.verify(req(token, { method: 'POST', originalUrl: '/api/mt/cost/estimate', rawBody: body } as never))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('CONCURRENT verify() calls on the same request share one verification — no self-replay', async () => {
    const svc = new GatewayContextService();
    const body = Buffer.from('x');
    const token = await sign(keys.pkcs8, { ...BASE, m: 'POST', p: '/api/mt/vms', bh: createHash('sha256').update(body).digest('hex') });
    const r = req(token, { method: 'POST', rawBody: body } as never);
    const [a, b] = await Promise.all([svc.verify(r), svc.verify(r)]);
    expect(a).toMatchObject({ userId: 'u1' });
    expect(b).toBe(a);
  });

  it('a pre-set req.gatewayContext property is NOT a cache authority — an invalid token still 401s', async () => {
    // The memo lives in a private WeakMap keyed by the request object; a middleware (or future bug) assigning
    // req.gatewayContext must never mint an authenticated principal past verification.
    const other = makeKeys();
    const svc = new GatewayContextService();
    const r = req(await sign(other.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' }));
    (r as { gatewayContext?: unknown }).gatewayContext = { ...BASE, m: 'GET', p: '/api/mt/vms' };
    await expect(svc.verify(r)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('COLD-START concurrency: two simultaneous FIRST requests both await the same key load — neither 401s spuriously (codex round-2)', async () => {
    // Regression: loadKey() flipped its done-flag BEFORE `await importSPKI` completed, so a concurrent first
    // request read the still-null key and got 'gateway context refused — no verification key configured'.
    const svc = new GatewayContextService();
    const t1 = await sign(keys.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' });
    const t2 = await sign(keys.pkcs8, { ...BASE, m: 'GET', p: '/api/mt/vms' });
    const [a, b] = await Promise.all([svc.verify(req(t1)), svc.verify(req(t2))]);
    expect(a).toMatchObject({ userId: 'u1' });
    expect(b).toMatchObject({ userId: 'u1' });
  });

  it('malformed claim set (missing role) → 401', async () => {
    const svc = new GatewayContextService();
    const { role: _role, ...noRole } = BASE;
    const r = req(await sign(keys.pkcs8, { ...noRole, m: 'GET', p: '/api/mt/vms' }));
    await expect(svc.verify(r)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
