import { OboService } from './obo.service';
import { DelegatedTokenCache, ARM_DELEGATED_SCOPE } from './delegated-token-cache.service';
import { OboError, type OboExchangePort, type DelegatedTokenResult } from './obo-exchange.port';
import type { DelegatedUserCredential } from './delegated-credential';

/**
 * W4 OBO service unit tests (AUTH-ARCHITECTURE §3d/§3e) — the interactive-only delegated-per-user-Azure-RBAC exchange,
 * with the token endpoint MOCKED (never live Entra/Azure). Covers the happy exchange, the per-session cache, and the
 * §3e degradation taxonomy (no subject / tenant mismatch / claims-challenge / forbidden / exchange-failed) — each a
 * typed refuse, NEVER a workload fallback.
 */
const SESSION = 'sess-1';
const TENANT = 'tenant-a';
const OTHER_TENANT = 'tenant-b';

function makeExchange(impl?: (input: { subjectToken: string; scope: string; tenantId: string }) => Promise<DelegatedTokenResult>): { port: OboExchangePort; calls: number } {
  const state = { calls: 0 };
  const port: OboExchangePort = {
    async exchange(input) {
      state.calls++;
      if (impl) return impl(input);
      return { token: 'delegated-arm-token', expiresAt: Date.now() + 60_000 };
    },
  };
  return { port, get calls() { return state.calls; } };
}

function seedSubject(cache: DelegatedTokenCache, over: Partial<{ token: string; expiresAt: number; userId: string; tid: string; oid: string }> = {}): void {
  cache.putSubject(SESSION, {
    token: over.token ?? 'subject-access-token',
    expiresAt: over.expiresAt ?? Date.now() + 300_000,
    userId: over.userId ?? 'u1',
    tid: over.tid ?? TENANT,
    oid: over.oid ?? 'oid-1',
  });
}

describe('OboService (W4 — interactive OBO, mocked exchange)', () => {
  let cache: DelegatedTokenCache;

  beforeEach(() => {
    cache = new DelegatedTokenCache();
    process.env.AUTH_OBO_ENABLED = '1';
  });
  afterEach(() => { delete process.env.AUTH_OBO_ENABLED; });

  it('enabled() reflects AUTH_OBO_ENABLED (default OFF)', () => {
    const svc = new OboService(cache, makeExchange().port);
    expect(svc.enabled()).toBe(true);
    delete process.env.AUTH_OBO_ENABLED;
    expect(svc.enabled()).toBe(false);
    process.env.AUTH_OBO_ENABLED = 'false';
    expect(svc.enabled()).toBe(false);
  });

  it('happy: exchanges the SSO subject token → a branded DelegatedUserCredential carrying onBehalfOf (the USER)', async () => {
    seedSubject(cache);
    const ex = makeExchange();
    const svc = new OboService(cache, ex.port);
    const cred: DelegatedUserCredential = await svc.getDelegatedArmToken(SESSION, TENANT, 'u1');
    expect(cred.onBehalfOf).toEqual({ userId: 'u1', tid: TENANT, oid: 'oid-1' });
    // the wrapped TokenCredential returns the delegated ARM token (never the subject token; never logged).
    const t = await cred.tokenCredential.getToken(ARM_DELEGATED_SCOPE);
    expect(t?.token).toBe('delegated-arm-token');
    expect(ex.calls).toBe(1);
  });

  it('caches the delegated token per (session, tenant, scope) — a 2nd call does NOT re-exchange', async () => {
    seedSubject(cache);
    const ex = makeExchange();
    const svc = new OboService(cache, ex.port);
    await svc.getDelegatedArmToken(SESSION, TENANT, 'u1');
    await svc.getDelegatedArmToken(SESSION, TENANT, 'u1');
    expect(ex.calls).toBe(1); // second served from cache
    // the cache entry carries the identity so the re-wrapped cred is the same actor.
    const cached = cache.getDelegated(SESSION, TENANT, ARM_DELEGATED_SCOPE);
    expect(cached?.onBehalfOf).toEqual({ userId: 'u1', tid: TENANT, oid: 'oid-1' });
  });

  it('§3e: OBO disabled → obo-disabled (the caller never reaches here; internal guard), NO exchange', async () => {
    delete process.env.AUTH_OBO_ENABLED;
    seedSubject(cache);
    const ex = makeExchange();
    const svc = new OboService(cache, ex.port);
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'u1')).rejects.toMatchObject({ code: 'obo-disabled' });
    expect(ex.calls).toBe(0);
  });

  it('§3e: NO subject token (e.g. a local-password login) → obo-no-subject-token, NO exchange, NO workload fallback', async () => {
    // no seedSubject — a local-login session never got one
    const ex = makeExchange();
    const svc = new OboService(cache, ex.port);
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'u1')).rejects.toMatchObject({ code: 'obo-no-subject-token' });
    expect(ex.calls).toBe(0);
  });

  it('§3e: subject tenant != requested tenant → obo-no-subject-token (never mint cross-tenant), NO exchange', async () => {
    seedSubject(cache, { tid: TENANT });
    const ex = makeExchange();
    const svc = new OboService(cache, ex.port);
    await expect(svc.getDelegatedArmToken(SESSION, OTHER_TENANT, 'u1')).rejects.toMatchObject({ code: 'obo-no-subject-token' });
    expect(ex.calls).toBe(0);
  });

  it('§3d: a Conditional-Access claims-challenge is SURFACED typed (not swallowed) with the allow-listed value', async () => {
    seedSubject(cache);
    const ex = makeExchange(async () => { throw new OboError('obo-claims-challenge', 'step-up required', 'eyJ...challenge'); });
    const svc = new OboService(cache, ex.port);
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'u1')).rejects.toMatchObject({ code: 'obo-claims-challenge', claimsChallenge: 'eyJ...challenge' });
  });

  it('§5.5(d): an Azure forbidden (user lacks RBAC) → obo-forbidden surfaced honestly (NOT retried as workload)', async () => {
    seedSubject(cache);
    const ex = makeExchange(async () => { throw new OboError('obo-forbidden', 'user lacks Azure RBAC'); });
    const svc = new OboService(cache, ex.port);
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'u1')).rejects.toMatchObject({ code: 'obo-forbidden' });
  });

  it('an unexpected (non-OboError) exchange failure is reduced to a sanitized obo-exchange-failed (no raw leak, §5.3)', async () => {
    seedSubject(cache);
    const ex = makeExchange(async () => { throw new Error('raw MSAL detail with a token fragment'); });
    const svc = new OboService(cache, ex.port);
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'u1')).rejects.toMatchObject({ code: 'obo-exchange-failed' });
    // the sanitized message never echoes the raw detail.
    await svc.getDelegatedArmToken(SESSION, TENANT, 'u1').catch((e: OboError) => {
      expect(e.message).not.toMatch(/MSAL|token fragment/);
    });
  });

  it('the DEFAULT (unwired) exchange throws loudly (W4-live/GATE-D) — never a silent success', async () => {
    seedSubject(cache);
    const svc = new OboService(cache); // no exchange provider → the ThrowingOboExchange default
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'u1')).rejects.toBeInstanceOf(OboError);
  });
});

describe('DelegatedTokenCache (W4 §4.4 — in-memory, session-bound, TTL, evict)', () => {
  it('a local-login session has NO subject (getSubject undefined) → OBO refuses for it', () => {
    const cache = new DelegatedTokenCache();
    expect(cache.getSubject('local-sess')).toBeUndefined();
  });

  it('TTL: an expired subject/delegated entry is treated as ABSENT (never serves an expired token)', () => {
    const cache = new DelegatedTokenCache();
    cache.putSubject('s', { token: 't', expiresAt: Date.now() - 1, userId: 'u', tid: TENANT, oid: 'o' });
    expect(cache.getSubject('s')).toBeUndefined();
    cache.putDelegated('s', TENANT, ARM_DELEGATED_SCOPE, { token: 'd', expiresAt: Date.now() - 1, onBehalfOf: { userId: 'u', tid: TENANT, oid: 'o' } });
    expect(cache.getDelegated('s', TENANT, ARM_DELEGATED_SCOPE)).toBeUndefined();
  });

  it('the delegated key is (session, tenant, scope) — a different tenant is a MISS (no cross-tenant reuse)', () => {
    const cache = new DelegatedTokenCache();
    cache.putDelegated('s', TENANT, ARM_DELEGATED_SCOPE, { token: 'd', expiresAt: Date.now() + 60_000, onBehalfOf: { userId: 'u', tid: TENANT, oid: 'o' } });
    expect(cache.getDelegated('s', TENANT, ARM_DELEGATED_SCOPE)?.token).toBe('d');
    expect(cache.getDelegated('s', OTHER_TENANT, ARM_DELEGATED_SCOPE)).toBeUndefined();
  });

  it('evictSession drops the subject AND all delegated tokens for that session only (T6)', () => {
    const cache = new DelegatedTokenCache();
    cache.putSubject('s1', { token: 't', expiresAt: Date.now() + 60_000, userId: 'u', tid: TENANT, oid: 'o' });
    cache.putDelegated('s1', TENANT, ARM_DELEGATED_SCOPE, { token: 'd', expiresAt: Date.now() + 60_000, onBehalfOf: { userId: 'u', tid: TENANT, oid: 'o' } });
    cache.putSubject('s2', { token: 't2', expiresAt: Date.now() + 60_000, userId: 'u2', tid: TENANT, oid: 'o2' });
    cache.evictSession('s1');
    expect(cache.getSubject('s1')).toBeUndefined();
    expect(cache.getDelegated('s1', TENANT, ARM_DELEGATED_SCOPE)).toBeUndefined();
    expect(cache.getSubject('s2')).toBeDefined(); // another session is untouched
  });
});


/* ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * A delegated Azure token may be used ONLY by the person it belongs to (review of decision D14, round 5).
 * §2 core 1 — a cross-user credential confusion. Each case proves the refusal AND that no token left the service:
 * no exchange ran and no cached token was returned.
 * ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */
describe('OboService — the subject must belong to the person acting', () => {
  const saved = process.env.AUTH_OBO_ENABLED;
  beforeEach(() => { process.env.AUTH_OBO_ENABLED = 'true'; });
  afterEach(() => { if (saved === undefined) delete process.env.AUTH_OBO_ENABLED; else process.env.AUTH_OBO_ENABLED = saved; });

  it('REFUSES a subject that belongs to someone else — and never exchanges it', async () => {
    const cache = new DelegatedTokenCache();
    seedSubject(cache, { userId: 'person-b' }); // the browser carries B's API cookie
    const ex = makeExchange();
    const svc = new OboService(cache, ex.port);
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'person-a')).rejects.toMatchObject({ code: 'obo-no-subject-token' });
    expect(ex.calls).toBe(0); // B's subject token was never sent anywhere on A's behalf
  });

  it('REFUSES before a CACHED delegated token is returned — the check is not only on the exchange path', async () => {
    const cache = new DelegatedTokenCache();
    seedSubject(cache, { userId: 'person-b' });
    const ex = makeExchange();
    const svc = new OboService(cache, ex.port);
    await svc.getDelegatedArmToken(SESSION, TENANT, 'person-b'); // B legitimately fills the cache
    await expect(svc.getDelegatedArmToken(SESSION, TENANT, 'person-a')).rejects.toMatchObject({ code: 'obo-no-subject-token' });
  });

  it('the owner still gets their own token', async () => {
    const cache = new DelegatedTokenCache();
    seedSubject(cache, { userId: 'person-a' });
    const svc = new OboService(cache, makeExchange().port);
    const cred = await svc.getDelegatedArmToken(SESSION, TENANT, 'person-a');
    expect(cred).toBeDefined();
  });
});
