import { createHash } from 'node:crypto';
/**
 * Gateway app wiring (design §2) — buildApp() is pure wiring over injected deps so the whole edge is testable
 * with supertest (mock IdP + stub upstreams), mirroring the api's app.setup pattern.
 *
 * Route map (the ONLY application entry — owner rule 2026-07-07: ALL UI traffic transits the gateway):
 *   /health                     → gateway liveness
 *   /session/*                  → BFF (cookie session; CSRF on mutations)
 *   /auth/admin/*               → 403 (admin console is compose-network-only)
 *   /auth/*                     → STREAM proxy → Keycloak (login UI, OIDC endpoints, assets — path verbatim)
 *   /api/<machine families>     → STREAM proxy → api (raw body preserved; NO user context — §3.4)
 *   /api/*                      → authenticated BUFFERED proxy → api (+ signed InternalContextV1, §3.3)
 */
import { randomUUID } from 'node:crypto';
import express, { raw, type Express, type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import type { GatewayConfig } from './config';
import { ContextSigner, bodyHash } from './context-signer';
import type { Csrf } from './csrf';
import { GatewayError } from './errors';
import { ipAllowed } from './ip-allowlist';
import { isMachineRoute, isPublicPassthrough } from './machine-routes';
import type { OidcPort } from './oidc';
import type { OrgDirectory } from './org-directory';
import { makeSessionValidator } from './session-validator';
import { forwardBuffered, streamProxy } from './proxy';
import { gatewayErrorHandler, sessionRoutes, type SessionRouteDeps } from './routes/session';
import { INTERNAL_CONTEXT_HEADER } from '../../contracts/src/gateway-context';
import { trackedHandler, type GatewayWork } from './shutdown';
import './session-types';
import { clearRetiredCookiesOn } from '../../vault-boot/src/index';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface AppDeps {
  work?: GatewayWork;
  cfg: GatewayConfig;
  oidc: OidcPort;
  dir: OrgDirectory;
  signer: ContextSigner;
  csrf: Csrf;
  sessionStore: session.Store;
  kcSessions: SessionRouteDeps['kcSessions'];
}

export function buildApp(deps: AppDeps): Express {
  const { cfg, oidc, dir, signer, csrf, sessionStore, kcSessions } = deps;
  const app = express();
  const validateSession = makeSessionValidator(cfg, oidc);
  app.disable('x-powered-by');
  app.set('etag', false); // session-state JSON must never 304 (a cached "me" is a stale identity)
  app.set('trust proxy', true); // behind the edge — req.ip / req.protocol come from X-Forwarded-*

  app.get('/health', (_req, res) => void res.json({ ok: true }));

  // ── Keycloak pass-through (BEFORE any session/body middleware — raw streams) ─────────────────────────────
  app.use('/auth', (req: Request, res: Response) => {
    // The admin console must never be publicly reachable (§2) — blocked here AND at the edge (defense-in-depth).
    // Match on the CANONICALIZED path (percent-decoding + slash collapsing), so /auth/%61dmin or /auth//admin
    // cannot slip past a raw prefix check (codex).
    let decoded = req.originalUrl.split('?')[0];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      res.status(400).json({ statusCode: 400, message: 'malformed path' });
      return;
    }
    const segments = decoded.split('/').filter(Boolean); // collapses // and trailing /
    if (segments[0] === 'auth' && segments[1]?.toLowerCase() === 'admin') {
      res.status(403).json({ statusCode: 403, message: 'the Keycloak admin console is not exposed' });
      return;
    }
    streamProxy(req, res, { baseUrl: cfg.keycloakTarget });
  });

  const sessionMw = session({
    name: cfg.isProd ? '__Host-idlezero.gw.sid' : 'idlezero.gw.sid',
    secret: cfg.sessionSecret,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: cfg.isProd, path: '/', maxAge: 8 * 60 * 60 * 1000 },
  });

  app.use(cookieParser());
  // A browser that signed in before the rename still holds the old cookies; they are removed when the sign-in
  // completes and at sign-out. (The api does the same on its own sign-in and sign-out routes.)
  app.use(clearRetiredCookiesOn(/^\/session\/(?:callback|logout)\/?$/i));

  // ── Split-domain CORS (owner rule 2026-07-07: web and gateway on DIFFERENT domains) ─────────────────────
  // Exactly ONE allowed browser origin: the web app. Credentialed (the BFF cookie is same-SITE, so the browser
  // sends it; Allow-Origin is echoed only on an exact match — never '*', never reflected arbitrarily, §5.4).
  if (cfg.webOrigin !== cfg.publicOrigin) {
    app.use(['/api', '/session'], (req: Request, res: Response, next: NextFunction) => {
      if (req.headers.origin === cfg.webOrigin) {
        res.setHeader('Access-Control-Allow-Origin', cfg.webOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE');
          res.setHeader('Access-Control-Allow-Headers', 'content-type,x-csrf-token,x-idlezero-org,x-request-id');
          res.setHeader('Access-Control-Max-Age', '600');
          res.status(204).end();
          return;
        }
      }
      next();
    });
  }

  // ── BFF ──────────────────────────────────────────────────────────────────────────────────────────────────
  app.use('/session', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store'); // BFF session state is per-request truth — never cacheable
    next();
  });
  app.use('/session', sessionMw, sessionRoutes({ cfg, oidc, dir, csrf, kcSessions, sessionStore, validateSession, work: deps.work }));

  // ── /api ─────────────────────────────────────────────────────────────────────────────────────────────────
  // 1) machine families: raw stream, no cookie/CSRF/user-context (§3.4) — mounted BEFORE session/body parsing
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const path = (req.originalUrl.split('?')[0] ?? '').replace(/\/+$/, '');
    // DUAL-MODE /api/auth/me (2026-07-19, platform-nav fix): with a BFF session cookie present it rides the
    // USER lane (signed context → the api answers with the caller's GLOBAL role); without one it stays
    // passthrough (legacy cookie-session restore). Cookie PRESENCE only routes — auth still happens in the
    // lane itself (a bogus cookie just 401s in the user lane; fail closed, never fail open).
    const gwCookie = (req.headers.cookie ?? '').includes('idlezero.gw.sid');
    if (path === '/api/auth/me' && gwCookie) return next();
    const apiCookie = /(?:^|;\s*)idlezero\.sid=/.test(req.headers.cookie ?? '');
    // Routing only — NOT the sign-in decision. Decision D14 (2026-09-22) first gated this on the personal-sign-in switch,
    // and review showed that was the wrong layer: `idlezero.sid` is issued by the password login and the corporate SSO too,
    // so it cut off every API-issued session. Whether a personal-Microsoft session is still valid is now decided by the
    // API's session guard from the session's own recorded source, and this line stays exactly as it was.
    const interactiveApiSession = process.env.AZURE_INTERACTIVE_ENABLED === 'true' && !gwCookie && apiCookie;
    if (interactiveApiSession || isMachineRoute(path) || isPublicPassthrough(path, req.method)) {
      const corrId = (req.headers['x-request-id'] as string) ?? randomUUID();
      console.log(JSON.stringify({ at: 'gw.api', lane: 'passthrough', m: req.method, p: path, corrId }));
      streamProxy(req, res, { baseUrl: cfg.apiTarget }, { extraHeaders: { 'x-request-id': corrId }, corrId });
      return;
    }
    next();
  });

  // 2) user-authenticated api traffic: session → CSRF (mutations) → buffered body → resolve → sign → forward
  app.use(
    '/api',
    sessionMw,
    (req: Request, _res: Response, next: NextFunction) => {
      if (MUTATING.has(req.method)) return csrf.protection(req, _res, next);
      next();
    },
    raw({ type: () => true, limit: '2mb' }), // buffer so the body hash can be bound into the signed context (§3.3)
    trackedHandler(deps.work, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId } = await validateSession(req);
        // ONE explicit per-request org input (§3.1): a valid X-Idlezero-Org header wins; else the sticky session
        // value (set by /session/org); else the user's default. Whatever the source, resolveContext validates
        // membership/suspension EVERY request — the header is an INPUT, never an authority.
        const headerOrg = req.headers['x-idlezero-org'];
        let activeOrgId: string | undefined;
        if (typeof headerOrg === 'string' && headerOrg.length > 0) {
          if (!/^[a-z0-9]+$/.test(headerOrg)) throw new GatewayError('no_active_org', 'X-Idlezero-Org must be a lowercase alphanumeric org id');
          activeOrgId = headerOrg;
        } else {
          activeOrgId = req.session.activeOrgId;
        }
        let autoSelected: string | undefined;
        if (!activeOrgId) {
          activeOrgId = (await dir.defaultOrgIdFor(userId)) ?? undefined;
          autoSelected = activeOrgId;
        }
        const ctx = await dir.resolveContext(userId, activeOrgId); // re-resolved EVERY request (§2) — fail closed
        if (!ipAllowed(req.ip ?? '', ctx.ipAllowlist)) {
          throw new GatewayError('ip_not_allowed', 'access from this IP is not allowed for this organization');
        }
        if (autoSelected && req.session) req.session.activeOrgId = autoSelected; // sticky only after a clean resolve
        const corrId = (req.headers['x-request-id'] as string) ?? randomUUID();
        const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const path = (req.originalUrl.split('?')[0] ?? '');
        const token = await signer.mint({
          sessionBinding: createHash('sha256').update(req.sessionID).digest('hex'),
          userId,
          idp: req.session.idp!,
          orgId: ctx.orgId,
          role: ctx.role,
          subtreeIds: ctx.subtreeIds,
          orgStatus: 'active',
          authStrength: req.session.authStrength ?? 'pwd',
          corrId,
          m: req.method.toUpperCase(),
          p: path,
          ...(MUTATING.has(req.method) ? { bh: bodyHash(body) } : {}),
        });
        res.setHeader('x-request-id', corrId);
        console.log(JSON.stringify({ at: 'gw.api', lane: 'signed', m: req.method, p: path, orgId: ctx.orgId, corrId }));
        forwardBuffered(req, res, { baseUrl: cfg.apiTarget }, body, {
          [INTERNAL_CONTEXT_HEADER]: token,
          'x-request-id': corrId,
        }, corrId);
      } catch (e) {
        next(e);
      }
    }),
  );

  // A cloud return needs the SAME live app principal. Never forward an unauthenticated callback.
  // Return a fixed outcome to the SPA instead of stranding a person on an API JSON page.
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api/mt/azure-interactive/callback' && err instanceof GatewayError && err.statusCode === 401) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.redirect(303, cfg.webOrigin + '/accounts?azure_connection=expired');
      return;
    }
    next(err);
  });
  app.use(gatewayErrorHandler);
  return app;
}
