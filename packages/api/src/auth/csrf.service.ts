import { Injectable } from '@nestjs/common';
import { doubleCsrf } from 'csrf-csrf';
import type { Request, Response, NextFunction } from 'express';

/**
 * Double-submit CSRF. The cookie is HttpOnly — the SPA gets the raw token from
 * GET /api/auth/csrf and echoes it back in the `x-csrf-token` header on mutations.
 * Safe methods (GET/HEAD/OPTIONS) are ignored by the protection middleware.
 */
@Injectable()
export class CsrfService {
  readonly generateToken: (req: Request, res: Response) => string;
  readonly protection: (req: Request, res: Response, next: NextFunction) => void;

  constructor() {
    const isProd = process.env.NODE_ENV === 'production';
    const utils = doubleCsrf({
      getSecret: () => (process.env.CSRF_SECRET ?? process.env.SESSION_SECRET) as string,
      cookieName: isProd ? '__Host-idlezero.csrf' : 'idlezero.csrf',
      // httpOnly is forced on by csrf-csrf; the SPA reads the token from the
      // JSON body of GET /api/auth/csrf, not from the cookie.
      cookieOptions: { sameSite: 'lax', secure: isProd, path: '/' },
      getTokenFromRequest: (req) => req.headers['x-csrf-token'] as string | undefined,
    });
    // Issue tokens with (overwrite=false, validateOnReuse=false). A token-ISSUING endpoint must never throw
    // on a stale/rotated cookie: with csrf-csrf's DEFAULT (overwrite=false, validateOnReuse=TRUE), an
    // existing cookie that no longer validates (e.g. after CSRF_SECRET/SESSION_SECRET rotates, or any corrupt
    // value) makes generateToken THROW invalidCsrfTokenError *before* it re-issues the cookie — so
    // GET /auth/csrf 403s WITHOUT a Set-Cookie and the SPA can never self-heal; every subsequent mutation
    // then 403s "invalid csrf token" until the user clears cookies by hand.
    //   validateOnReuse=false makes an invalid existing cookie fall through to minting a FRESH pair (heals the
    //   lock-out) INSTEAD of throwing, while overwrite=false still REUSES a valid existing token — so we do
    //   NOT rotate the cookie on every GET, which would race multi-tab / concurrent mutations (a valid token
    //   in tab A would be invalidated by tab B's fetch → 403). Double-submit safety is unchanged: the
    //   `protection` middleware still requires header==cookie AND a hash valid under the current secret.
    const generate = utils.generateToken as (req: Request, res: Response, overwrite?: boolean, validateOnReuse?: boolean) => string;
    this.generateToken = (req, res) => generate(req, res, false, false);
    this.protection = utils.doubleCsrfProtection;
  }
}
