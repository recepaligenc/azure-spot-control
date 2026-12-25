/**
 * Gateway configuration — env-driven (secrets arrive via Vault-seeded env/file in compose, plain env in dev/test).
 * Fail-fast: a missing REQUIRED value throws at boot with the exact variable named (§3.7 — never a later
 * undefined-deep-in-a-request). Everything here is non-secret EXCEPT the values explicitly marked secret; none
 * of them are ever logged.
 */
import { parseSessionKeyring, type SessionKeyring } from './session-crypto';

export interface GatewayConfig {
  port: number;
  /** Address to listen on. Unset = every interface (containers). A host-run development gateway sets 127.0.0.1. */
  host?: string;
  /** Internal URL of @idlezero/api (compose-network only, e.g. http://api:6100). */
  apiTarget: string;
  /** Internal URL of Keycloak (compose-network only, e.g. http://keycloak:8080). */
  keycloakTarget: string;
  /** The PUBLIC OIDC issuer — https://$APP_DOMAIN/auth/realms/idlezero (exact-match verified on every token). */
  oidcIssuer: string;
  oidcClientId: string;
  /** SECRET — the confidential client's secret. */
  oidcClientSecret: string;
  /** The GATEWAY's own public origin (OIDC redirect URIs are minted against it), e.g. https://api.example.com. */
  publicOrigin: string;
  /** The WEB app's origin (post-login/logout redirect target + the CORS allowlist entry). Defaults to
   *  publicOrigin (single-domain deployment); set WEB_ORIGIN when web and gateway live on DIFFERENT domains
   *  (owner rule 2026-07-07). MUST be same-SITE with the gateway origin (the BFF cookie is SameSite=Lax). */
  webOrigin: string;
  /** SECRET — express-session cookie signing. */
  sessionSecret: string;
  /** Separate encryption keys, never the cookie-signing secret. */
  sessionKeyring: SessionKeyring;
  /** SECRET — CSRF double-submit HMAC. */
  csrfSecret: string;
  mongoUri: string;
  mongoDb: string;
  /** SECRET — ES256 private key (PKCS8 PEM) that signs InternalContextV1 (inline env or _FILE path — compose
   *  mounts the gateway-keys volume). Absent in dev → ephemeral keypair. */
  contextPrivateKeyPem?: string;
  /** Mirrors the deployment 2FA policy: when true the gateway refuses to mint a context below pwd+2fa (§4a). */
  require2fa: boolean;
  /** JIT first-login provisioning (design §4 + owner rule 2026-07-07: user management is ENTIRELY Keycloak):
   *  an unlinked, KC-verified identity gets a platform user + first org + link on first login. Default ON;
   *  set GATEWAY_JIT_PROVISION=false to fall back to refuse-unlinked (403). */
  jitProvision: boolean;
  /** Dev/test only: use the in-process mock IdP instead of Keycloak discovery (never set in production). */
  mockIdp: boolean;
  isProd: boolean;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`gateway config: required env ${name} is missing`);
  return v;
}

function readOptionalFile(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('node:fs') as typeof import('node:fs')).readFileSync(path, 'utf8');
  } catch {
    throw new Error(`gateway config: GATEWAY_CONTEXT_PRIVATE_KEY_FILE is set but unreadable: ${path}`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const isProd = env.NODE_ENV === 'production';
  const mockIdp = env.GATEWAY_MOCK_IDP === 'true';
  if (mockIdp && isProd) throw new Error('gateway config: GATEWAY_MOCK_IDP must never be set in production');
  const publicOrigin = required(env, 'PUBLIC_ORIGIN').replace(/\/$/, '');
  return {
    port: Number(env.GATEWAY_PORT ?? 6200),
    host: env.GATEWAY_HOST || undefined,
    apiTarget: required(env, 'API_TARGET').replace(/\/$/, ''),
    keycloakTarget: (env.KEYCLOAK_TARGET ?? 'http://keycloak:8080').replace(/\/$/, ''),
    oidcIssuer: mockIdp ? (env.OIDC_ISSUER ?? `${publicOrigin}/auth/realms/idlezero`) : required(env, 'OIDC_ISSUER'),
    oidcClientId: env.OIDC_CLIENT_ID ?? 'idlezero-gateway',
    // accept GATEWAY_OIDC_CLIENT_SECRET too — the shared .env uses that name (docker maps it to OIDC_CLIENT_SECRET;
    // on the host via envFile the original name reaches us directly).
    oidcClientSecret: mockIdp
      ? (env.OIDC_CLIENT_SECRET ?? env.GATEWAY_OIDC_CLIENT_SECRET ?? 'mock')
      : (env.OIDC_CLIENT_SECRET ?? env.GATEWAY_OIDC_CLIENT_SECRET ?? required(env, 'OIDC_CLIENT_SECRET')),
    publicOrigin,
    webOrigin: (env.WEB_ORIGIN ?? publicOrigin).replace(/\/$/, ''),
    sessionSecret: required(env, 'SESSION_SECRET'),
    sessionKeyring: parseSessionKeyring(env.GATEWAY_SESSION_KEYRING_JSON),
    csrfSecret: env.CSRF_SECRET ?? required(env, 'SESSION_SECRET'),
    mongoUri: required(env, 'MONGO_URI'),
    mongoDb: env.MONGO_DB ?? 'idlezero',
    contextPrivateKeyPem: env.GATEWAY_CONTEXT_PRIVATE_KEY ?? readOptionalFile(env.GATEWAY_CONTEXT_PRIVATE_KEY_FILE),
    require2fa: env.REQUIRE_2FA === 'true',
    jitProvision: env.GATEWAY_JIT_PROVISION !== 'false',
    mockIdp,
    isProd,
  };
}
