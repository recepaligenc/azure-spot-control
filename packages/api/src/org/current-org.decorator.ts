import { createParamDecorator, ExecutionContext, InternalServerErrorException } from '@nestjs/common';
import type { OrgContext } from './org.service';
import type { OrgBoundRequest } from './org-context.guard';

/**
 * Injects the resolved per-request OrgContext (active org + role + subtree). Requires OrgContextGuard to have
 * run first (it sets req.orgContext); throws loudly otherwise so a route can never act tenant-data-wide without
 * a bound org. Services then scope via `orgStore.for(ctx.orgId)` — the only way to reach tenant collections.
 */
export const CurrentOrg = createParamDecorator((_data: unknown, ctx: ExecutionContext): OrgContext => {
  const req = ctx.switchToHttp().getRequest<OrgBoundRequest>();
  if (!req.orgContext) {
    // a wiring bug (guard not applied) — fail closed with a typed error, never act tenant-wide
    throw new InternalServerErrorException('@CurrentOrg() used without OrgContextGuard — no org bound to the request');
  }
  return req.orgContext;
});
