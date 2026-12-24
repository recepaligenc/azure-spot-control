import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { OrgService, type OrgContext } from './org.service';
import { ipAllowed } from '../auth/ip-allowlist';

// The request shape once authenticated + org-bound.
export interface OrgBoundRequest extends Request {
  session: Request['session'] & { userId?: string; activeOrgId?: string };
  orgContext?: OrgContext;
}

/**
 * Binds the per-request OrgContext (active org + role + subtree) from the session, RE-RESOLVED every request
 * (§7) so a removed member / changed role / suspended org takes effect at once. Fails closed: an authenticated
 * user with no/invalid active org is refused (403/404 from resolveContext). Runs AFTER SessionAuthGuard.
 * Tenant-data routes use this; the single-tenant Postgres routes don't (both coexist until cut-over, §9.1).
 */
@Injectable()
export class OrgContextGuard implements CanActivate {
  constructor(private readonly orgs: OrgService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<OrgBoundRequest>();

    // Gateway coexistence (§2.2): the gateway resolved {userId, orgId} and signed them; the api RE-CHECKS the
    // membership/suspension/allowlist against ITS OWN registry read (defense-in-depth — a stale/foreign claim
    // fails closed here even if the gateway were compromised). No session is read or written on this path.
    const gw = (req as OrgBoundRequest & { gatewayContext?: { userId: string; orgId: string } }).gatewayContext;
    if (gw) {
      const orgContext = await this.orgs.resolveContext(gw.userId, gw.orgId);
      if (!ipAllowed(req.ip ?? '', orgContext.ipAllowlist)) {
        throw new ForbiddenException('access from this IP is not allowed for this organization');
      }
      req.orgContext = orgContext;
      return true;
    }

    const userId = req.session?.userId;
    if (!userId) throw new UnauthorizedException(); // not authenticated — SessionAuthGuard should precede, defensive
    let activeOrgId = req.session?.activeOrgId;
    let autoSelected: string | undefined;
    if (!activeOrgId) {
      // no active org chosen yet (e.g. just logged in) → auto-select the user's default org so tenant routes
      // aren't 403-trapped after login (codex BLOCKER-1). An explicit POST /orgs/active overrides it.
      activeOrgId = (await this.orgs.defaultOrgIdFor(userId)) ?? undefined;
      autoSelected = activeOrgId;
    }
    // resolveContext throws 403 (non-member / suspended / none) or 404 (missing org) — never an unscoped context.
    const orgContext = await this.orgs.resolveContext(userId, activeOrgId);
    // Per-org IP allowlist (§5): a non-empty list refuses a request from a disallowed IP. req.ip is the trusted
    // client IP ('trust proxy' is set in app.setup). Empty list = unrestricted. Fails closed on a bad IP.
    if (!ipAllowed(req.ip ?? '', orgContext.ipAllowlist)) {
      throw new ForbiddenException('access from this IP is not allowed for this organization');
    }
    req.orgContext = orgContext;
    // Persist the auto-selected org ONLY after it resolved cleanly — a suspended/bad default never gets sticky (codex).
    if (autoSelected && req.session) req.session.activeOrgId = autoSelected;
    return true;
  }
}
