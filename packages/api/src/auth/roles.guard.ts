import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ROLES_KEY } from './roles.decorator';

/**
 * Server-side role authorization. Runs after SessionAuthGuard, so the session
 * (and its role) is already present. A route with no @Roles() is unrestricted
 * beyond authentication; a route with @Roles('admin','finops') rejects every
 * other role with 403 — no mutation, no data leak (global §5.2 / §5.5).
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const req = ctx.switchToHttp().getRequest<Request & { gatewayPrincipal?: boolean; authRole?: string | null }>();
    // The role must come from the mode that AUTHENTICATED this request (codex): a gateway principal's
    // role is the DB-resolved binding stamped by SessionAuthGuard — never a co-present legacy cookie's
    // stale session.role (and vice versa). No cross-mode fallback.
    const role = req.gatewayPrincipal ? req.authRole : req.session?.role;
    if (!role || !required.includes(role)) {
      throw new ForbiddenException('Insufficient role');
    }
    return true;
  }
}
