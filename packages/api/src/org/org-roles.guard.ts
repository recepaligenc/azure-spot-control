import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { OrgBoundRequest } from './org-context.guard';

export const ORG_ROLES_KEY = 'orgRoles';

/**
 * Authorize a TENANT route by the caller's role IN THE ACTIVE ORG (`req.orgContext.role`) — NOT the legacy
 * single-tenant `session.role` (codex BLOCKER: the two must not be confused during coexistence). Use on tenant
 * routes instead of the legacy `@Roles`. Runs AFTER OrgContextGuard (which sets orgContext).
 */
export const OrgRoles = (...roles: string[]) => SetMetadata(ORG_ROLES_KEY, roles);

@Injectable()
export class OrgRolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[] | undefined>(ORG_ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!required || required.length === 0) return true; // no @OrgRoles → any org member
    const orgContext = ctx.switchToHttp().getRequest<OrgBoundRequest>().orgContext;
    if (!orgContext) {
      // fail closed: an @OrgRoles route MUST run behind OrgContextGuard
      throw new ForbiddenException('org role required but no org context bound');
    }
    if (!required.includes(orgContext.role)) {
      throw new ForbiddenException(`requires org role: ${required.join(' or ')}`);
    }
    return true;
  }
}
