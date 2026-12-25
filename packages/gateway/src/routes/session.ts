/**
 * The BFF /session/* endpoints (design §2/§3.1) — the gateway-owned auth edge the SPA talks to. Every mutating
 * route is CSRF-protected EXCEPT /session/callback (redirect target — protected by single-use state bound to
 * the initiating session + nonce + PKCE instead) and /session/backchannel-logout (IdP-to-gateway, authenticated
 * by the verified logout token itself).
 */
import { randomUUID } from 'node:crypto';
import { Router, json, urlencoded, type NextFunction, type Request, type Response } from 'express';
import type { Collection, Document } from 'mongodb';
import type { Store } from 'express-session';
import type { SessionCsrfV1, SessionMeV1 } from '@idlezero/contracts';
import type { GatewayConfig } from '../config';
import type { Csrf } from '../csrf';
import { GatewayError } from '../errors';
import type { OidcPort } from '../oidc';
import type { OrgDirectory } from '../org-directory';
import type { SessionValidator } from '../session-validator';
import { trackedHandler, type GatewayWork } from '../shutdown';
import './../session-types';

/** kcSid/(iss,sub) → BFF session id join rows (back-channel logout, §3.1). Registry collection `gw_kc_sessions`. */
export interface KcSessionDoc extends Document {
  _id: string;
  sessionId: string;
  kcSid?: string;
  iss: string;
  sub: string;
  createdAt: Date;
}

export interface SessionRouteDeps {
  work?: GatewayWork;
  cfg: GatewayConfig;
  oidc: OidcPort;
  dir: OrgDirectory;
  csrf: Csrf;
  kcSessions: Collection<KcSessionDoc>;
  sessionStore: Store;
  validateSession: SessionValidator;
}

const ORG_ID_RE = /^[a-z0-9]+$/;

export function sessionRoutes(deps: SessionRouteDeps): Router {
  const { cfg, oidc, dir, csrf, kcSessions, sessionStore, validateSession } = deps;
  const r = Router();
  const redirectUri = `${cfg.publicOrigin}/session/callback`;

  // ── login start ──────────────────────────────────────────────────────────────────────────────────────────
  r.get('/login', trackedHandler(deps.work, async (req, res, next) => {
    try {
      const start = await oidc.startLogin(redirectUri);
      req.session.oidcState = start.state;
      req.session.oidcNonce = start.nonce;
      req.session.oidcVerifier = start.codeVerifier;
      res.redirect(start.url);
    } catch (e) {
      next(e);
    }
  }));

  // ── callback (CSRF-exempt BY DESIGN — state/nonce/PKCE protect it, §3.1) ─────────────────────────────────
  r.get('/callback', trackedHandler(deps.work, async (req, res, next) => {
    try {
      const { oidcState, oidcNonce, oidcVerifier } = req.session;
      if (!oidcState || !oidcNonce || !oidcVerifier) {
        throw new GatewayError('oidc_callback_invalid', 'no login in flight for this session');
      }
      const login = await oidc.completeLogin(
        new URL(cfg.publicOrigin + req.originalUrl),
        { state: oidcState, nonce: oidcNonce, codeVerifier: oidcVerifier },
        redirectUri,
      );
      // §4a defense-in-depth: with the 2FA policy on, a password-only IdP session mints NOTHING.
      if (cfg.require2fa && login.authStrength !== 'pwd+2fa') {
        req.session.destroy(() => undefined);
        throw new GatewayError('two_factor_required', 'two-factor authentication is required — sign in with your authenticator');
      }
      let link = await dir.identityFor(login.idp);
      if (!link && cfg.jitProvision) {
        // First KC login of a NEW identity → provision (design §4; owner rule: user management is Keycloak's).
        link = await dir.provisionFirstLogin(login.idp, { username: login.username, email: login.email });
      }
      if (!link) {
        req.session.destroy(() => undefined);
        throw new GatewayError('identity_not_linked', 'no platform account is linked to this identity — ask an administrator');
      }
      // anti-fixation: a FRESH session id on the privilege transition (mirrors the api's rotation rule)
      await new Promise<void>((resolve, reject) =>
        req.session.regenerate((err) => (err ? reject(err) : resolve())),
      );
      req.session.userId = link.userId;
      req.session.idp = login.idp;
      req.session.email = login.email ?? link.email;
      req.session.displayName = login.displayName; // the REAL name (from the `name` claim) — kept pure, may be undefined
      // Keep `username` (preferred_username) as a SEPARATE display handle so the UI can prefer the real name and
      // fall back to the handle (e.g. "admin") rather than ever showing the opaque platform userId (a ULID).
      req.session.username = login.username; // display-only handle exposed on /session/me (never an authz key)
      req.session.authStrength = login.authStrength;
      req.session.kcSid = login.kcSid;
      req.session.idTokenHint = login.idTokenHint;
      req.session.accessExpiresAt = login.accessExpiresAt;
      req.session.refreshToken = login.refreshToken;
      req.session.createdAt = Date.now();
      await kcSessions.insertOne({
        _id: `kcs${randomUUID().replaceAll('-', '')}`,
        sessionId: req.session.id,
        kcSid: login.kcSid,
        iss: login.idp.iss,
        sub: login.idp.sub,
        createdAt: new Date(),
      } as KcSessionDoc);
      res.redirect(cfg.webOrigin + '/'); // the WEB app (its own domain in split-domain mode)
    } catch (e) {
      next(e instanceof GatewayError ? e : new GatewayError('oidc_callback_invalid', 'sign-in could not be completed — try again'));
    }
  }));

  // ── who am I ─────────────────────────────────────────────────────────────────────────────────────────────
  r.get('/me', trackedHandler(deps.work, async (req, res, next) => {
    try {
      const { userId } = await validateSession(req);
      const activeOrgId = req.session.activeOrgId ?? (await dir.defaultOrgIdFor(userId)) ?? undefined;
      let role: string | undefined;
      if (activeOrgId) role = (await dir.membershipFor(userId, activeOrgId))?.role;
      const body: SessionMeV1 = {
        v: 1,
        userId,
        idp: req.session.idp!,
        email: req.session.email,
        displayName: req.session.displayName,
        username: req.session.username,
        activeOrgId,
        role,
        authStrength: req.session.authStrength ?? 'pwd',
      };
      res.json(body);
    } catch (e) {
      next(e);
    }
  }));

  // ── csrf token issue ─────────────────────────────────────────────────────────────────────────────────────
  r.get('/csrf', (req, res) => {
    const body: SessionCsrfV1 = { v: 1, token: csrf.generateToken(req, res) };
    res.json(body);
  });

  // ── the orgs the user may switch to (drives the org switcher) ───────────────────────────────────────────
  r.get('/orgs', trackedHandler(deps.work, async (req, res, next) => {
    try {
      const { userId } = await validateSession(req);
      res.json({ orgs: await dir.listOrgsFor(userId) });
    } catch (e) {
      next(e);
    }
  }));

  // ── active-org switch (mirrors the api's assertCanActivate semantics) ────────────────────────────────────
  r.post('/org', csrf.protection, json({ limit: '10kb' }), trackedHandler(deps.work, async (req, res, next) => {
    try {
      const { userId } = await validateSession(req);
      const orgId = (req.body as { orgId?: unknown })?.orgId;
      if (typeof orgId !== 'string' || !ORG_ID_RE.test(orgId)) {
        return res.status(400).json({ statusCode: 400, message: 'orgId must be a lowercase alphanumeric id' });
      }
      await dir.assertCanActivate(userId, orgId);
      req.session.activeOrgId = orgId;
      res.json({ ok: true, activeOrgId: orgId });
    } catch (e) {
      next(e);
    }
  }));

  // ── logout (RP-initiated; SPA navigates to endSessionUrl when present) ───────────────────────────────────
  r.post('/logout', csrf.protection, trackedHandler(deps.work, async (req, res, next) => {
    try {
      const idTokenHint = req.session.idTokenHint;
      const sessionId = req.session.id;
      // If the session store fails to destroy, the BFF session is STILL ALIVE — do NOT report success and do
      // NOT drop the back-channel-logout row (which is what lets Keycloak find & kill this session). Reject so
      // the error path (500) fires and the client learns the sign-out did not complete.
      await new Promise<void>((resolve, reject) => req.session.destroy((err) => (err ? reject(err) : resolve())));
      await kcSessions.deleteMany({ sessionId });
      res.json({ ok: true, endSessionUrl: oidc.endSessionUrl(idTokenHint, cfg.webOrigin) });
    } catch (e) {
      next(e);
    }
  }));

  // ── OIDC back-channel logout (IdP → gateway; authenticated by the verified logout token) ─────────────────
  r.post('/backchannel-logout', urlencoded({ extended: false, limit: '10kb' }), trackedHandler(deps.work, async (req, res) => {
    let verified: Awaited<ReturnType<OidcPort['verifyBackchannelLogout']>>;
    try {
      const token = (req.body as { logout_token?: unknown })?.logout_token;
      if (typeof token !== 'string') return res.status(400).json({ statusCode: 400, message: 'logout_token required' });
      verified = await oidc.verifyBackchannelLogout(token);
    } catch {
      return res.status(400).json({ statusCode: 400, message: 'invalid logout token' });
    }
    try {
      const { sid, idp } = verified;
      const query = sid ? { kcSid: sid } : idp ? { iss: idp.iss, sub: idp.sub } : null;
      if (query) {
        const rows = await kcSessions.find(query).toArray();
        const results = await Promise.allSettled(rows.map(async row => {
          await new Promise<void>((resolve, reject) => sessionStore.destroy(row.sessionId, err => err ? reject(err) : resolve()));
          // Remove only the row whose session was actually destroyed. Failed rows remain retryable.
          await kcSessions.deleteMany({ _id: row._id, sessionId: row.sessionId });
        }));
        const failed = results.filter(result => result.status === 'rejected').length;
        if (failed) {
          console.warn(JSON.stringify({ at: 'gw.logout', code: 'cleanup_retry_required', failed, attempted: rows.length }));
          throw new Error('session cleanup failed');
        }
      }
      res.status(200).json({});
    } catch {
      res.status(503).json({ statusCode: 503, message: 'Session cleanup could not be completed — retry logout' });
    }
  }));

  return r;
}

/** Express error handler mapping GatewayError → the platform envelope (mounted once in app.ts). */
export function gatewayErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) return next(err);
  if (err instanceof GatewayError) {
    res.status(err.statusCode).json(err.toBody());
    return;
  }
  // csrf-csrf rejects with an http-error carrying code EBADCSRFTOKEN (v3) — map it to the envelope
  const anyErr = err as { code?: string; statusCode?: number } | null;
  if (anyErr && (anyErr.code === 'EBADCSRFTOKEN' || anyErr.code === 'ERR_BAD_CSRF_TOKEN')) {
    res.status(403).json({ statusCode: 403, message: 'invalid csrf token', code: 'csrf_invalid' });
    return;
  }
  res.status(500).json({ statusCode: 500, message: 'internal error' });
}
