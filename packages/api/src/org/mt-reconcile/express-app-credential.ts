import type { AccessToken, TokenCredential } from '@azure/core-auth';
import type { AccountDoc } from '../repos/accounts.repo';
import { requireExpressConfig } from '../mt-onboarding/express-config';
import { EntraTokenEndpoint, type ExpressTokenEndpointPort } from '../mt-onboarding/express-token-endpoint.port';
import { principalObjectIdFromToken } from '../mt-onboarding/express-principal';

/** App-only access; installer access/refresh tokens are never a dependency of a connected account. */
export function expressAppCredential(account: AccountDoc, endpoint: ExpressTokenEndpointPort = new EntraTokenEndpoint()): TokenCredential {
  const config = requireExpressConfig();
  const descriptor = account.expressCredential;
  if (!descriptor || descriptor.v !== 1 || descriptor.clientId !== config.clientId || descriptor.credentialRef !== config.credentialRef ||
      !/^[0-9a-f-]{36}$/i.test(account.azureTenantId) || !/^[0-9a-f-]{36}$/i.test(descriptor.principalId)) {
    throw new Error('Express account has no matching runtime application credential; reconnect it');
  }
  return {
    async getToken(scopes: string | string[]): Promise<AccessToken> {
      const wanted = Array.isArray(scopes) ? scopes : [scopes];
      if (wanted.length !== 1 || wanted[0] !== 'https://management.azure.com/.default') throw new Error('Express credentials are restricted to Azure Resource Manager');
      const grant = await endpoint.appToken(account.azureTenantId);
      const principal = principalObjectIdFromToken(grant.accessToken, { tenantId: account.azureTenantId, clientId: descriptor.clientId });
      if (!principal.ok || principal.principalObjectId !== descriptor.principalId.toLowerCase()) throw new Error('Express runtime application identity differs from the granted principal');
      return { token: grant.accessToken, expiresOnTimestamp: grant.expiresAt.getTime() };
    },
  };
}
