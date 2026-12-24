import { Injectable } from '@nestjs/common';
import { entraAuthority, entraClientSecret } from '../oidc/entra-oidc.provider';
import { OboError, type OboExchangePort, type DelegatedTokenResult } from './obo-exchange.port';

/** Real confidential-client OBO. No refresh token, logging, redirect following or workload retry. */
@Injectable()
export class EntraOboExchange implements OboExchangePort {
  async exchange(input: Parameters<OboExchangePort['exchange']>[0]): Promise<DelegatedTokenResult> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.tenantId) ||
        input.scope !== 'https://management.azure.com/user_impersonation') {
      throw new OboError('obo-exchange-failed', 'Invalid Azure authorization target');
    }
    let response: Response;
    try {
      const base = entraAuthority(process.env.AUTH_SSO_AUTHORITY ?? 'https://login.microsoftonline.com/organizations');
      const clientId = process.env.AUTH_SSO_CLIENT_ID;
      if (!clientId) throw new Error();
      response = await fetch(new URL(`/${input.tenantId}/oauth2/v2.0/token`, base), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ client_id: clientId, client_secret: entraClientSecret(),
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', requested_token_use: 'on_behalf_of',
          assertion: input.subjectToken, scope: input.scope }),
      });
    } catch { throw new OboError('obo-exchange-failed', 'Azure authorization is unavailable; sign in again'); }
    let result: Record<string, unknown>;
    try {
      const raw = await response.text();
      if (raw.length > 1_000_000) throw new Error();
      result = JSON.parse(raw);
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    } catch { throw new OboError('obo-exchange-failed', 'Azure returned an invalid authorization response'); }
    if (!response.ok) {
      if (result.error === 'interaction_required' || typeof result.claims === 'string') {
        throw new OboError('obo-claims-challenge', 'Azure requires additional authentication; sign in again');
      }
      throw new OboError('obo-exchange-failed', 'Azure refused the authorization exchange; sign in again');
    }
    if (typeof result.access_token !== 'string' || !result.access_token || !Number.isFinite(result.expires_in) || Number(result.expires_in) <= 0 ||
        typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer') {
      throw new OboError('obo-exchange-failed', 'Azure returned an invalid authorization token');
    }
    return { token: result.access_token, expiresAt: Date.now() + Math.min(Number(result.expires_in), 3600) * 1000 };
  }
}
