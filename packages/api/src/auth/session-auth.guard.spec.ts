import { ExecutionContext, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SessionAuthGuard } from './session-auth.guard';

function ctx(session: Record<string, unknown> | undefined): ExecutionContext {
  const req = { session }; // stable per context — the guard may stamp request-scoped auth bindings on it
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => undefined,
    getClass: () => undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

function guard(opts: { isPublic?: boolean; findUnique: jest.Mock }) {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(opts.isPublic ?? false) } as unknown as Reflector;
  const users = { findById: opts.findUnique }; // UserStore.findById replaces prisma.user.findUnique
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new SessionAuthGuard(reflector, users as any);
}

const session = () => ({ userId: 'u1', role: 'operator', createdAt: Date.now(), destroy: (cb: () => void) => cb() });

describe('SessionAuthGuard', () => {
  it('@Public route → allowed without a session', async () => {
    const g = guard({ isPublic: true, findUnique: jest.fn() });
    expect(await g.canActivate(ctx(undefined))).toBe(true);
  });

  it('no session → 401', async () => {
    const g = guard({ findUnique: jest.fn() });
    await expect(g.canActivate(ctx({}))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('valid user → allowed, and the session role is refreshed from the DB (live role)', async () => {
    const s = { ...session(), role: 'operator' };
    const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'admin' }) }); // promoted in DB
    expect(await g.canActivate(ctx(s))).toBe(true);
    expect(s.role).toBe('admin'); // refreshed, so RolesGuard sees the live role
  });

  it('deleted user (DB returns null) → 401, session destroyed', async () => {
    const destroy = jest.fn((cb: () => void) => cb());
    const g = guard({ findUnique: jest.fn().mockResolvedValue(null) });
    await expect(g.canActivate(ctx({ ...session(), destroy }))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(destroy).toHaveBeenCalled();
  });

  it('DB unreachable → FAIL CLOSED with a clean 503, NOT a raw 500', async () => {
    const g = guard({ findUnique: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) });
    await expect(g.canActivate(ctx(session()))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  describe('2FA gate (REQUIRE_2FA)', () => {
    afterEach(() => delete process.env.REQUIRE_2FA);
    it('with 2FA ON, a session WITHOUT twoFactorVerifiedAt is rejected (a pre-2FA session can\'t bypass)', async () => {
      process.env.REQUIRE_2FA = 'true';
      const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'operator' }) });
      await expect(g.canActivate(ctx(session()))).rejects.toBeInstanceOf(UnauthorizedException);
    });
    it('with 2FA ON, a session WITH twoFactorVerifiedAt passes', async () => {
      process.env.REQUIRE_2FA = 'true';
      const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'operator' }) });
      expect(await g.canActivate(ctx({ ...session(), twoFactorVerifiedAt: Date.now() }))).toBe(true);
    });
    it('with 2FA OFF, a single-factor session passes', async () => {
      const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'operator' }) });
      expect(await g.canActivate(ctx(session()))).toBe(true);
    });
  });
});

// ── gateway coexistence (design/ARCH-GATEWAY-KEYCLOAK.md §3.3) ──────────────────────────────────────────────
function gwGuard(opts: { verify: jest.Mock; findUnique?: jest.Mock }) {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
  const users = { findById: opts.findUnique ?? jest.fn() };
  const gw = { verify: opts.verify };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new SessionAuthGuard(reflector, users as any, gw as any);
}

describe('SessionAuthGuard — gateway context path', () => {
  it('a VALID gateway context authenticates and BINDS the DB-resolved role to the request (codex authz fix)', async () => {
    // superseded contract: the lookup is now REQUIRED — the platform role must come from the gateway
    // identity's CURRENT DB record, never from a co-present legacy session cookie.
    const findUnique = jest.fn().mockResolvedValue({ role: 'admin' });
    const g = gwGuard({ verify: jest.fn().mockResolvedValue({ userId: 'u1', authStrength: 'pwd+2fa' }), findUnique });
    const c = ctx(undefined);
    expect(await g.canActivate(c)).toBe(true);
    expect(findUnique).toHaveBeenCalledWith('u1');
    const req = (c as unknown as { switchToHttp: () => { getRequest: () => Record<string, unknown> } }).switchToHttp().getRequest();
    expect(req.gatewayPrincipal).toBe(true);
    expect(req.authRole).toBe('admin');
  });

  it('a gateway principal with NO local user (or a DB error) gets a NULL role — fail closed for role gates', async () => {
    const g = gwGuard({ verify: jest.fn().mockResolvedValue({ userId: 'u1', authStrength: 'pwd+2fa' }), findUnique: jest.fn().mockResolvedValue(null) });
    const c = ctx(undefined);
    expect(await g.canActivate(c)).toBe(true); // authenticated — but with no global role
    const req = (c as unknown as { switchToHttp: () => { getRequest: () => Record<string, unknown> } }).switchToHttp().getRequest();
    expect(req.authRole).toBeNull();
  });

  it('an INVALID context header fails closed (verify throws) — never falls through to session auth', async () => {
    const g = gwGuard({ verify: jest.fn().mockRejectedValue(new UnauthorizedException('gateway context invalid')) });
    await expect(g.canActivate(ctx({ userId: 'u1' }))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('REQUIRE_2FA=true refuses a password-only gateway principal (§4a defense-in-depth)', async () => {
    process.env.REQUIRE_2FA = 'true';
    try {
      const g = gwGuard({ verify: jest.fn().mockResolvedValue({ userId: 'u1', authStrength: 'pwd' }) });
      await expect(g.canActivate(ctx(undefined))).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      delete process.env.REQUIRE_2FA;
    }
  });

  it('NO header (verify → null) → the DB-backed session path still runs unchanged', async () => {
    const g = gwGuard({
      verify: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue({ role: 'operator' }),
    });
    expect(await g.canActivate(ctx(session()))).toBe(true);
  });
});

/* ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * Decision D14 (2026-09-22) — a session issued by the personal Microsoft sign-in ends when that sign-in is off.
 * §2 core 1: authentication. Each case proves the refusal AND that the session was destroyed (the side effect that
 * matters here is the session staying alive), and that no OTHER kind of session is touched.
 * ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */
describe('SessionAuthGuard — sessions of a sign-in method that has been turned off (D14)', () => {
  const saved = process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
  afterEach(() => { if (saved === undefined) delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED; else process.env.AUTH_PERSONAL_SIGNIN_ENABLED = saved; });

  it('a personal-Microsoft session is REFUSED and destroyed while that sign-in is off', async () => {
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const destroy = jest.fn((cb: () => void) => cb());
    const findUnique = jest.fn().mockResolvedValue({ role: 'operator' });
    const g = guard({ findUnique });
    await expect(g.canActivate(ctx({ ...session(), authSource: 'personal-microsoft', destroy }))).rejects.toThrow(/turned off/i);
    expect(destroy).toHaveBeenCalled();
    // Refused BEFORE the user lookup — a session that should not exist does not get to touch the DB.
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('a PASSWORD session is untouched by the switch — the fix must not cut off the other sign-in methods', async () => {
    // Review of the first draft of D14 found exactly this: gating at the gateway ended every API-issued session.
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'operator' }) });
    expect(await g.canActivate(ctx({ ...session(), authSource: 'password' }))).toBe(true);
  });

  it('a corporate Microsoft app session is permanently refused', async () => {
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'operator' }) });
    await expect(g.canActivate(ctx({ ...session(), authSource: 'corporate-oidc' }))).rejects.toThrow(/turned off/);
  });

  it('an old environment flag cannot reactivate Microsoft app sessions', async () => {
    process.env.AUTH_PERSONAL_SIGNIN_ENABLED = 'true';
    const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'operator' }) });
    await expect(g.canActivate(ctx({ ...session(), authSource: 'personal-microsoft' }))).rejects.toThrow(/turned off/);
  });

  it('a session with NO recorded source (issued before D14) is not refused on that basis alone', async () => {
    // Stated rather than hidden: such a session cannot be told apart from a password one, so refusing it would log
    // out every pre-existing session. It still dies by the existing rules — its user deleted, or its absolute
    // lifetime spent. On this deployment the one personal-Microsoft user is being deleted, which ends its session.
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const g = guard({ findUnique: jest.fn().mockResolvedValue({ role: 'operator' }) });
    expect(await g.canActivate(ctx({ ...session() }))).toBe(true);
    const gone = guard({ findUnique: jest.fn().mockResolvedValue(null) });
    await expect(gone.canActivate(ctx({ ...session() }))).rejects.toThrow(/no longer exists/i);
  });
});

describe('SessionAuthGuard — a disabled personal session riding along with a gateway login (D14, review rounds 2–4)', () => {
  const saved = process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
  afterEach(() => { if (saved === undefined) delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED; else process.env.AUTH_PERSONAL_SIGNIN_ENABLED = saved; });
  const gwOk = () => gwGuard({
    verify: jest.fn().mockResolvedValue({ userId: 'gw-user', authStrength: 'pwd+2fa' }),
    findUnique: jest.fn().mockResolvedValue({ role: 'operator', username: 'gateway-person' }),
  });

  /**
   * A session double that behaves like REAL express-session where it matters here: `destroy` DELETES `req.session`,
   * `regenerate` REPLACES it with a fresh one under a NEW id. It also counts both, because the contract on the
   * gateway path is now that NEITHER happens.
   *
   * History, because it explains the contract: draft 1 called destroy() here — real express-session deletes
   * `req.session` synchronously, so the next handler crashed (F8) while a kinder double kept the tests green. Draft 2
   * called regenerate() — two concurrent requests each rotated the id to a DIFFERENT value, so Connect Microsoft's
   * return stopped matching its start (F9). Any write to the session on this path races. So it is not written.
   */
  function realisticCtx(initial: Record<string, unknown>) {
    const req: Record<string, unknown> = {};
    const calls = { destroy: 0, regenerate: 0 };
    let ids = 0;
    const make = (data: Record<string, unknown>) => ({
      id: `sid-${++ids}`,
      ...data,
      destroy(cb: (e?: unknown) => void) { calls.destroy++; delete req.session; cb(); },
      regenerate(cb: (e?: unknown) => void) { calls.regenerate++; req.session = make({}); cb(); },
    });
    req.session = make(initial);
    const c = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => undefined, getClass: () => undefined } as never;
    return { c, req, calls };
  }

  it('the co-present personal session is LEFT UNTOUCHED — inert, not rotated, not destroyed', async () => {
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { c, req, calls } = realisticCtx({ userId: 'old-personal', authSource: 'personal-microsoft', createdAt: Date.now() });
    const before = req.session;
    expect(await gwOk().canActivate(c)).toBe(true);
    expect(req.session).toBe(before);
    expect(calls).toEqual({ destroy: 0, regenerate: 0 });
  });

  it('F9: TWO CONCURRENT requests on the same stale session never rotate it — the id Connect Microsoft bound stays valid', async () => {
    // The race the reviewer reproduced with real express-session: two in-flight requests each regenerated the same
    // session to a different id, so the browser returned from Microsoft with an id the start never bound.
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const shared = realisticCtx({ userId: 'old-personal', authSource: 'personal-microsoft', createdAt: Date.now() });
    const idBefore = (shared.req.session as { id: string }).id;
    const g = gwOk();
    await Promise.all([g.canActivate(shared.c), g.canActivate(shared.c), g.canActivate(shared.c)]);
    expect(shared.calls).toEqual({ destroy: 0, regenerate: 0 });
    expect((shared.req.session as { id: string }).id).toBe(idBefore);
  });

  it('F8 stays closed: downstream handlers can still write to the session', async () => {
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { c, req } = realisticCtx({ userId: 'old-personal', authSource: 'personal-microsoft', createdAt: Date.now() });
    await gwOk().canActivate(c);
    const sess = req.session as Record<string, unknown>;
    expect(() => { sess.azureInteractiveBrowser = true; sess.activeOrgId = 'o1'; }).not.toThrow();
  });

  it('identity comes from the GATEWAY person — role AND name — never from the co-present cookie', async () => {
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { c, req } = realisticCtx({ userId: 'old-personal', username: 'microsoft-stale', role: 'admin', authSource: 'personal-microsoft', createdAt: Date.now() });
    await gwOk().canActivate(c);
    expect(req.gatewayPrincipal).toBe(true);
    expect(req.authRole).toBe('operator');         // the gateway person's role, not the cookie's 'admin'
    expect(req.authUsername).toBe('gateway-person'); // the gateway person's name, not 'microsoft-stale'
  });

  it('the moment the stale cookie is used ALONE, the plain path refuses it and destroys it', async () => {
    delete process.env.AUTH_PERSONAL_SIGNIN_ENABLED;
    const { c, req, calls } = realisticCtx({ userId: 'p', authSource: 'personal-microsoft', createdAt: Date.now() });
    await expect(guard({ findUnique: jest.fn() }).canActivate(c)).rejects.toThrow(/turned off/i);
    expect(req.session).toBeUndefined();
    expect(calls.destroy).toBe(1); // destroy is right HERE: the request ends with the 401, nothing runs after it
  });
});
