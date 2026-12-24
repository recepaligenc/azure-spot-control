import { OidcService, type PendingOidcState } from './oidc.service';
import { SsoConfigService } from './sso-config.service';
import { OidcError } from './oidc-provider.port';
import { FakeEntra } from './test-entra';
import type { OidcIdentityMapper, MappedPrincipal } from './oidc-identity-mapper.service';

const CLIENT_ID = 'app-client-abc';

function makeService(over: { mapper?: Partial<OidcIdentityMapper>; entra?: FakeEntra } = {}) {
  process.env.AUTH_SSO_ENABLED = 'true';
  process.env.AUTH_SSO_CLIENT_ID = CLIENT_ID;
  process.env.AUTH_SSO_AUTHORITY = 'https://login.microsoftonline.com/organizations';
  process.env.AUTH_SSO_REDIRECT_URI = 'https://app.example/api/auth/oidc/callback';
  process.env.AUTH_SSO_API_SCOPE = 'api://backend/user_impersonation';
  process.env.AUTH_SSO_TENANT_ALLOWLIST = 't-eng:o-eng:jit:operator';
  const cfg = new SsoConfigService();
  const entra = over.entra ?? new FakeEntra({ clientId: CLIENT_ID });
  const mapper = {
    resolve: async (): Promise<MappedPrincipal> => ({ userId: 'u1', username: 'alice', role: 'operator', orgId: 'o-eng', jitProvisioned: true }),
    ...over.mapper,
  } as OidcIdentityMapper;
  const svc = new OidcService(cfg, mapper, entra);
  return { svc, entra, cfg };
}

const clearEnv = () => {
  for (const k of ['AUTH_SSO_ENABLED', 'AUTH_SSO_CLIENT_ID', 'AUTH_SSO_AUTHORITY', 'AUTH_SSO_REDIRECT_URI', 'AUTH_SSO_API_SCOPE', 'AUTH_SSO_TENANT_ALLOWLIST']) delete process.env[k];
};

describe('OidcService.start (§3b step 1)', () => {
  afterEach(clearEnv);

  it('builds the authorize URL + a pending {state,nonce,pkceVerifier}', () => {
    const { svc } = makeService();
    const r = svc.start();
    expect(r.authorizeUrl).toContain('/authorize');
    expect(r.pending.state).toBeTruthy();
    expect(r.pending.nonce).toBeTruthy();
    expect(r.pending.pkceVerifier).toBeTruthy();
    // the verifier is NOT in the URL (only the S256 challenge is) — the verifier never leaves the server
    expect(r.authorizeUrl).not.toContain(r.pending.pkceVerifier);
  });

  it('refuses when SSO is disabled', () => {
    clearEnv();
    const cfg = new SsoConfigService();
    const svc = new OidcService(cfg, {} as OidcIdentityMapper, new FakeEntra({ clientId: CLIENT_ID }));
    expect(() => svc.start()).toThrow(OidcError);
  });
});

describe('OidcService.handleCallback (§3b steps 2-5, T3/T5)', () => {
  afterEach(clearEnv);

  /** Drive a full happy start→callback against the fake Entra. */
  async function happy(over: { tid?: string; oid?: string } = {}) {
    const { svc, entra } = makeService();
    const started = svc.start();
    const pending: PendingOidcState = started.pending;
    const code = 'code-1';
    const idToken = entra.mintIdToken({ tid: over.tid ?? 't-eng', oid: over.oid ?? 'oid-alice', nonce: pending.nonce, email: 'alice@eng.example' });
    entra.primeCode(code, { idToken, accessToken: 'backend-api-access-token' });
    return { svc, entra, pending, code };
  }

  it('HAPPY: valid state+code+token+tenant → the mapped principal + the OBO subject material (W4)', async () => {
    const { svc, pending, code } = await happy();
    const result = await svc.handleCallback({ code, state: pending.state, pending });
    expect(result.principal).toMatchObject({ userId: 'u1', orgId: 'o-eng' });
    // W4 (§3b step 1 / §3d): the backend-API access token (the OBO subject) is returned to the controller for the
    // in-memory session-bound cache — never voided anymore. It carries the token + the user's tid/oid.
    expect(result.oboSubject).toBeDefined();
    expect(result.oboSubject?.accessToken).toBeTruthy();
    expect(typeof result.oboSubject?.tid).toBe('string');
    expect(typeof result.oboSubject?.oid).toBe('string');
  });

  it('enterprise sign-in cannot satisfy required MFA merely by completing OIDC', async () => {
    const old = process.env.REQUIRE_2FA;
    try {
      process.env.REQUIRE_2FA = 'true';
      const { svc, pending, code } = await happy();
      await expect(svc.handleCallback({ code, state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-mfa-required' });
    } finally { if (old === undefined) delete process.env.REQUIRE_2FA; else process.env.REQUIRE_2FA = old; }
  });

  it('enterprise MFA evidence is accepted only as part of the validated signed ID token', async () => {
    const old = process.env.REQUIRE_2FA;
    try {
      process.env.REQUIRE_2FA = 'true';
      const { svc, entra } = makeService(); const { pending } = svc.start();
      entra.primeCode('mfa-code', { idToken: entra.mintIdToken({ tid: 't-eng', oid: 'oid-alice', nonce: pending.nonce, amr: ['pwd', 'mfa'] }), accessToken: 'backend-api-access-token' });
      expect((await svc.handleCallback({ code: 'mfa-code', state: pending.state, pending })).mfaVerified).toBe(true);
    } finally { if (old === undefined) delete process.env.REQUIRE_2FA; else process.env.REQUIRE_2FA = old; }
  });

  it('rejects a STATE MISMATCH → oidc-state-invalid (no principal)', async () => {
    const { svc, pending, code } = await happy();
    await expect(svc.handleCallback({ code, state: 'wrong-state', pending })).rejects.toMatchObject({ code: 'oidc-state-invalid' });
  });

  it('rejects a MISSING pending state (no /start for this session) → oidc-state-invalid', async () => {
    const { svc, code } = await happy();
    await expect(svc.handleCallback({ code, state: 'anything', pending: undefined })).rejects.toMatchObject({ code: 'oidc-state-invalid' });
  });

  it('rejects an EXPIRED pending state (older than the TTL) → oidc-state-invalid', async () => {
    const { svc, pending, code } = await happy();
    const stale = { ...pending, createdAt: Date.now() - 20 * 60 * 1000 };
    await expect(svc.handleCallback({ code, state: pending.state, pending: stale })).rejects.toMatchObject({ code: 'oidc-state-invalid' });
  });

  it('rejects a REPLAYED code (used twice) → oidc-code-invalid on the 2nd exchange', async () => {
    const { svc, pending, code } = await happy();
    await svc.handleCallback({ code, state: pending.state, pending }); // 1st use ok
    await expect(svc.handleCallback({ code, state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-code-invalid' });
  });

  it('rejects an unknown/expired code → oidc-code-invalid', async () => {
    const { svc, pending } = await happy();
    await expect(svc.handleCallback({ code: 'never-primed', state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-code-invalid' });
  });

  it('rejects a BAD NONCE in the id token (token minted for a different login) → oidc-nonce-invalid', async () => {
    const { svc, entra } = makeService();
    const pending = svc.start().pending;
    const idToken = entra.mintIdToken({ tid: 't-eng', oid: 'oid-x', nonce: 'some-other-nonce' });
    entra.primeCode('c', { idToken, accessToken: 'at' });
    await expect(svc.handleCallback({ code: 'c', state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-nonce-invalid' });
  });

  it('rejects a BAD AUDIENCE token → oidc-token-invalid', async () => {
    const { svc, entra } = makeService();
    const pending = svc.start().pending;
    const idToken = entra.mintIdToken({ tid: 't-eng', oid: 'oid-x', nonce: pending.nonce, clientIdOverride: 'another-app' });
    entra.primeCode('c', { idToken, accessToken: 'at' });
    await expect(svc.handleCallback({ code: 'c', state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-token-invalid' });
  });

  it('rejects a BAD SIGNATURE token → oidc-token-invalid', async () => {
    const { svc, entra } = makeService();
    const pending = svc.start().pending;
    const idToken = entra.mintIdToken({ tid: 't-eng', oid: 'oid-x', nonce: pending.nonce, signWithWrongKey: true });
    entra.primeCode('c', { idToken, accessToken: 'at' });
    await expect(svc.handleCallback({ code: 'c', state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-token-invalid' });
  });

  it('rejects a DISALLOWED tenant (tid not on the allow-list) → oidc-tenant-not-allowed (no session)', async () => {
    const { svc, entra } = makeService();
    const pending = svc.start().pending;
    const idToken = entra.mintIdToken({ tid: 't-attacker', oid: 'oid-x', nonce: pending.nonce });
    entra.primeCode('c', { idToken, accessToken: 'at' });
    await expect(svc.handleCallback({ code: 'c', state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-tenant-not-allowed' });
  });

  it('rejects when the exchange yields NO backend-API access token (OBO scope not granted) → oidc-token-invalid', async () => {
    const { svc, entra } = makeService();
    const pending = svc.start().pending;
    // a VALID id token but no accessToken → not OBO-ready → refused (§3b step 1, codex MED)
    entra.primeCode('c', { idToken: entra.mintIdToken({ tid: 't-eng', oid: 'oid-x', nonce: pending.nonce }) });
    await expect(svc.handleCallback({ code: 'c', state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-token-invalid' });
  });

  it('degrades a provider outage to oidc-provider-unavailable (never a raw error)', async () => {
    const { svc, entra } = makeService();
    const pending = svc.start().pending;
    entra.primeCode('c', { idToken: 'x' });
    entra.exchangeFails = true;
    await expect(svc.handleCallback({ code: 'c', state: pending.state, pending })).rejects.toMatchObject({ code: 'oidc-provider-unavailable' });
  });
});

describe('OidcService.start requires the OBO API scope (codex MED)', () => {
  afterEach(clearEnv);
  it('refuses start when AUTH_SSO_API_SCOPE is unset (no OBO-ready token possible)', () => {
    process.env.AUTH_SSO_ENABLED = 'true';
    process.env.AUTH_SSO_CLIENT_ID = CLIENT_ID;
    process.env.AUTH_SSO_AUTHORITY = 'https://login.microsoftonline.com/organizations';
    process.env.AUTH_SSO_REDIRECT_URI = 'https://app.example/cb';
    delete process.env.AUTH_SSO_API_SCOPE;
    const svc = new OidcService(new SsoConfigService(), {} as OidcIdentityMapper, new FakeEntra({ clientId: CLIENT_ID }));
    expect(() => svc.start()).toThrow(OidcError);
  });
});

/* ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * Decision D14 (2026-09-22): personal Microsoft SIGN-IN is removed — its own switch, OFF by default.
 *
 * §2 core 1 (authentication is a security-sensitive surface): these are the negative tests. Each proves a refusal
 * AND that nothing happened — no user, no identity link, no workspace — because a sign-in that "fails" after
 * provisioning a user is exactly the split-identity defect D14 exists to end.
 * ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */
describe('personal Microsoft sign-in is OFF unless explicitly enabled (decision D14)', () => {
  const keys = ['AUTH_PERSONAL_SIGNIN_ENABLED', 'AZURE_INTERACTIVE_ENABLED', 'AUTH_SSO_CLIENT_SECRET'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of keys) saved[k] = process.env[k]; });
  afterEach(() => {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clearEnv();
  });

  /** A mapper whose every provisioning path is a spy — the "no side effect" half of each assertion. */
  function spiedService() {
    const resolve = jest.fn(async (): Promise<MappedPrincipal> => ({ userId: 'u1', username: 'x', role: 'operator', orgId: 'o', jitProvisioned: true }));
    const resolvePersonal = jest.fn(async (): Promise<MappedPrincipal> => ({ userId: 'u-new', username: 'microsoft-x', role: 'operator', orgId: 'o-new', jitProvisioned: true }));
    const made = makeService({ mapper: { resolve, resolvePersonal } as Partial<OidcIdentityMapper> });
    return { ...made, resolve, resolvePersonal };
  }

  it('is off by default — no flag set means no personal sign-in', () => {
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    expect(new SsoConfigService().personalSignInEnabled()).toBe(false);
  });

  it('THE DECOUPLING: Connect Microsoft being on does NOT turn the sign-in on', () => {
    // Before D14 these were one flag, which is why the sign-in could not be removed without the connection.
    process.env.AZURE_INTERACTIVE_ENABLED = 'true';
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    expect(new SsoConfigService().personalSignInEnabled()).toBe(false);
  });

  it('only an explicit true turns it on — a typo or "yes" is off, never on', () => {
    for (const v of ['false', '0', '', 'yes', 'TRUE ', 'on']) {
      process.env.AUTH_PERSONAL_SIGNIN_ENABLED = v;
      expect(new SsoConfigService().personalSignInEnabled()).toBe(false);
    }
    process.env.AUTH_PERSONAL_SIGNIN_ENABLED = 'true';
    expect(new SsoConfigService().personalSignInEnabled()).toBe(true);
  });

  it('start(personal) is REFUSED while off, and hands out no pending state to redirect with', () => {
    process.env.AZURE_INTERACTIVE_ENABLED = 'true';
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { svc } = spiedService();
    let thrown: unknown;
    let result: unknown;
    try { result = svc.start(true); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(OidcError);
    expect((thrown as OidcError).code).toBe('oidc-disabled');
    expect(result).toBeUndefined(); // no authorize URL, no state, nothing to send the browser to Microsoft with
  });

  it('a personal CALLBACK is refused while off — and NO user, link or workspace is created', async () => {
    // The dangerous case: a return from Microsoft for a flow started before the switch went off (or forged). It must
    // not reach the mapper at all, because reaching it is what provisions the second user.
    process.env.AZURE_INTERACTIVE_ENABLED = 'true';
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { svc, resolve, resolvePersonal } = spiedService();
    const pending = { state: 's', nonce: 'n', pkceVerifier: 'v', createdAt: Date.now(), personal: true } as PendingOidcState;
    await expect(svc.handleCallback({ code: 'c', state: 's', pending })).rejects.toMatchObject({ code: 'oidc-disabled' });
    expect(resolvePersonal).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('the status route no longer offers the button while off', () => {
    process.env.AZURE_INTERACTIVE_ENABLED = 'true';
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { svc } = spiedService();
    expect(svc.personalSignInEnabled()).toBe(false);
  });

  it('the corporate SSO switch is a SEPARATE thing and is unaffected', () => {
    // makeService sets AUTH_SSO_ENABLED=true (the corporate, tenant-allow-listed flow). Removing the PERSONAL sign-in
    // must not silently change it — the two were never the same switch and D14 did not ask about the corporate one.
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { svc } = spiedService();
    expect(svc.enabled()).toBe(true);
    expect(svc.personalSignInEnabled()).toBe(false);
  });
});
