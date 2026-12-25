import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import { ApiSessionStore } from './auth/api-session-store.service';
import { CsrfService } from './auth/csrf.service';
import { requestIdMiddleware } from './common/request-context';
import { clearRetiredCookiesOn } from '../../vault-boot/src/index';
import { EXPRESS_GUEST_ROUTES, isMachineRoutePath } from '../../contracts/src/machine-routes';

/**
 * Wire global prefix, hardening, sessions, CSRF and validation.
 * Shared by main.ts and the e2e tests so they exercise the same stack.
 */
export function configureApp(app: INestApplication): void {
  const isProd = process.env.NODE_ENV === 'production';

  app.setGlobalPrefix('api');
  // Trust proxy for req.ip / X-Forwarded-For (the IP-allowlist relies on this). Default 1 (single hop) is correct
  // behind Caddy with the API UNPUBLISHED (codex). Set TRUST_PROXY to the proxy's CIDR/subnet (e.g. the Caddy
  // container network) to harden against a directly-exposed :3000 — only that proxy's XFF is then trusted.
  const trustProxy = process.env.TRUST_PROXY;
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxy ? (/^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy) : 1);

  // First: establish the correlation/request id for the whole request (§3.7).
  app.use(requestIdMiddleware);

  app.use(helmet());
  app.use(cookieParser(process.env.COOKIE_SECRET ?? process.env.SESSION_SECRET));
  // A browser that signed in before the rename still holds the old cookies; they are removed at sign-in and sign-out.
  app.use(clearRetiredCookiesOn(/^\/api\/auth\/(?:login(?:\/2fa)?|logout)\/?$/i));

  // Sessions live in MongoDB (Postgres→Mongo cut-over) — TTL-expired by the store. Uses the same MONGO_URI as
  // the platform store; the collection is created on first write.
  const legacySession = session({
      name: 'idlezero.sid',
      store: app.get(ApiSessionStore).getStore(),
      secret: process.env.SESSION_SECRET as string,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        secure: isProd,
        sameSite: 'lax',
        maxAge: 2 * 60 * 60 * 1000, // 2h idle (rolling); absolute cap in the guard
      },
    });
  app.use((req: Request, res: Response, next: NextFunction) => {
    // Local credential/CSRF endpoints do not accept gateway identity. @Public would otherwise skip
    // context verification while this middleware also skipped their cookie/session protection.
    if (req.headers['x-idlezero-internal-context'] !== undefined && /^\/api\/auth\/(?:csrf|register|login(?:\/2fa)?)\/?$/i.test(req.path)) {
      return res.status(401).json({ message: 'Use the application login endpoint for this authentication mode' });
    }
    // The signed-context guard authenticates this path later. Do not load, touch or roll a co-present
    // legacy cookie: gateway identity and callback binding belong to the gateway session exclusively.
    if (isExpressGuestRoute(req) || req.headers['x-idlezero-internal-context'] !== undefined) return next();
    legacySession(req, res, err => {
      if (err) return next(err);
      const s = req.session;
      if (s?.userId && (!Number.isFinite(s.createdAt) || Date.now() - s.createdAt! >= 7 * 24 * 60 * 60 * 1000 || s.createdAt! > Date.now() + 60_000)) {
        // Public CSRF/login routes must not roll an expired authenticated cookie either.
        return s.regenerate(error => error ? next(error) : next());
      }
      return next();
    });
  });

  // CSRF after session so cookies are available. The SESSION-LESS MACHINE ROUTES are exempt — they are external POSTs
  // authenticated by their OWN per-request material over the raw body, so they carry NO cookie/session for CSRF to
  // protect, and a forged cross-site POST without that material fails their own auth anyway (T1). CSRF adds nothing
  // there and would only (wrongly) 403 a legitimate caller before its real verdict.
  //
  // GW-2 (2026-07-26): this used to be a HAND-WRITTEN list of two paths, while the gateway kept its own list of four.
  // `POST /api/v1/wake` and `POST /api/agent/token` were machine routes to the gateway and browser routes to this
  // middleware, so they were 403'd before their token check — reproduced in `test/machine-route-csrf.e2e-spec.ts`.
  // Both sides now derive from the ONE list in `@idlezero/contracts`, with a parity test.
  const csrf = app.get(CsrfService).protection;
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isMachineRoutePath(req.path) || isExpressGuestRoute(req)) return next();
    // Gateway-forwarded requests (design/ARCH-GATEWAY-KEYCLOAK.md §3.3) are NOT cookie-authenticated here — the
    // GATEWAY enforced its own CSRF on the browser leg; this leg is authenticated by the signed InternalContextV1,
    // which SessionAuthGuard verifies FAIL-CLOSED (a forged header → 401, never a session fallback). Legacy CSRF
    // would 403 these before the guard runs. Safe: a cross-site browser cannot set this custom header at all.
    if (req.headers['x-idlezero-internal-context']) return next();
    return csrf(req, res, next);
  });

  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
}

// Guest authorization is deliberately separate from an application login. The guest controller
// validates its narrow cookie, one-time token, browser origin and custom mutation header.
function isExpressGuestRoute(req: Request): boolean {
  // The same list the gateway passes through (contracts/src/machine-routes.ts) — one copy, not two.
  return EXPRESS_GUEST_ROUTES.has(`${req.method} ${req.path}`);
}
