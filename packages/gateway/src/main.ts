/**
 * Gateway bootstrap: config → Mongo (registry) → session store → OIDC (Keycloak discovery, or the mock IdP in
 * dev) → context signer → app → listen. Boot logs are structured one-liners at the boundary (§3.7); no secret
 * is ever logged. Keycloak discovery is retried — the gateway serves /health + machine routes while the IdP
 * warms up, and /session/login returns 503 until discovery succeeds (design §7 soft dependency).
 */
import { MongoClient } from 'mongodb';
import { buildApp } from './app';
import { loadConfig } from './config';
import { ContextSigner } from './context-signer';
import { makeCsrf } from './csrf';
import { GatewayError } from './errors';
import { KeycloakOidc, type OidcPort, type StartLogin, type VerifiedLogin } from './oidc';
import { MockOidc } from './oidc-mock';
import { OrgDirectory } from './org-directory';
import type { KcSessionDoc } from './routes/session';
import { assertNoEphemeralKeyWhileVaultConfigured, loadGatewaySecrets } from './vault-env';
// VALUE import stays RELATIVE (repo convention — see vault-env.ts).
import { assertNoRetiredSettings, mongoAuthOptions } from '../../vault-boot/src/index';
import { createSessionCrypto } from './session-crypto';
import { createGatewaySessionStore, ensureGatewayLogoutIndexes } from './session-store';
import { GatewayShutdown } from './shutdown';

/** Lazy OIDC facade: delegates once discovery lands; 503s cleanly before that (never crash-loops the edge). */
class LazyOidc implements OidcPort {
  private inner: OidcPort | null = null;
  set(port: OidcPort): void {
    this.inner = port;
  }
  private get port(): OidcPort {
    if (!this.inner) throw new GatewayError('upstream_unavailable', 'sign-in is warming up — try again shortly');
    return this.inner;
  }
  startLogin(redirectUri: string): Promise<StartLogin> {
    return this.port.startLogin(redirectUri);
  }
  completeLogin(u: URL, e: { state: string; nonce: string; codeVerifier: string }, r: string): Promise<VerifiedLogin> {
    return this.port.completeLogin(u, e, r);
  }
  endSessionUrl(hint: string | undefined, uri: string): string | null {
    return this.port.endSessionUrl(hint, uri);
  }
  verifyBackchannelLogout(t: string): ReturnType<OidcPort['verifyBackchannelLogout']> {
    return this.port.verifyBackchannelLogout(t);
  }
  refresh(t: string): ReturnType<OidcPort['refresh']> {
    return this.port.refresh(t);
  }
}

let client: MongoClient | undefined;
const shutdown = new GatewayShutdown({
  closeResources: async () => { await client?.close(); },
  log: message => console.log(JSON.stringify({ at: 'gateway.shutdown', msg: message })),
  error: message => console.error(JSON.stringify({ at: 'gateway.shutdown', msg: message })),
});
shutdown.installSignals(); // Before Vault/Mongo/OIDC boot: PID1 must handle signals even while starting.

async function main(): Promise<void> {
  // Before any secret is read: a setting name from before the rename stops the start (see retired-settings.ts).
  assertNoRetiredSettings();
  // Secrets FIRST (Wave V1): session/CSRF/OIDC-client secrets come from Vault (secret/idlezero-gateway +
  // secret/idlezero-oidc) via the shared @idlezero/vault-boot loader — fail-closed when VAULT_ADDR is set, env-only in
  // dev. Runs BEFORE loadConfig so `required(...)` sees the filled env. Key NAMES only are ever logged.
  const secrets = await loadGatewaySecrets();
  if (shutdown.stopping) return;
  console.log(JSON.stringify({ at: 'gateway.boot', msg: 'secrets loaded', source: secrets.source, keys: secrets.loaded }));
  const cfg = loadConfig();
  assertNoEphemeralKeyWhileVaultConfigured(cfg.contextPrivateKeyPem);
  // SEC-P1-006: the login travels as driver options (user name from config, password from Vault), never in the URI.
  client = new MongoClient(cfg.mongoUri, mongoAuthOptions());
  await client.connect();
  if (shutdown.stopping) return;
  const db = client.db(cfg.mongoDb);
  const dir = new OrgDirectory(db);
  await dir.ensureIndexes();
  if (shutdown.stopping) return;

  const signer = await ContextSigner.create(cfg.contextPrivateKeyPem);
  if (shutdown.stopping) return;
  if (!cfg.contextPrivateKeyPem) {
    console.log(JSON.stringify({ at: 'gateway.boot', msg: 'no GATEWAY_CONTEXT_PRIVATE_KEY — EPHEMERAL context key minted (dev only); the api must be given the printed public key to accept gateway contexts', kid: signer.kid }));
    console.log(signer.publicKeyPem);
  }

  const oidc = new LazyOidc();
  if (cfg.mockIdp) {
    oidc.set(new MockOidc());
    console.log(JSON.stringify({ at: 'gateway.boot', msg: 'MOCK IdP active (GATEWAY_MOCK_IDP) — never production' }));
  } else {
    const tryDiscover = async (attempt: number): Promise<void> => {
      if (shutdown.stopping) return;
      try {
        const discovered = await KeycloakOidc.discover(cfg.oidcIssuer, cfg.oidcClientId, cfg.oidcClientSecret);
        if (shutdown.stopping) return;
        oidc.set(discovered);
        console.log(JSON.stringify({ at: 'gateway.boot', msg: 'oidc discovery ok', issuer: cfg.oidcIssuer }));
      } catch (e) {
        if (shutdown.stopping) return;
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        console.error(JSON.stringify({ at: 'gateway.boot', msg: 'oidc discovery failed — retrying', attempt, delayMs: delay, error: (e as Error).message }));
        shutdown.retry(() => void tryDiscover(attempt + 1), delay);
      }
    };
    void tryDiscover(0);
  }

  const sessionStore = await createGatewaySessionStore(db, createSessionCrypto(cfg.sessionKeyring), shutdown);
  if (shutdown.stopping) return;
  const kcSessions = db.collection<KcSessionDoc>('gw_kc_sessions');
  await ensureGatewayLogoutIndexes(db);
  if (shutdown.stopping) return;

  const app = buildApp({ work: shutdown, cfg, oidc, dir, signer, csrf: makeCsrf(cfg.csrfSecret, cfg.isProd), sessionStore, kcSessions });
  await shutdown.listen(app, cfg.port, cfg.host);
  if (shutdown.stopping) return;
  console.log(JSON.stringify({ at: 'gateway.boot', msg: 'listening', port: cfg.port, host: cfg.host ?? 'every interface' }));
  // TRANSITIONAL (GW-12): a second listener for a LEGACY edge rule that still targets an old port (e.g. the
  // pre-existing NPM `/api → spot-api:3000`). Same app, same behavior. Remove the env once the edge is updated.
  const extra = Number(process.env.GATEWAY_EXTRA_PORT ?? 0);
  if (extra > 0 && extra !== cfg.port) {
    await shutdown.listen(app, extra, cfg.host);
    if (shutdown.stopping) return;
    console.log(JSON.stringify({ at: 'gateway.boot', msg: 'listening (legacy-compat extra port — remove after edge cut-over, GW-12)', port: extra }));
  }
}

const boot = main().catch((e) => {
  if (shutdown.stopping) return;
  console.error(JSON.stringify({ at: 'gateway.boot', msg: 'fatal boot error', error: (e as Error).message }));
  void shutdown.stop('boot-error', 1);
});
shutdown.trackBoot(boot);
