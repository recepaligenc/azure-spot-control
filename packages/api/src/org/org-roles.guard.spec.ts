import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { OrgRolesGuard } from './org-roles.guard';

function ctxWith(required: string[] | undefined, orgContext: { role: string } | undefined) {
  const reflector = { getAllAndOverride: () => required } as unknown as Reflector;
  const ctx = {
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({ getRequest: () => ({ orgContext }) }),
  } as unknown as ExecutionContext;
  return { guard: new OrgRolesGuard(reflector), ctx };
}

describe('OrgRolesGuard (authorizes by ACTIVE-ORG role, not legacy session.role)', () => {
  it('no @OrgRoles → any org member passes', () => {
    const { guard, ctx } = ctxWith(undefined, { role: 'auditor' });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('passes when the active-org role matches', () => {
    const { guard, ctx } = ctxWith(['org-admin', 'finops'], { role: 'finops' });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('REJECTS when the active-org role does not match (even if the user is admin in another org)', () => {
    const { guard, ctx } = ctxWith(['org-admin'], { role: 'operator' });
    expect(() => guard.canActivate(ctx)).toThrow(ForbiddenException);
  });

  it('fails closed when @OrgRoles is set but no org context is bound', () => {
    const { guard, ctx } = ctxWith(['org-admin'], undefined);
    expect(() => guard.canActivate(ctx)).toThrow(ForbiddenException);
  });
});
