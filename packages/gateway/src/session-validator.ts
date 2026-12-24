import type { Request } from 'express';
import type { GatewayConfig } from './config';
import { GatewayError } from './errors';
import type { OidcPort } from './oidc';
import './session-types';

const ABSOLUTE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** One validator per app, shared by the BFF and API lanes. Refreshes for the same token coalesce. */
export function makeSessionValidator(cfg: Pick<GatewayConfig, 'require2fa'>, oidc: OidcPort) {
  const inFlight = new Map<string, ReturnType<OidcPort['refresh']>>();
  return async (req: Request): Promise<{ userId: string }> => {
    const current = req.session;
    if (!current?.userId) throw new GatewayError('unauthenticated', 'Authentication required');
    const deny = async (message: string, code: 'unauthenticated' | 'two_factor_required' = 'unauthenticated'): Promise<never> => {
      await new Promise<void>((resolve, reject) => current.destroy(err => err ? reject(new GatewayError('upstream_unavailable', 'Could not end the expired session — try again')) : resolve()));
      throw new GatewayError(code, message);
    };
    if (!Number.isFinite(current.createdAt) || current.createdAt! > Date.now() || Date.now() - current.createdAt! >= ABSOLUTE_LIFETIME_MS) {
      return deny('Session expired');
    }
    if (cfg.require2fa && current.authStrength !== 'pwd+2fa') {
      return deny('Two-factor authentication required — sign in again', 'two_factor_required');
    }
    if (!Number.isFinite(current.accessExpiresAt)) return deny('Session expired — sign in again');
    if (Date.now() / 1000 >= current.accessExpiresAt!) {
      if (!current.refreshToken) return deny('Session expired — sign in again');
      const refreshToken = current.refreshToken;
      let refresh = inFlight.get(refreshToken);
      if (!refresh) {
        refresh = Promise.resolve().then(() => oidc.refresh(refreshToken)).finally(() => inFlight.delete(refreshToken));
        inFlight.set(refreshToken, refresh);
      }
      let refreshed: Awaited<ReturnType<OidcPort['refresh']>>;
      try { refreshed = await refresh; }
      catch { return deny('Session revoked — sign in again'); }
      if (!Number.isFinite(refreshed.accessExpiresAt) || refreshed.accessExpiresAt! <= Date.now() / 1000) {
        return deny('Session revoked — sign in again');
      }
      current.accessExpiresAt = refreshed.accessExpiresAt;
      current.refreshToken = refreshed.refreshToken ?? refreshToken;
    }
    return { userId: current.userId };
  };
}

export type SessionValidator = ReturnType<typeof makeSessionValidator>;
