import { Injectable } from '@nestjs/common';
import { OidcError, type OidcJwks, type OidcProvider, type OidcTokenSet } from './oidc-provider.port';

const HOSTS = new Set(['login.microsoftonline.com', 'login.microsoftonline.us', 'login.chinacloudapi.cn']);
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const MAX_TOKEN_LENGTH = 65_536;
const validToken = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_TOKEN_LENGTH;
const validExpiry = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 86_400;

export interface EntraHomeAccount { uid: string; utid: string }
/** This metadata is trusted only as part of our bound TLS code exchange, never from browser input/JWT decoding. */
export function parseEntraClientInfo(value: unknown): EntraHomeAccount {
  try {
    if (typeof value !== 'string' || value.length > 4096 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) throw new Error();
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value.replace(/=+$/, '')) throw new Error();
    const info: unknown = JSON.parse(bytes.toString('utf8'));
    if (!info || typeof info !== 'object' || Array.isArray(info) || Object.hasOwn(info, '__proto__') || Object.hasOwn(info, 'constructor')) throw new Error();
    const { uid, utid } = info as Record<string, unknown>;
    if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(uid) || typeof utid !== 'string' || !TENANT_ID.test(utid)) throw new Error();
    return { uid, utid: utid.toLowerCase() };
  } catch { throw new OidcError('oidc-token-invalid', 'Microsoft returned invalid home-account evidence'); }
}

function optionalRefreshToken(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!validToken(value)) throw new OidcError('oidc-token-invalid', 'Microsoft returned an invalid token set');
  return value;
}
/** Only operator-configured Microsoft authorities may receive credentials. No redirects or arbitrary hosts. */
export function entraAuthority(value: string): URL {
  let u: URL;
  try { u = new URL(value); } catch { throw new OidcError('oidc-provider-unavailable', 'Invalid Microsoft authority configuration'); }
  if (value.includes('..') || /%2e/i.test(value) || u.protocol !== 'https:' || !HOSTS.has(u.hostname) || u.port || u.username || u.password || u.search || u.hash ||
      !/^\/[a-zA-Z0-9.-]+\/?$/.test(u.pathname)) {
    throw new OidcError('oidc-provider-unavailable', 'Invalid Microsoft authority configuration');
  }
  u.pathname = u.pathname.replace(/\/$/, '');
  return u;
}

export async function entraJson(url: URL, init: RequestInit = {}): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  } catch { throw new OidcError('oidc-provider-unavailable', 'Microsoft did not respond; retry authorization'); }
  // Never expose Microsoft's error_description, request body, authorization code or token.
  if (!response.ok) {
    throw new OidcError(response.status >= 500 || response.status === 429 ? 'oidc-provider-unavailable' : 'oidc-code-invalid',
      response.status >= 500 || response.status === 429 ? 'Microsoft is temporarily unavailable' : 'Microsoft refused authorization; sign in again');
  }
  try {
    const text = await response.text();
    if (text.length > 1_000_000) throw new Error();
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch { throw new OidcError('oidc-provider-unavailable', 'Microsoft returned an invalid response'); }
}

export function entraClientSecret(): string {
  const secret = process.env.AUTH_SSO_CLIENT_SECRET;
  if (!secret) throw new OidcError('oidc-provider-unavailable', 'Microsoft client authentication is not configured');
  return secret;
}

/** Real code exchange and public signing-key transport. Secrets stay within the backend process. */
@Injectable()
export class EntraOidcProvider implements OidcProvider {
  async exchangeCode(input: Parameters<OidcProvider['exchangeCode']>[0] & { retainRefreshToken?: boolean; requestClientInfo?: boolean }): Promise<OidcTokenSet & { refreshToken?: string; homeAccount?: EntraHomeAccount }> {
    const authority = entraAuthority(input.authority);
    const body = new URLSearchParams({ client_id: input.clientId, client_secret: entraClientSecret(),
      grant_type: 'authorization_code', code: input.code, code_verifier: input.codeVerifier, redirect_uri: input.redirectUri });
    if (input.requestClientInfo === true) body.set('client_info', '1');
    const result = await entraJson(new URL(`${authority.href}/oauth2/v2.0/token`), { method: 'POST', body });
    if (typeof result.id_token !== 'string' || !result.id_token ||
        (result.access_token !== undefined && typeof result.access_token !== 'string') ||
        (result.expires_in !== undefined && (!Number.isFinite(result.expires_in) || Number(result.expires_in) <= 0))) {
      throw new OidcError('oidc-token-invalid', 'Microsoft returned an invalid token set');
    }
    // Application-login and identity-routing callers retain no refresh material. Only the interactive
    // Azure authorization leg opts in; its session-bound store owns expiry, rotation and cancellation.
    if (input.retainRefreshToken === true && (!validToken(result.access_token) || !validExpiry(result.expires_in))) {
      throw new OidcError('oidc-token-invalid', 'Microsoft returned an invalid Azure token set');
    }
    const refreshToken = input.retainRefreshToken === true ? optionalRefreshToken(result.refresh_token) : undefined;
    const homeAccount = input.requestClientInfo === true && result.client_info !== undefined ? parseEntraClientInfo(result.client_info) : undefined;
    return { idToken: result.id_token, accessToken: result.access_token as string | undefined, expiresIn: result.expires_in as number | undefined,
      ...(refreshToken === undefined ? {} : { refreshToken }), ...(homeAccount ? { homeAccount } : {}) };
  }

  /** Refresh only the fixed ARM permission in an already verified resource tenant; never a caller-chosen host/scope. */
  async refreshAzureToken(input: { tenantId: string; clientId: string; refreshToken: string }): Promise<{ accessToken: string; expiresIn: number; refreshToken?: string }> {
    if (typeof input.tenantId !== 'string' || !TENANT_ID.test(input.tenantId) || input.tenantId.toLowerCase() === CONSUMER_TENANT ||
        typeof input.clientId !== 'string' || !input.clientId.trim() || input.clientId.length > 253 || !validToken(input.refreshToken)) {
      throw new OidcError('oidc-token-invalid', 'Invalid Azure token renewal request');
    }
    const body = new URLSearchParams({ client_id: input.clientId, client_secret: entraClientSecret(),
      grant_type: 'refresh_token', refresh_token: input.refreshToken, scope: 'https://management.azure.com/user_impersonation' });
    const result = await entraJson(new URL(`https://login.microsoftonline.com/${input.tenantId.toLowerCase()}/oauth2/v2.0/token`), { method: 'POST', body });
    if (!validToken(result.access_token) || !validExpiry(result.expires_in)) {
      throw new OidcError('oidc-token-invalid', 'Microsoft returned an invalid Azure token renewal');
    }
    const refreshToken = optionalRefreshToken(result.refresh_token);
    return { accessToken: result.access_token, expiresIn: result.expires_in, ...(refreshToken === undefined ? {} : { refreshToken }) };
  }

  async getJwks(authority: string): Promise<OidcJwks> {
    const u = entraAuthority(authority);
    const result = await entraJson(new URL(`${u.href}/discovery/v2.0/keys`));
    if (!Array.isArray(result.keys) || !result.keys.length) throw new OidcError('oidc-token-invalid', 'Microsoft returned no signing keys');
    return { keys: result.keys as OidcJwks['keys'] };
  }
}
