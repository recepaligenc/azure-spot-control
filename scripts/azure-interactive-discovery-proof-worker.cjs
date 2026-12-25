'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Sent to the deployed CommonJS API process via node -e. */
/* global require, module */

// Operator-only feasibility probe. Not an API endpoint or an alternate product login.
// The existing application's Entra transport/ID-token verifier perform the real exchange.
// Authorization codes and credentials remain in pipes/process memory; only fixed proof fields leave it.
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const process = require('node:process');
const { Buffer } = require('node:buffer');
const { URL, URLSearchParams } = require('node:url');
const { setTimeout, clearTimeout } = require('node:timers');
const { fetch, AbortSignal } = globalThis;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONSUMER = '9188040d-6c67-4c5b-b112-36a304b66dad';
const ARM = 'https://management.azure.com';

function validDirectory(value) {
  return typeof value === 'string' && GUID.test(value) && value.toLowerCase() !== CONSUMER;
}
function validateConfig(config) {
  if (!config || !GUID.test(config.clientId) || !validDirectory(config.bootstrapTenant)) throw new Error('invalid-public-config');
  const uri = new URL(config.redirectUri);
  if (uri.protocol !== 'https:' || uri.username || uri.password || uri.port || uri.search || uri.hash ||
      uri.pathname !== '/api/mt/azure-interactive/callback') throw new Error('invalid-public-config');
  return { clientId: config.clientId, bootstrapTenant: config.bootstrapTenant.toLowerCase(), redirectUri: uri.href };
}
function same(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function homeAccount(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^[A-Za-z0-9_+/=-]+$/.test(value)) return undefined;
  try {
    const info = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!info || typeof info.uid !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(info.uid) ||
        typeof info.utid !== 'string' || info.utid.toLowerCase() !== CONSUMER) return undefined;
    return info.uid + '.' + info.utid.toLowerCase();
  } catch { return undefined; }
}
function callbackCode(url, redirectUri, state) {
  if (typeof url !== 'string' || url.length > 32_768) throw new Error('invalid-callback');
  const u = new URL(url), expected = new URL(redirectUri);
  if (u.origin !== expected.origin || u.pathname !== expected.pathname || u.username || u.password || u.hash ||
      u.searchParams.getAll('state').length !== 1 || !same(u.searchParams.get('state'), state)) throw new Error('invalid-callback');
  if (u.searchParams.has('error')) throw new Error('provider-refused');
  const code = u.searchParams.get('code');
  if (u.searchParams.getAll('code').length !== 1 || !code || code.length > 16_384) throw new Error('invalid-callback');
  return code;
}

function createProofSession({ config: raw, identity, verifyIdToken, armGet, now = Date.now }) {
  const config = validateConfig(raw), expiresAt = now() + 10 * 60_000;
  let pending, stage = 'new', busy = false, bootstrapPersonal = false, bootstrapHome, tenantCount = 0;
  const report = (verdict, extra = {}) => ({ type: 'result', verdict, ...extra,
    productE2ePassed: false, connectionPersisted: false, cloudResourcesModified: false });
  const begin = (tenant, purpose) => {
    const state = randomBytes(32).toString('base64url'), nonce = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    pending = { tenant, purpose, state, nonce, verifier };
    const url = new URL(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri,
      response_type: 'code', response_mode: 'query', scope: 'openid profile https://management.azure.com/user_impersonation',
      state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(purpose === 'bootstrap' ? { prompt: 'select_account' } : {}) }).toString();
    return { type: 'authorize', purpose, authorizeUrl: url.href };
  };
  const list = async (token, first) => {
    let next = first; const values = []; const seen = new Set();
    for (let page = 0; next && page < 10; page++) {
      const url = new URL(next, ARM);
      if (url.origin !== ARM || url.username || url.password || url.hash || url.pathname !== new URL(first, ARM).pathname || seen.has(url.href)) {
        throw new Error('invalid-arm-page');
      }
      seen.add(url.href);
      const body = await armGet(url.href, token);
      if (now() >= expiresAt) throw new Error('expired-or-consumed');
      if (!body || !Array.isArray(body.value) || values.length + body.value.length > 1000) throw new Error('invalid-arm-page');
      values.push(...body.value);
      if (body.nextLink !== undefined && typeof body.nextLink !== 'string') throw new Error('invalid-arm-page');
      next = body.nextLink;
    }
    if (next) throw new Error('incomplete-arm-inventory');
    return values;
  };
  return {
    start() {
      if (stage !== 'new') throw new Error('already-started');
      stage = 'bootstrap'; return begin(config.bootstrapTenant, 'bootstrap');
    },
    async accept(url) {
      if (!pending || busy || now() >= expiresAt) throw new Error('expired-or-consumed');
      const p = pending;
      const code = callbackCode(url, config.redirectUri, p.state);
      pending = undefined; busy = true;
      try {
        const authority = `https://login.microsoftonline.com/${p.tenant}`;
        const result = await identity.exchangeCode({ authority, clientId: config.clientId, redirectUri: config.redirectUri,
          code, codeVerifier: p.verifier });
        const verified = verifyIdToken({ idToken: result.idToken, jwks: await identity.getJwks(authority),
          expectedClientId: config.clientId, expectedIssuerTemplate: 'https://login.microsoftonline.com/{tenantid}/v2.0', expectedNonce: p.nonce });
        if (now() >= expiresAt || verified.tid.toLowerCase() !== p.tenant || !result.accessToken ||
            !Number.isFinite(result.expiresIn) || result.expiresIn <= 0) throw new Error('invalid-authorization');
        // Only inspect this additional claim AFTER the complete existing signature/claim verification.
        const claims = JSON.parse(Buffer.from(result.idToken.split('.')[1], 'base64url').toString('utf8'));
        const personal = claims.idp === 'live.com' || claims.idp === `https://sts.windows.net/${CONSUMER}/`;
        // client_info comes ONLY from the bound code exchange over the fixed Microsoft TLS endpoint.
        // MSAL uses uid/utid for homeAccountId across tenants. Never correlate tenant-local oid/email.
        const home = homeAccount(result.clientInfo);
        if (p.purpose === 'bootstrap') {
          bootstrapPersonal = personal;
          bootstrapHome = home;
          const tenants = await list(result.accessToken, '/tenants?api-version=2022-12-01');
          const ids = [...new Set(tenants.filter(t => t && validDirectory(t.tenantId)).map(t => t.tenantId.toLowerCase()))];
          tenantCount = ids.length;
          const other = ids.find(id => id !== config.bootstrapTenant);
          if (!bootstrapPersonal || !bootstrapHome || !other) {
            stage = 'finished';
            return report('cross-tenant-msa-proof-missing', { personalIdentityVerified: bootstrapPersonal, tenantCount, differentTenantDiscovered: Boolean(other) });
          }
          stage = 'resource'; return begin(other, 'resource');
        }
        if (p.purpose !== 'resource' || stage !== 'resource' || p.tenant === config.bootstrapTenant) throw new Error('invalid-proof-phase');
        if (!personal || !home || !same(home, bootstrapHome)) throw new Error('different-personal-account');
        const subscriptions = (await list(result.accessToken, '/subscriptions?api-version=2022-12-01'))
          .filter(s => s && typeof s.subscriptionId === 'string' && GUID.test(s.subscriptionId) && s.state === 'Enabled');
        if (!subscriptions.length) {
          stage = 'finished';
          return report('resource-subscription-proof-missing', { personalIdentityVerified: bootstrapPersonal, tenantCount, differentTenantDiscovered: true });
        }
        const groups = await list(result.accessToken, `/subscriptions/${subscriptions[0].subscriptionId}/resourcegroups?api-version=2021-04-01`);
        stage = 'finished';
        return report('provider-discovery-proven', { personalIdentityVerified: bootstrapPersonal, tenantCount,
          samePersonalAccountVerified: true, differentTenantDiscovered: true, enabledSubscriptionCount: subscriptions.length, resourceGroupCount: groups.length });
      } finally { busy = false; }
    },
  };
}

async function runWorker() {
  // This program is passed to `docker exec -i <api> node -e <source>`. The existing API container
  // is the only process that can read its application secret. No credential is sent to the host/browser.
  // Bound the remote process itself; terminating the host's `docker exec` client is insufficient.
  const lifetime = setTimeout(() => {
    process.stdout.write('{"type":"result","verdict":"provider-proof-not-completed","productE2ePassed":false}\n', () => process.exit(1));
  }, 10 * 60_000);
  try {
  require('reflect-metadata');
  const { EntraOidcProvider, entraJson, entraClientSecret } = require(process.cwd() + '/dist/api/src/auth/oidc/entra-oidc.provider.js');
  const { verifyIdToken } = require(process.cwd() + '/dist/api/src/auth/oidc/id-token-validator.js');
  const { loadVaultSecretsIntoEnv } = require(process.cwd() + '/dist/vault-boot/src/vault-secrets.js');
  const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
  let session;
  for await (const line of lines) {
    try {
      if (line.length > 40_000) throw new Error('invalid-input');
      const input = JSON.parse(line);
      let output;
      if (!session && input.type === 'start') {
        const config = validateConfig(input.config);
        if (config.clientId !== process.env.AUTH_SSO_CLIENT_ID || config.redirectUri !== process.env.AZURE_INTERACTIVE_REDIRECT_URI) throw new Error('configuration-mismatch');
        await loadVaultSecretsIntoEnv({ reads: [{ path: 'idlezero-api', required: ['AUTH_SSO_CLIENT_SECRET'] }], allowRootFallback: false },
          (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }));
        const provider = new EntraOidcProvider();
        session = createProofSession({ config, identity: {
          getJwks: authority => provider.getJwks(authority),
          exchangeCode: async input => {
            // The proof requests MSAL's client_info extension for cross-tenant account continuity.
            // This does not change the deployed product's provider or persist a Microsoft identifier.
            const body = new URLSearchParams({ client_id: config.clientId, client_secret: entraClientSecret(),
              grant_type: 'authorization_code', code: input.code, code_verifier: input.codeVerifier,
              redirect_uri: config.redirectUri, client_info: '1' });
            const tokens = await entraJson(new URL(`${input.authority}/oauth2/v2.0/token`), { method: 'POST', body });
            if (typeof tokens.id_token !== 'string' || typeof tokens.access_token !== 'string' ||
                !tokens.access_token || tokens.access_token.length > 65_536 || !Number.isFinite(tokens.expires_in) ||
                tokens.expires_in <= 0 || tokens.expires_in > 86_400) throw new Error('invalid-authorization');
            return { idToken: tokens.id_token, accessToken: tokens.access_token, expiresIn: tokens.expires_in, clientInfo: tokens.client_info };
          },
        }, verifyIdToken,
          armGet: async (url, token) => {
            const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
            if (!response.ok) throw new Error('arm-read-failed');
            const text = await response.text();
            if (text.length > 1_000_000) throw new Error('invalid-arm-page');
            return JSON.parse(text);
          } });
        output = session.start();
      } else if (session && input.type === 'callback') output = await session.accept(input.url);
      else throw new Error('invalid-input');
      process.stdout.write(JSON.stringify(output) + '\n');
      if (output.type === 'result') break;
    } catch {
      // Never serialize upstream exception messages, input, response bodies or OAuth values.
      process.stdout.write(JSON.stringify({ type: 'result', verdict: 'provider-proof-not-completed', productE2ePassed: false,
        connectionPersisted: false, cloudResourcesModified: false }) + '\n');
      break;
    }
  }
  lines.close();
  } finally { clearTimeout(lifetime); }
}

module.exports = { validateConfig, callbackCode, createProofSession, homeAccount };
if (require.main === module || process.env.SPOT_DISCOVERY_PROOF_WORKER === 'true') {
  runWorker().catch(() => { process.stdout.write('{"type":"result","verdict":"worker-unavailable","productE2ePassed":false}\n'); process.exitCode = 1; });
}
