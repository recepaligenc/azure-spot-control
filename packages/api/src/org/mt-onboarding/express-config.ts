/** One configuration contract for URL construction, token exchange and runtime credentials. */
export const EXPRESS_CREDENTIAL_REF = 'vault:idlezero-api:EXPRESS_CLIENT_SECRET';
export interface ExpressConfig {
  clientId: string;
  clientSecret: string;
  credentialRef: string;
  codeRedirectUri: string;
  consentRedirectUri: string;
  handoffCodeRedirectUri?: string;
  browserOrigin: string;
}
export function expressConfig(env: NodeJS.ProcessEnv = process.env): ExpressConfig | null {
  const canonical = env.EXPRESS_CLIENT_ID?.trim();
  const alias = env.EXPRESS_APP_CLIENT_ID?.trim();
  if (canonical && alias && canonical !== alias) return null;
  const clientId = canonical || alias;
  const clientSecret = env.EXPRESS_CLIENT_SECRET?.trim();
  const codeRedirectUri = env.EXPRESS_CODE_REDIRECT_URI?.trim();
  const consentRedirectUri = env.EXPRESS_CONSENT_REDIRECT_URI?.trim();
  const handoffCodeRedirectUri = env.EXPRESS_HANDOFF_CODE_REDIRECT_URI?.trim();
  const credentialRef = env.EXPRESS_CREDENTIAL_REF?.trim() || EXPRESS_CREDENTIAL_REF;
  if (!clientId || !clientSecret || credentialRef !== EXPRESS_CREDENTIAL_REF || !validRedirect(codeRedirectUri) || !validRedirect(consentRedirectUri)) return null;
  if (handoffCodeRedirectUri && !validRedirect(handoffCodeRedirectUri)) return null;
  const base = env.APP_BASE_URL?.trim() || new URL(codeRedirectUri!).origin;
  if (!validRedirect(base) || new URL(base).pathname !== '/') return null;
  return { clientId, clientSecret, credentialRef, codeRedirectUri: codeRedirectUri!, consentRedirectUri: consentRedirectUri!, handoffCodeRedirectUri, browserOrigin:new URL(base).origin };
}
function validRedirect(value: string | undefined): boolean {
  if (!value) return false;
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash; }
  catch { return false; }
}
export function requireExpressConfig(): ExpressConfig {
  const config = expressConfig();
  if (!config) throw new Error('Express is unconfigured: check client credentials, matching client aliases and explicit HTTPS callback URIs');
  return config;
}
