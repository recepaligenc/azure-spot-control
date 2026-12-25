/* Read-only container probe. The host must verify canonical Compose root/service before execution.
 * No login/renew, provider requests, database writes, or secret values in output. */
/* global require, module, process, console, URL, Buffer, fetch, AbortSignal */
/* eslint @typescript-eslint/no-require-imports: off -- Executed as CommonJS through node stdin inside the target image. */
const fs = require('node:fs');
const crypto = require('node:crypto');

function validHttps(value, originOnly = false) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && (!originOnly || u.pathname === '/');
  } catch { return false; }
}
function validKeyring(raw) {
  try {
    if (typeof raw !== 'string' || raw.length > 8192) return false;
    const x = JSON.parse(raw), kid = /^[A-Za-z0-9_-]{1,32}$/;
    if (!x || Array.isArray(x) || !x.keys || typeof x.keys !== 'object' || Array.isArray(x.keys)) return false;
    const entries = Object.entries(x.keys), values = entries.map(e => e[1]);
    return typeof x.activeKid === 'string' && kid.test(x.activeKid) && entries.length > 0 && entries.length <= 8 &&
      Object.hasOwn(x.keys, x.activeKid) && new Set(values).size === entries.length && entries.every(([k, v]) =>
        kid.test(k) && typeof v === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(v) &&
        Buffer.from(v, 'base64').length === 32 && Buffer.from(v, 'base64').toString('base64') === v);
  } catch { return false; }
}
/** Bounded, read-only reference evidence. Never authorizes key removal: callers must drain writers
 * and re-scan before retirement. Include suspended orgs and orphan physical namespaces. */
async function scanGcpSigningBindings(db, metadata, limits = {}) {
  const maxOrgs = limits.maxOrgs ?? 1000, maxConnections = limits.maxConnections ?? 10000;
  const out = { complete: false, retirementApproved: false, orgs: 0, namespaces: 0, connections: 0,
    unbound: 0, missingKey: 0, privateUnavailable: 0, materialMismatch: 0, issuerMismatch: 0,
    invalid: 0, orphanNamespaces: 0, references: Object.fromEntries(metadata.keys.map(k => [k.kid, 0])) };
  const deadline = Date.now() + 10000, options = { maxTimeMS: 2000 };
  const bounded = async (cursor, limit) => {
    const rows = [];
    try {
      if (Date.now() >= deadline) throw new Error('scan-timeout');
      for await (const row of cursor) {
        rows.push(row);
        if (rows.length > limit || Date.now() >= deadline) throw new Error('scan-limit');
      }
    }
    finally { await cursor.close(); }
    if (Date.now() >= deadline) throw new Error('scan-timeout');
    return rows;
  };
  try {
    const orgs = await bounded(db.collection('orgs').find({}, { ...options, projection: { _id: 1 } }).sort({ _id: 1 }).limit(maxOrgs + 1), maxOrgs);
    const ids = new Set();
    for (const org of orgs) {
      if (typeof org._id !== 'string' || !/^[a-z0-9]{1,170}$/i.test(org._id)) throw new Error('invalid-org');
      ids.add(org._id);
    }
    out.orgs = ids.size;
    const names = await bounded(db.listCollections({ name: /^o_.*_cloud_connections$/ }, { ...options, nameOnly: true }), maxOrgs);
    const namespaces = new Map([...ids].map(id => [`o_${id}_cloud_connections`, id]));
    for (const row of names) {
      const match = /^o_([a-z0-9]{1,170})_cloud_connections$/i.exec(row.name);
      if (!match) throw new Error('invalid-namespace');
      if (!ids.has(match[1])) out.orphanNamespaces++;
      namespaces.set(row.name, match[1]);
    }
    if (namespaces.size > maxOrgs) throw new Error('scan-limit');
    const byKid = new Map(metadata.keys.map(k => [k.kid, k]));
    for (const [name, orgId] of namespaces) {
      const rows = await bounded(db.collection(name).find({ provider: 'gcp', status: { $ne: 'disconnected' } }, {
        ...options, projection: { _id: 1, orgId: 1, status: 1, generation: 1, 'gcp.issuer': 1, 'gcp.signingKey': 1 },
      }).sort({ _id: 1 }).limit(maxConnections - out.connections + 1), maxConnections - out.connections);
      out.namespaces++;
      for (const row of rows) {
        out.connections++;
        if (row.orgId !== orgId || typeof row._id !== 'string' || !/^cc[0-9a-f]{24}$/.test(row._id) ||
          !['pending', 'connected', 'error'].includes(row.status) || !Number.isSafeInteger(row.generation) || row.generation < 1) out.invalid++;
        if (row.gcp?.issuer !== metadata.issuer) out.issuerMismatch++;
        const pin = row.gcp?.signingKey;
        if (!pin) { out.unbound++; continue; }
        if (typeof pin.kid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(pin.kid) ||
          typeof pin.jwkThumbprint !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(pin.jwkThumbprint)) { out.invalid++; continue; }
        const key = byKid.get(pin.kid);
        if (!key) { out.missingKey++; continue; }
        out.references[key.kid]++;
        if (!key.canSign) out.privateUnavailable++;
        if (key.thumbprint !== pin.jwkThumbprint) out.materialMismatch++;
      }
    }
    out.complete = true;
  } catch { /* Bounds, read failures and malformed metadata must stay incomplete. */ }
  return out;
}
async function probe(mode, deps = {}) {
  if (!['api', 'gateway'].includes(mode)) throw new Error('invalid-service');
  const env = deps.env || process.env, read = deps.readFile || fs.readFileSync;
  const exists = deps.exists || fs.existsSync, fetcher = deps.fetch || fetch;
  const out = { service: mode, config: {}, vault: { attempted: false }, artifacts: {} };
  let vaultData = {}, signingMetadata, contextPublicKey;
  let contextReadComplete = false;
  if (mode === 'api') {
    for (const p of ['aws/connection.yaml', 'gcp/main.tf', 'gcp/variables.tf', 'gcp/outputs.tf']) {
      out.artifacts[p] = exists('/app/infra/onboarding/' + p);
    }
    const canonical = env.EXPRESS_CLIENT_ID?.trim(), alias = env.EXPRESS_APP_CLIENT_ID?.trim();
    out.config.expressClientIdValid = !!(canonical || alias) && !(canonical && alias && canonical !== alias);
    out.config.expressCallbacksValid = validHttps(env.EXPRESS_CODE_REDIRECT_URI) && validHttps(env.EXPRESS_CONSENT_REDIRECT_URI) &&
      (!env.EXPRESS_HANDOFF_CODE_REDIRECT_URI || validHttps(env.EXPRESS_HANDOFF_CODE_REDIRECT_URI)) &&
      (!env.APP_BASE_URL || validHttps(env.APP_BASE_URL, true)) &&
      (!env.EXPRESS_CREDENTIAL_REF || env.EXPRESS_CREDENTIAL_REF === 'vault:idlezero-api:EXPRESS_CLIENT_SECRET');
    out.config.awsVendorRoleValid = /^arn:aws:iam::[0-9]{12}:role\/(?:[A-Za-z0-9+=,.@_-]+\/)*[A-Za-z0-9+=,.@_-]+$/.test(env.AWS_VENDOR_ROLE_ARN || '');
    // Absence here does NOT disprove workload/instance credentials. No AWS metadata endpoint is called.
    out.config.awsCredentialEnvironmentPresent = ['AWS_ACCESS_KEY_ID', 'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE',
      'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI'].some(k => !!env[k]);
    out.config.gcpIssuerValid = validHttps(env.GCP_WIF_ISSUER) && !env.GCP_WIF_ISSUER.endsWith('/');
    out.config.gcpKeyIdPresent = !!env.GCP_WIF_KEY_ID?.trim();
  }
  const file = `/vault-${mode}/idlezero-${mode}-token.txt`;
  out.vault.tokenMountValid = env.VAULT_CREDENTIALS_FILE === file;
  let token;
  if (out.vault.tokenMountValid) {
    try { token = read(file, 'utf8').match(/^SCOPED_TOKEN=(.+)$/m)?.[1]?.trim(); } catch { /* missing mount */ }
  }
  out.vault.scopedTokenResolvable = !!token;
  let address;
  try {
    const u = new URL(env.VAULT_ADDR);
    if (['http:', 'https:'].includes(u.protocol) && ['vault', '127.0.0.1', 'localhost'].includes(u.hostname) &&
      !u.username && !u.password && !u.search && !u.hash && u.pathname === '/') address = u.origin;
  } catch { /* invalid address */ }
  out.vault.addressValid = !!address;
  if (token && address) {
    out.vault.attempted = true;
    try {
      const response = await fetcher(`${address}/v1/secret/data/idlezero-${mode}`, {
        method: 'GET', headers: { 'X-Vault-Token': token }, redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      out.vault.httpStatus = response.status;
      if (response.ok) {
        const d = (await response.json())?.data?.data || {};
        vaultData = d;
        const fields = mode === 'api' ? ['SESSION_SECRET', 'CSRF_SECRET', 'COOKIE_SECRET', 'SECRETS_KEY', 'ADMIN_PASSWORD', 'EXPRESS_CLIENT_SECRET', 'AUTH_SSO_CLIENT_SECRET', 'GCP_WIF_SIGNING_KEY_PEM', 'GCP_WIF_SIGNING_KEYRING_JSON'] :
          ['SESSION_SECRET', 'CSRF_SECRET', 'GATEWAY_SESSION_KEYRING_JSON'];
        out.vault.nonempty = Object.fromEntries(fields.map(k => [k, typeof d[k] === 'string' && d[k].trim().length > 0]));
        out.vault.sessionSecretsValid = ['SESSION_SECRET', 'CSRF_SECRET', ...(mode === 'api' ? ['COOKIE_SECRET'] : [])]
          .every(k => typeof d[k] === 'string' && d[k].length >= 32);
        if (mode === 'api') {
          const key = typeof d.SECRETS_KEY === 'string' ? d.SECRETS_KEY.replace(/^base64:/, '') : '';
          out.vault.apiStorageSecretsValid = typeof d.ADMIN_PASSWORD === 'string' && d.ADMIN_PASSWORD.trim().length > 0 &&
            /^[A-Za-z0-9+/]{43}=$/.test(key) && Buffer.from(key, 'base64').length === 32 && Buffer.from(key, 'base64').toString('base64') === key;
        }
        if (mode === 'gateway') out.vault.gatewayKeyringValid = validKeyring(d.GATEWAY_SESSION_KEYRING_JSON);

      }
      if (mode === 'api') {
        // Boot also consumes this optional path. Omitting it can accept a GCP key reused by gateway context.
        const context = await fetcher(`${address}/v1/secret/data/idlezero-context-public`, {
          method: 'GET', headers: { 'X-Vault-Token': token }, redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (context.status === 404) contextReadComplete = true;
        else if (context.ok) {
          const value = (await context.json())?.data?.data?.publicPem;
          if (env.GATEWAY_CONTEXT_PUBLIC_KEY !== undefined || value == null || String(value) === '') contextReadComplete = true;
          else if (/^-----BEGIN [A-Z0-9 ]+-----[\s\S]+-----END [A-Z0-9 ]+-----\s*$/.test(String(value))) {
            contextPublicKey = String(value); contextReadComplete = true;
          }
        }
      }
    } catch { out.vault.readFailed = true; }
  }
  if (mode === 'api') {
    out.gcp = { parserAvailable: false, configured: false, valid: false, contextKeyReadComplete: contextReadComplete };
    try {
      const metadata = deps.signingMetadata || require('/app/packages/api/dist/api/src/providers/gcp/gcp-signing-keyring.js').gcpSigningConfigurationMetadata;
      out.gcp.parserAvailable = true;
      const effective = { ...env };
      if (effective.GATEWAY_CONTEXT_PUBLIC_KEY === undefined && contextPublicKey !== undefined) effective.GATEWAY_CONTEXT_PUBLIC_KEY = contextPublicKey;
      // Same semantics as the boot loader: even explicit empty env wins. Issuer/kid are env-only.
      for (const field of ['GCP_WIF_SIGNING_KEY_PEM', 'GCP_WIF_SIGNING_KEYRING_JSON']) {
        if (effective[field] === undefined && vaultData[field] != null && String(vaultData[field]) !== '') effective[field] = String(vaultData[field]);
      }
      signingMetadata = metadata(effective);
      out.gcp = { ...out.gcp, ...signingMetadata };
      // Kept for existing metadata consumers; this now validates the effective full signing configuration.
      out.vault.gcpSigningKeyValid = signingMetadata.valid === true;
    } catch { out.vault.gcpSigningKeyValid = false; }
  }
  {
    out.mongo = { attempted: false };
    let uriValid = false;
    try {
      const u = new URL(env.MONGO_URI);
      uriValid = u.protocol === 'mongodb:' && ['db', 'localhost', '127.0.0.1'].includes(u.hostname) &&
        typeof env.MONGO_DB === 'string' && /^[A-Za-z0-9_-]{1,63}$/.test(env.MONGO_DB);
      if (uriValid) out.mongo.targetFingerprint = crypto.createHash('sha256').update(JSON.stringify([u.hostname, u.port || '27017', env.MONGO_DB])).digest('hex');
    } catch { /* invalid URI */ }
    if (uriValid) {
      const MongoClient = deps.MongoClient || require('mongodb').MongoClient;
      const client = new MongoClient(env.MONGO_URI, { serverSelectionTimeoutMS: 5000, socketTimeoutMS: 5000, connectTimeoutMS: 5000 });
      out.mongo.attempted = true;
      try {
        await client.connect();
        const db = client.db(env.MONGO_DB), options = { maxTimeMS: 5000 };
        const hello = await db.command({ hello: 1, maxTimeMS: 5000 });
        out.mongo.replicaSet = !!hello.setName;
        out.mongo.writablePrimary = !!hello.isWritablePrimary;
        out.mongo.gatewaySessionsTotal = await db.collection('gw_sessions').countDocuments({}, options);
        out.mongo.gatewaySessionsEnvelopeCount = await db.collection('gw_sessions').countDocuments({ session: { $type: 'string', $regex: '^gw-session:v1:' } }, options);
        // Envelope presence alone does not prove decryptability; the migration verifier remains mandatory.
        out.mongo.gatewayLogoutJoinsTotal = await db.collection('gw_kc_sessions').countDocuments({}, options);
        const indexes = await db.collection('gw_kc_sessions').listIndexes(options).toArray().catch(e => e.code === 26 ? [] : Promise.reject(e));
        const ttl = indexes.find(x => Object.keys(x.key).length === 1 && x.key.createdAt === 1 && !x.partialFilterExpression);
        out.mongo.gatewayLogoutTtlSeconds = Number.isSafeInteger(ttl?.expireAfterSeconds) ? ttl.expireAfterSeconds : null;
        if (mode === 'api') {
          out.mongo.usersUniqueUsernameIndex = (await db.collection('users').listIndexes(options).toArray())
            .some(x => Object.keys(x.key).length === 1 && x.key.username === 1 && x.unique === true && !x.partialFilterExpression && !x.sparse);
          const dup = await db.collection('users').aggregate([
            { $group: { _id: '$username', count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $count: 'groups' },
          ], { ...options, allowDiskUse: false }).toArray();
          out.mongo.usersDuplicateUsernameGroups = dup[0]?.groups || 0;
          if (signingMetadata?.valid) out.gcp.bindings = await scanGcpSigningBindings(db, signingMetadata);
        }
      } catch { out.mongo.readFailed = true; }
      finally { await client.close().catch(() => {}); }
    }
  }
  return out;
}
module.exports = { probe, validKeyring, scanGcpSigningBindings };
if (require.main === module || (module.id === '[stdin]' && process.argv[1] === '-')) {
  probe(process.argv[2]).then(out => console.log(JSON.stringify(out))).catch(() => {
    console.log(JSON.stringify({ readFailed: true, detailsRedacted: true })); process.exitCode = 1;
  });
}
