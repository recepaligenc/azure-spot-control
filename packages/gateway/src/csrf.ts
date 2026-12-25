/**
 * Double-submit CSRF for the gateway's cookie-authenticated routes — mirrors the api's CsrfService settings
 * EXACTLY (same library, same self-healing generateToken(overwrite=false, validateOnReuse=false) fix; see
 * packages/api/src/auth/csrf.service.ts for the full rationale). `/session/callback` is exempt BY DESIGN
 * (§3.1 — a redirect target cannot carry a custom header; it is protected by state+nonce+PKCE instead).
 */
import { doubleCsrf } from 'csrf-csrf';
import type { NextFunction, Request, Response } from 'express';

export interface Csrf {
  generateToken: (req: Request, res: Response) => string;
  protection: (req: Request, res: Response, next: NextFunction) => void;
}

export function makeCsrf(secret: string, isProd: boolean): Csrf {
  const utils = doubleCsrf({
    getSecret: () => secret,
    cookieName: isProd ? '__Host-idlezero.gw.csrf' : 'idlezero.gw.csrf',
    cookieOptions: { sameSite: 'lax', secure: isProd, path: '/' },
    getTokenFromRequest: (req) => req.headers['x-csrf-token'] as string | undefined,
  });
  const generate = utils.generateToken as (req: Request, res: Response, overwrite?: boolean, validateOnReuse?: boolean) => string;
  return {
    generateToken: (req, res) => generate(req, res, false, false),
    protection: utils.doubleCsrfProtection,
  };
}
