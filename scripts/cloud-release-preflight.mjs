#!/usr/bin/env node
/** Explicit read-only release metadata check, NOT a deployment/live acceptance certificate. */
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import console from 'node:console';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const roles = ['api', 'gateway', 'web'];
const digest = /^sha256:[a-f0-9]{64}$/;
const inspectFormat = '{"id":{{json .Id}},"root":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"image":{{json .Image}},"running":{{json .State.Running}}}';
export function parseArgs(args) {
  const config = {};
  for (let i = 0; i < args.length; i++) {
    const match = /^--(api|gateway|web)-(container|image)$/.exec(args[i]);
    if (!match || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('invalid arguments');
    const [, role, kind] = match, value = args[++i];
    if (config[role]?.[kind] !== undefined) throw new Error('duplicate argument');
    if (kind === 'image' ? !digest.test(value) : !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)) throw new Error('invalid value');
    (config[role] ||= {})[kind] = value;
  }
  if (roles.some(role => !config[role]?.container)) throw new Error('explicit containers required');
  return config;
}
function command(run, args, input) {
  const result = run('docker', args, { encoding: 'utf8', input, timeout: 45000, maxBuffer: 65536, stdio: ['pipe', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0 || result.signal) throw new Error('read failed');
  return JSON.parse(result.stdout);
}
// Do not forward arbitrary JSON, even from a container or an error. Values are typed and allowlisted.
export function sanitizeProbe(raw, role) {
  const out = { service: role };
  const booleans = {
    config: ['expressClientIdValid', 'expressCallbacksValid', 'awsVendorRoleValid', 'awsCredentialEnvironmentPresent', 'gcpIssuerValid', 'gcpKeyIdPresent'],
    artifacts: ['aws/connection.yaml', 'gcp/main.tf', 'gcp/variables.tf', 'gcp/outputs.tf'],
    vault: ['attempted', 'tokenMountValid', 'scopedTokenResolvable', 'addressValid', 'readFailed', 'gatewayKeyringValid', 'gcpSigningKeyValid', 'sessionSecretsValid', 'apiStorageSecretsValid'],
    mongo: ['attempted', 'replicaSet', 'writablePrimary', 'usersUniqueUsernameIndex', 'readFailed'],
  };
  if (!raw || raw.service !== role || raw.readFailed === true) return { ...out, readFailed: true };
  for (const [group, keys] of Object.entries(booleans)) {
    out[group] = Object.fromEntries(keys.filter(k => typeof raw[group]?.[k] === 'boolean').map(k => [k, raw[group][k]]));
  }
  out.vault.nonempty = Object.fromEntries(['SESSION_SECRET', 'COOKIE_SECRET', 'SECRETS_KEY', 'ADMIN_PASSWORD', 'EXPRESS_CLIENT_SECRET', 'AUTH_SSO_CLIENT_SECRET', 'GCP_WIF_SIGNING_KEY_PEM', 'GCP_WIF_SIGNING_KEYRING_JSON', 'CSRF_SECRET', 'GATEWAY_SESSION_KEYRING_JSON']
    .filter(k => typeof raw.vault?.nonempty?.[k] === 'boolean').map(k => [k, raw.vault.nonempty[k]]));
  const status = raw.vault?.httpStatus;
  if (Number.isInteger(status) && status >= 100 && status <= 599) out.vault.httpStatus = status;
  for (const k of ['gatewaySessionsTotal', 'gatewaySessionsEnvelopeCount', 'gatewayLogoutJoinsTotal', 'gatewayLogoutTtlSeconds', 'usersDuplicateUsernameGroups']) {
    const value = raw.mongo?.[k];
    if (Number.isSafeInteger(value) && value >= 0) out.mongo[k] = value;
    else if (value === null) out.mongo[k] = null;
  }
  if (role === 'api') {
    const g = raw.gcp, b = g?.bindings;
    out.gcp = Object.fromEntries(['parserAvailable', 'configured', 'valid', 'contextKeyReadComplete'].filter(k => typeof g?.[k] === 'boolean').map(k => [k, g[k]]));
    if (['legacy', 'keyring', null].includes(g?.source)) out.gcp.source = g.source;
    if (typeof g?.publicDigest === 'string' && /^[a-f0-9]{64}$/.test(g.publicDigest)) out.gcp.publicDigest = g.publicDigest;
    const kid = /^[A-Za-z0-9_-]{1,64}$/;
    for (const k of ['defaultKid', 'legacyKid']) if (typeof g?.[k] === 'string' && kid.test(g[k])) out.gcp[k] = g[k];
    if (Array.isArray(g?.keys) && g.keys.length <= 8) out.gcp.keys = g.keys.filter(k => k && kid.test(k.kid) &&
      typeof k.thumbprint === 'string' && /^[A-Za-z0-9_-]{43}$/.test(k.thumbprint) && typeof k.canSign === 'boolean').map(k => ({
        kid: k.kid, thumbprint: k.thumbprint, canSign: k.canSign,
        references: Number.isSafeInteger(b?.references?.[k.kid]) && b.references[k.kid] >= 0 ? b.references[k.kid] : null,
      }));
    out.gcp.bindings = { complete: b?.complete === true, retirementApproved: false };
    for (const k of ['orgs', 'namespaces', 'connections', 'unbound', 'missingKey', 'privateUnavailable', 'materialMismatch', 'issuerMismatch', 'invalid', 'orphanNamespaces']) {
      if (Number.isSafeInteger(b?.[k]) && b[k] >= 0) out.gcp.bindings[k] = b[k];
    }
  }
  return out;
}
export function assess(services) {
  const checks = [];
  const add = (id, pass) => checks.push({ id, status: pass === true ? 'pass' : 'blocked' });
  for (const role of roles) {
    const s = services[role];
    add(`${role}.root-and-service`, s?.rootVerified);
    add(`${role}.running`, s?.running);
    add(`${role}.candidate-image`, s?.imageMatches === true);
  }
  const api = services.api?.probe, gw = services.gateway?.probe;
  for (const [role, p] of [['api', api], ['gateway', gw]]) {
    add(`${role}.scoped-vault-read`, p?.vault?.httpStatus === 200 && p.vault.tokenMountValid && p.vault.scopedTokenResolvable && !p.vault.readFailed);
    add(`${role}.session-secrets`, p?.vault?.sessionSecretsValid);
  }
  add('api.storage-secrets', api?.vault?.apiStorageSecretsValid);
  add('azure.express-configuration', api?.config?.expressClientIdValid && api.config.expressCallbacksValid && api.vault?.nonempty?.EXPRESS_CLIENT_SECRET);
  add('azure.interactive-secret', api?.vault?.nonempty?.AUTH_SSO_CLIENT_SECRET);
  add('aws.vendor-role', api?.config?.awsVendorRoleValid);
  add('gcp.workload-identity', api?.gcp?.parserAvailable && api.gcp.valid && api.gcp.contextKeyReadComplete);
  add('gcp.signing-bindings', api?.gcp?.bindings?.complete && ['unbound', 'missingKey', 'privateUnavailable', 'materialMismatch', 'issuerMismatch', 'invalid', 'orphanNamespaces']
    .every(k => api.gcp.bindings[k] === 0));
  add('gateway.encryption-keyring', gw?.vault?.gatewayKeyringValid);
  add('gateway.csrf-secret', gw?.vault?.nonempty?.CSRF_SECRET);
  add('onboarding.templates', ['aws/connection.yaml', 'gcp/main.tf', 'gcp/variables.tf', 'gcp/outputs.tf'].every(p => api?.artifacts?.[p] === true));
  const mongo = gw?.mongo, apiMongo = api?.mongo;
  add('mongo.same-service-database', services.gateway?.databaseMatchesApi);
  add('mongo.replica-set-primary', mongo?.replicaSet && mongo.writablePrimary && !mongo.readFailed && apiMongo?.replicaSet && apiMongo.writablePrimary && !apiMongo.readFailed);
  add('mongo.logout-ttl-eight-days', mongo?.gatewayLogoutTtlSeconds === 691200 && !mongo.readFailed);
  add('mongo.session-envelope-coverage', Number.isSafeInteger(mongo?.gatewaySessionsTotal) &&
    mongo.gatewaySessionsTotal === mongo.gatewaySessionsEnvelopeCount && !mongo.readFailed);
  add('mongo.unique-usernames', apiMongo?.usersUniqueUsernameIndex && apiMongo.usersDuplicateUsernameGroups === 0 && !apiMongo.readFailed);
  return {
    verdict: checks.every(c => c.status === 'pass') ? 'METADATA-READY' : 'NOT-READY', checks,
    releaseReady: false,
    unverified: ['candidate-build-provenance', 'session-decryption-and-key-retention', 'billing-admission-backfill',
      'aws-runtime-credential-chain-and-trust', 'live-azure-aws-gcp-acceptance', 'independent-second-model-review', 'compatible-rollback-image',
      'other-runtime-configuration-and-oidc-context-keys', 'gcp-replica-config-parity-drain-and-customer-upload',
      'access-watch-old-writer-drain'],
  };
}
export function inspectRelease(config, { root, run = spawnSync, canonicalize = realpathSync, probeSource } = {}) {
  const services = {}, databaseTargets = {};
  for (const role of roles) {
    const result = services[role] = { rootVerified: false, running: false, imageMatches: null };
    try {
      const metadata = command(run, ['inspect', '--type', 'container', '--format', inspectFormat, config[role].container]);
      if (typeof metadata.root !== 'string' || canonicalize(metadata.root) !== root || metadata.service !== role ||
        typeof metadata.id !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.id)) continue;
      result.rootVerified = true;
      result.running = metadata.running === true;
      if (typeof metadata.image === 'string' && digest.test(metadata.image)) {
        result.image = metadata.image;
        if (config[role].image) result.imageMatches = metadata.image === config[role].image;
      }
      if (role !== 'web' && result.running) {
        // Pin the inspected immutable container ID, avoiding name-replacement between inspect and exec.
        const raw = command(run, ['exec', '-i', metadata.id, 'node', '-', role], probeSource);
        result.probe = sanitizeProbe(raw, role);
        if (raw?.service === role && typeof raw.mongo?.targetFingerprint === 'string' && /^[a-f0-9]{64}$/.test(raw.mongo.targetFingerprint)) {
          databaseTargets[role] = raw.mongo.targetFingerprint;
        }
      }
    } catch { result.readFailed = true; }
  }
  services.gateway.databaseMatchesApi = !!databaseTargets.api && databaseTargets.api === databaseTargets.gateway;
  return { schemaVersion: 1, root, observedAt: new Date().toISOString(), services, ...assess(services) };
}
export function main(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/cloud-release-preflight.mjs --api-container NAME --gateway-container NAME --web-container NAME [--api-image sha256:… --gateway-image sha256:… --web-image sha256:…]\nRead-only, existing scoped Vault tokens only. Missing candidate image IDs remain blocked. Exit 0 = metadata checks pass (NOT live release approval); 2 = blocked or inspection failure.');
    return 0;
  }
  try {
    const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
    const git = spawnSync('git', ['-C', resolve(here, '..'), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5000 });
    if (git.status !== 0 || git.error) throw new Error();
    const root = realpathSync(git.stdout.trim());
    if (root !== realpathSync(resolve(here, '..'))) throw new Error();
    const report = inspectRelease(parseArgs(args), { root, probeSource: readFileSync(resolve(here, 'cloud-release-probe.cjs'), 'utf8') });
    console.log(JSON.stringify(report, null, 2));
    return report.verdict === 'METADATA-READY' ? 0 : 2;
  } catch {
    console.log(JSON.stringify({ verdict: 'NOT-READY', releaseReady: false, error: 'Invalid arguments, project root, or read-only inspection; details redacted.' }));
    return 2;
  }
}
if (process.argv[1]) {
  try { if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(); }
  catch { /* Imported by a test runner without an entry file. */ }
}
