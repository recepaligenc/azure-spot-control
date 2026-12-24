import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from './roles.guard';

const ctxFor = (req: Record<string, unknown>, required: string[] | undefined = ['admin']) => {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(required) } as unknown as Reflector;
  const guard = new RolesGuard(reflector);
  const ctx = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => req }),
  } as never;
  return () => guard.canActivate(ctx);
};

describe('RolesGuard — the role binds to the mode that AUTHENTICATED the request (codex authz fix)', () => {
  it('a session principal authorizes from session.role', () => {
    expect(ctxFor({ session: { role: 'admin' } })()).toBe(true);
    expect(ctxFor({ session: { role: 'finops' } })).toThrow(ForbiddenException);
  });

  it('a GATEWAY principal authorizes ONLY from the DB-resolved authRole — a stale admin cookie is ignored', () => {
    // demoted gateway principal + co-present legacy admin cookie → DENIED (the old bypass)
    expect(ctxFor({ gatewayPrincipal: true, authRole: 'user', session: { role: 'admin' } })).toThrow(ForbiddenException);
    expect(ctxFor({ gatewayPrincipal: true, authRole: null, session: { role: 'admin' } })).toThrow(ForbiddenException);
    // gateway-only platform admin (no cookie at all) → ALLOWED
    expect(ctxFor({ gatewayPrincipal: true, authRole: 'admin' })()).toBe(true);
  });

  it('no required roles → unrestricted beyond authentication', () => {
    expect(ctxFor({ session: {} }, [])()).toBe(true);
  });
});

// the /auth/me contract test lives here with the role-binding suite: both surfaces expose the SAME truth
import { AuthController } from './auth.controller';

describe('/auth/me — the GLOBAL platform role in BOTH auth modes (platform-admin nav source)', () => {
  const ctrl = Object.create(AuthController.prototype) as AuthController;

  it('session mode: username + session role (users.role snapshot, guard-refreshed)', () => {
    expect(ctrl.me({ session: { username: 'admin', role: 'admin' } } as never)).toEqual({ username: 'admin', role: 'admin' });
  });

  it('gateway mode: identity from the verified context, role from the guard-stamped DB binding', () => {
    const req = { session: {}, gatewayPrincipal: true, authRole: 'admin', gatewayContext: { username: 'ali', userId: 'u1' } };
    expect(ctrl.me(req as never)).toEqual({ username: 'ali', role: 'admin' });
  });

  it('gateway principal with NO local user → role undefined (no platform nav, fail-safe)', () => {
    const req = { session: {}, gatewayPrincipal: true, authRole: null, gatewayContext: { userId: 'u9' } };
    expect(ctrl.me(req as never)).toEqual({ username: 'u9', role: undefined });
  });
});
