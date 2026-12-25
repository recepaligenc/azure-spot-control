import { Controller, Get, HttpException, HttpStatus, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { SsoStatusV1 } from '@idlezero/contracts';
import { Public } from '../public.decorator';
import { LoginRateLimiter } from '../login-rate-limiter.service';
import { OidcService, type OidcCallbackResult } from './oidc.service';
import { OidcError, type OidcErrorCode } from './oidc-provider.port';
import { OboService } from '../obo/obo.service';
import { DelegatedTokenCache } from '../obo/delegated-token-cache.service';

/**
 * The Entra SSO edge (AUTH-ARCHITECTURE §3b, §4.3, W3). Two @Public() routes (no session yet) — rate-limited like
 * /auth/login (§3b: "rate-limited like /auth/login") — plus a public status probe for the SPA button:
 *
 *   GET /auth/oidc/status   — is SSO enabled? (renders/hides the "Sign in with Microsoft" button)
 *   GET /auth/oidc/start    — mint state+nonce+PKCE, redirect to Entra /authorize
 *   GET /auth/oidc/callback — validate + exchange + map identity, then issue the SAME session local login issues
 *
 * On success the callback issues a session EXACTLY like local login (auth.controller.ts:75-82): regenerate the id
 * (anti-fixation, T11), set userId/username/role, and mark MFA only when the verified token proves it.
 * It also sets the active org resolved by the identity mapper. From
 * there P-APP-RBAC (OrgContextGuard/OrgRolesGuard) is identical to local. On ANY failure NO session is issued and
 * the browser is redirected to a clean login page with an error code (no token/PII in the URL, §5.3/§5.4).
 *
 * These are GET routes and thus CSRF-exempt by method (safe-method); the anti-forgery guarantee is the OIDC `state`
 * (a per-request single-use value bound to the pre-auth session), which is the OAuth-native CSRF defense (T5).
 */
@Controller('auth/oidc')
export class OidcController {
  constructor(
    private readonly oidc: OidcService,
    private readonly limiter: LoginRateLimiter,
    // W4 OBO: the service (enabled flag) + the session-bound subject-token cache. The callback captures the SSO
    // backend-API access token into the cache (when OBO is on) so a later interactive start/stop can exchange it for
    // a delegated ARM token (§3d/§4.4). Never persisted, never returned to the browser.
    private readonly obo: OboService,
    private readonly oboCache: DelegatedTokenCache,
  ) {}

  /** Public probe — the SPA reads this to decide whether to offer SSO. No session, no side effect. */
  @Public()
  @Get('status')
  status(): SsoStatusV1 {
    // `personalEnabled` is what renders the "Sign in with Microsoft" button. It follows the SIGN-IN switch, not the
    // Connect-Microsoft one — the two were one flag until decision D14 (2026-09-22) split them.
    return { v: 1, enabled: this.oidc.enabled(), ...(this.oidc.personalSignInEnabled() ? { personalEnabled: true } : {}) };
  }

  /**
   * Begin SSO: mint the anti-forgery state, bind it to the pre-auth session, redirect to Entra /authorize. Per-IP
   * rate-limited (same limiter as login) to bound abuse. 404-equivalent (disabled → 404) when SSO is off, so the
   * surface simply doesn't exist for a local-only deployment.
   */
  @Public()
  @Get('start')
  start(@Req() req: Request, @Res() res: Response, @Query('profile') profile?: string): void {
    const key = `oidc:${req.ip ?? 'unknown'}`;
    const rl = this.limiter.check(key);
    if (!rl.allowed) {
      throw new HttpException({ message: 'Too many attempts, try again later', retryAfterSec: rl.retryAfterSec }, HttpStatus.TOO_MANY_REQUESTS);
    }
    this.limiter.fail(key); // each start counts toward the per-IP cap (mirrors register)

    let result;
    try {
      result = this.oidc.start(profile === 'personal');
    } catch (err) {
      if (err instanceof OidcError && err.code === 'oidc-disabled') {
        throw new HttpException('SSO is not enabled', HttpStatus.NOT_FOUND);
      }
      throw err;
    }
    // Bind the transient state to THIS pre-auth session (saveUninitialized=false → this write persists it + sets the
    // cookie). The PKCE verifier never leaves the server (§4.3).
    req.session.pendingOidc = result.pending;
    res.redirect(result.authorizeUrl);
  }

  /**
   * Entra redirects here with `code` + `state`. Validate everything, map the identity, and on success issue the
   * session. On ANY OidcError we clear the pending state (single-use) and redirect to a clean login page with a
   * safe error code — never a 5xx stack, never a token/PII in the URL.
   */
  @Public()
  @Get('callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Validate the operator-owned destination before consuming a code or establishing a session.
    this.spaRedirect('/');
    const key = `oidc:${req.ip ?? 'unknown'}`;
    const rl = this.limiter.check(key);
    if (!rl.allowed) {
      throw new HttpException({ message: 'Too many attempts, try again later', retryAfterSec: rl.retryAfterSec }, HttpStatus.TOO_MANY_REQUESTS);
    }

    const pending = req.session.pendingOidc;
    // The pending state is SINGLE-USE regardless of outcome — clear it before doing work so a replay of the same
    // callback (same state) cannot re-run the exchange (defence in depth alongside Entra's single-use code, T5).
    delete req.session.pendingOidc;
    await this.saveSession(req); // persist the clear so a concurrent replay sees no pending state

    let result: OidcCallbackResult;
    try {
      result = await this.oidc.handleCallback({ code, state, pending });
    } catch (err) {
      if (err instanceof OidcError) {
        this.limiter.fail(key); // a failed SSO attempt counts toward the per-IP brute-force limit
        return this.redirectError(res, err.code);
      }
      throw err; // an unexpected non-OidcError — let the global filter handle it (no session issued)
    }
    const { principal } = result;

    // SUCCESS — issue the SAME session local login issues: regenerate the id (anti-fixation, T11), set identity +
    // the active org, and mark 2FA only with verified evidence. Mirrors auth.controller establishSession.
    this.oboCache.evictSession(req.sessionID);
    await new Promise<void>((resolve, reject) => req.session.regenerate((e) => (e ? reject(e) : resolve())));
    req.session.userId = principal.userId;
    req.session.username = principal.username;
    req.session.role = principal.role;
    req.session.activeOrgId = principal.orgId;
    req.session.createdAt = Date.now();
    // Record WHICH Microsoft path issued this session, so switching the personal sign-in off also ends the sessions
    // it already issued (the session guard reads this) rather than leaving them alive until they expire (D14).
    req.session.authSource = result.personal ? 'personal-microsoft' : 'corporate-oidc';
    if (result.mfaVerified) req.session.twoFactorVerifiedAt = Date.now();
    await this.saveSession(req);

    // W4 OBO (§3d/§4.4): capture the SSO backend-API access token (the OBO subject) into the in-memory, session-bound
    // cache — keyed by the NEW (post-regenerate) session id, TTL capped at the token expiry — ONLY when OBO is enabled
    // AND the exchange returned an access token. Local-password logins never reach here, so they get no subject token
    // (→ OBO refuses for them, §3e). Never persisted, never returned to the browser (T6).
    if (this.obo.enabled() && result.oboSubject) {
      this.oboCache.putSubject(req.sessionID, {
        token: result.oboSubject.accessToken,
        expiresAt: result.oboSubject.expiresAt,
        userId: principal.userId,
        tid: result.oboSubject.tid,
        oid: result.oboSubject.oid,
      });
    }

    this.limiter.reset(key); // full auth achieved — clear brute-force pressure
    res.redirect(this.successRedirect());
  }

  /**
   * The post-login SPA landing (overridable per deployment). Normalized to a PATH-ONLY redirect (same hardening as
   * the error redirect, codex LOW) so a mis-set `AUTH_SSO_SUCCESS_REDIRECT=https://evil` can never become an
   * open redirect to another origin (§5.1) — only the path+query of the configured value is honoured.
   */
  private successRedirect(): string {
    return this.spaRedirect(this.pathOnly(process.env.AUTH_SSO_SUCCESS_REDIRECT ?? '/', '/'));
  }

  /** A clean error redirect — a stable, non-sensitive `sso_error` code the SPA maps to a message (§5.3/§5.4). */
  private redirectError(res: Response, code: OidcErrorCode): void {
    const base = this.pathOnly(process.env.AUTH_SSO_ERROR_REDIRECT ?? '/login', '/login');
    const url = new URL(base, 'http://placeholder.invalid');
    url.searchParams.set('sso_error', code);
    res.redirect(this.spaRedirect(url.pathname + url.search));
  }

  /** Only the fixed deployment origin may receive the callback result; query values never choose a host. */
  private spaRedirect(path: string): string {
    const origin = process.env.AZURE_INTERACTIVE_WEB_ORIGIN ?? '';
    if (origin && !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?$/.test(origin)) {
      throw new ServiceUnavailableException('Invalid application origin configuration');
    }
    return origin + path;
  }

  /**
   * Reduce a configured redirect target to its PATH+QUERY only, dropping any scheme/host (open-redirect guard,
   * §5.1). A value that doesn't parse, or that isn't same-app path, falls back to `fallback`.
   */
  private pathOnly(target: string, fallback: string): string {
    try {
      const u = new URL(target, 'http://placeholder.invalid');
      const pathQuery = u.pathname + u.search;
      // Must be a root-relative in-app path; reject protocol-relative (`//host`) and anything not starting with `/`.
      return pathQuery.startsWith('/') && !pathQuery.startsWith('//') ? pathQuery : fallback;
    } catch {
      return fallback;
    }
  }

  private saveSession(req: Request): Promise<void> {
    return new Promise<void>((resolve, reject) => req.session.save((e) => (e ? reject(e) : resolve())));
  }
}
