import { CanActivate, ExecutionContext, Injectable, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from './public.decorator';
import { UserStore } from '../users/user-store.service';
import { GatewayContextService, type GatewayBoundRequest } from './gateway-context.service';

/** Absolute session lifetime regardless of activity (idle handled by rolling cookie). */
const ABSOLUTE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly users: UserStore,
    @Optional() private readonly gatewayContext?: GatewayContextService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest<Request>();

    // Gateway coexistence (design/ARCH-GATEWAY-KEYCLOAK.md §3.3): a VALID signed InternalContextV1 IS the
    // authentication — the gateway already verified the Keycloak login and re-resolved the org live. An
    // INVALID/refused context header throws 401 inside verify() (fail closed — a forged header never falls
    // through to session auth). No header at all → the DB-backed session path below runs unchanged.
    if (this.gatewayContext) {
      const gw = await this.gatewayContext.verify(req as GatewayBoundRequest);
      if (gw) {
        // §4a defense-in-depth: the deployment 2FA policy binds gateway principals too.
        if (process.env.REQUIRE_2FA === 'true' && gw.authStrength !== 'pwd+2fa') {
          throw new UnauthorizedException('Two-factor authentication required — please sign in again');
        }
        // PLATFORM-role binding (codex): the gateway proves IDENTITY; the GLOBAL role must be re-resolved
        // from the DB for THAT identity — never inherited from an unrelated co-present legacy session
        // cookie (a demoted gateway principal + stale admin cookie must not reach platform routes, and a
        // gateway-only platform admin must not be denied). RolesGuard reads this request-scoped binding.
        let platformUser: { role: string; username?: string } | null = null;
        try {
          platformUser = await this.users.findById(gw.userId);
        } catch {
          platformUser = null; // DB unreachable → no global role (fail closed for role-gated routes)
        }
        const r = req as Request & { gatewayPrincipal?: boolean; authRole?: string | null; authUsername?: string | null };
        r.gatewayPrincipal = true;
        r.authRole = platformUser?.role ?? null;
        // The gateway person's NAME, from the same record — for handlers that label an audit row with a username. The
        // signed context carries no username, and falling back to `req.session.username` names whoever owns a
        // co-present API cookie instead (review of decision D14, round 4).
        r.authUsername = platformUser?.username ?? null;
        // configureApp does not load or roll legacy API sessions on the signed gateway lane.
        // Identity, role, organization and cloud callback binding derive only from the gateway principal.
        return true;
      }
    }
    if (!req.session?.userId) {
      throw new UnauthorizedException('Authentication required');
    }
    // When 2FA is required, a session must have COMPLETED it (codex). This invalidates single-factor sessions
    // that pre-date enabling 2FA — they re-login and get challenged, rather than bypassing it until expiry.
    if (process.env.REQUIRE_2FA === 'true' && !req.session.twoFactorVerifiedAt) {
      req.session.destroy(() => undefined);
      throw new UnauthorizedException('Two-factor authentication required — please sign in again');
    }
    if (!Number.isFinite(req.session.createdAt) || Date.now() - req.session.createdAt! >= ABSOLUTE_LIFETIME_MS || req.session.createdAt! > Date.now() + 60_000) {
      req.session.destroy(() => undefined);
      throw new UnauthorizedException('Session expired');
    }
    // Old Entra application sessions are tombstones; flags cannot reactivate a retired login method.
    if (req.session.authSource === 'personal-microsoft' || req.session.authSource === 'corporate-oidc') {
      req.session.destroy(() => undefined);
      throw new UnauthorizedException('Microsoft sign-in has been turned off — please sign in again');
    }

    // DB is the source of truth, NOT the login-time snapshot. A removed user's
    // session is dead immediately, and a role change (demotion) takes effect on
    // the EXISTING session this request — never trust the cached session.role for
    // authorization. (One indexed lookup per authenticated request; fine for this
    // single-operator control plane. Closes the "demoted/deleted user keeps power
    // until cookie expiry" gap.)
    let user: { role: string } | null;
    try {
      user = await this.users.findById(req.session.userId);
    } catch {
      // DB unreachable → we can't re-verify the session. FAIL CLOSED (deny), but with
      // an honest, clean signal (transient, retryable) — never a raw 500 stack.
      throw new ServiceUnavailableException('Could not verify session — try again');
    }
    if (!user) {
      req.session.destroy(() => undefined);
      throw new UnauthorizedException('Account no longer exists');
    }
    if (req.session.role !== user.role) req.session.role = user.role; // refresh for RolesGuard
    return true;
  }
}
