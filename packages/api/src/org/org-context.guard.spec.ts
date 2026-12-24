import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { OrgContextGuard } from './org-context.guard';

function ctxWith(session: Record<string, unknown> | undefined) {
  const req: Record<string, unknown> = { session };
  return {
    ctx: { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext,
    req,
  };
}

describe('OrgContextGuard (per-request active-org binding)', () => {
  it('resolves the OrgContext from the session and attaches it to the request', async () => {
    const orgs = { resolveContext: jest.fn().mockResolvedValue({ userId: 'u1', orgId: 'oeng', role: 'operator', subtreeIds: ['oeng'] }) };
    const guard = new OrgContextGuard(orgs as never);
    const { ctx, req } = ctxWith({ userId: 'u1', activeOrgId: 'oeng' });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(orgs.resolveContext).toHaveBeenCalledWith('u1', 'oeng'); // re-resolved per request
    expect(req.orgContext).toMatchObject({ orgId: 'oeng', role: 'operator' });
  });

  it('no activeOrgId in session → auto-selects the user\'s default org + remembers it (codex BLOCKER-1)', async () => {
    const orgs = {
      defaultOrgIdFor: jest.fn().mockResolvedValue('odefault'),
      resolveContext: jest.fn().mockResolvedValue({ userId: 'u1', orgId: 'odefault', role: 'org-admin', subtreeIds: ['odefault'] }),
    };
    const { ctx, req } = ctxWith({ userId: 'u1' }); // no activeOrgId
    await expect(new OrgContextGuard(orgs as never).canActivate(ctx)).resolves.toBe(true);
    expect(orgs.defaultOrgIdFor).toHaveBeenCalledWith('u1');
    expect(orgs.resolveContext).toHaveBeenCalledWith('u1', 'odefault');
    expect((req.session as Record<string, unknown>).activeOrgId).toBe('odefault'); // remembered for next request
  });

  it('an auto-selected default that FAILS to resolve is NOT persisted (no sticky bad default, codex minor)', async () => {
    const orgs = {
      defaultOrgIdFor: jest.fn().mockResolvedValue('obad'),
      resolveContext: jest.fn().mockRejectedValue(new ForbiddenException('suspended')),
    };
    const { ctx, req } = ctxWith({ userId: 'u1' });
    await expect(new OrgContextGuard(orgs as never).canActivate(ctx)).rejects.toBeInstanceOf(ForbiddenException);
    expect((req.session as Record<string, unknown>).activeOrgId).toBeUndefined(); // never persisted the bad default
  });

  it('no authenticated user → 401 (defensive; SessionAuthGuard precedes)', async () => {
    const orgs = { resolveContext: jest.fn() };
    const { ctx } = ctxWith({});
    await expect(new OrgContextGuard(orgs as never).canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(orgs.resolveContext).not.toHaveBeenCalled();
  });

  it('propagates resolveContext failure (non-member/suspended) — fails closed, nothing attached', async () => {
    const orgs = { resolveContext: jest.fn().mockRejectedValue(new ForbiddenException('not a member')) };
    const { ctx, req } = ctxWith({ userId: 'u1', activeOrgId: 'oother' });
    await expect(new OrgContextGuard(orgs as never).canActivate(ctx)).rejects.toBeInstanceOf(ForbiddenException);
    expect(req.orgContext).toBeUndefined();
  });

  // ── gateway coexistence (design/ARCH-GATEWAY-KEYCLOAK.md §2.2) ────────────────────────────────────────────
  function ctxWithGateway(gatewayContext: Record<string, unknown>, ip = '10.0.0.1') {
    const req: Record<string, unknown> = { gatewayContext, ip, session: undefined };
    return {
      ctx: { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext,
      req,
    };
  }

  it('gateway context: RE-resolves {userId, orgId} against the api registry (never trusts the claim blindly)', async () => {
    const orgs = { resolveContext: jest.fn().mockResolvedValue({ userId: 'u1', orgId: 'oaaa', role: 'operator', subtreeIds: ['oaaa'], ipAllowlist: [] }) };
    const { ctx, req } = ctxWithGateway({ userId: 'u1', orgId: 'oaaa', role: 'org-admin' });
    await expect(new OrgContextGuard(orgs as never).canActivate(ctx)).resolves.toBe(true);
    expect(orgs.resolveContext).toHaveBeenCalledWith('u1', 'oaaa');
    // the ATTACHED context is the api's own resolution — a stale gateway role claim never wins
    expect(req.orgContext).toMatchObject({ role: 'operator' });
  });

  it('gateway context: a claim the registry refuses (revoked membership) fails closed — no session fallback', async () => {
    const orgs = { resolveContext: jest.fn().mockRejectedValue(new ForbiddenException('not a member')) };
    const { ctx, req } = ctxWithGateway({ userId: 'u1', orgId: 'oforeign' });
    await expect(new OrgContextGuard(orgs as never).canActivate(ctx)).rejects.toBeInstanceOf(ForbiddenException);
    expect(req.orgContext).toBeUndefined();
  });

  it('gateway context: the per-org IP allowlist still binds (denied IP → 403)', async () => {
    const orgs = { resolveContext: jest.fn().mockResolvedValue({ userId: 'u1', orgId: 'oaaa', role: 'operator', subtreeIds: ['oaaa'], ipAllowlist: ['203.0.113.0/24'] }) };
    const { ctx } = ctxWithGateway({ userId: 'u1', orgId: 'oaaa' }, '198.51.100.7');
    await expect(new OrgContextGuard(orgs as never).canActivate(ctx)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
