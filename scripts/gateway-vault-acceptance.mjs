#!/usr/bin/env node
// Disposable real-Vault acceptance of the compiled gateway boot consumer. Never uses deployment credentials.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const bootPath = join(root, 'packages/gateway/dist/gateway/src/vault-env.js');
const { loadGatewaySecrets, assertNoEphemeralKeyWhileVaultConfigured } = require(bootPath);
const { loadConfig } = require(join(root, 'packages/gateway/dist/gateway/src/config.js'));
const { createSessionCrypto } = require(join(root, 'packages/gateway/dist/gateway/src/session-crypto.js'));
const port = Number(process.env.GATEWAY_VAULT_TEST_PORT || 6516);
assert(Number.isInteger(port) && port >= 6500 && port <= 21099, 'Test port must be in 6500–21099');
const addr = `http://127.0.0.1:${port}`;
const name = `idlezero-gateway-vault-test-${randomUUID()}`;
const scratch = mkdtempSync(join(tmpdir(), 'idlezero-gateway-vault-'));
const adminToken = randomBytes(32).toString('hex');
const checks = [];
let started = false;
let failure;
let cleaned = false;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 }).trim();
const request = (path, token, method = 'GET', body) => fetch(`${addr}/v1/${path}`, {
  method, headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
});
async function admin(path, method = 'GET', body) {
  const response = await request(path, adminToken, method, body);
  assert(response.ok, `Fixture setup ${method} ${path} HTTP${response.status}`);
  return response.status === 204 ? null : response.json();
}
const seed = (path, data) => admin(`secret/data/${path}`, 'POST', { data });
const baseEnv = () => ({ NODE_ENV: 'production', VAULT_ADDR: addr, VAULT_CREDENTIALS_FILE: join(scratch, 'scoped'), PUBLIC_ORIGIN: 'https://gateway.example.invalid', API_TARGET: 'http://api.invalid', OIDC_ISSUER: 'https://gateway.example.invalid/auth/realms/idlezero', MONGO_URI: 'mongodb://unused.invalid/fixture', MONGO_DB: 'fixture' });
async function boot(extra = {}) {
  const env = { ...baseEnv(), ...extra };
  const source = await loadGatewaySecrets(env);
  assert.equal(source.source, 'vault');
  const cfg = loadConfig(env);
  assertNoEphemeralKeyWhileVaultConfigured(cfg.contextPrivateKeyPem, env);
  return { env, cfg };
}
try {
  writeFileSync(join(scratch, 'env'), `VAULT_DEV_ROOT_TOKEN_ID=${adminToken}\nVAULT_DEV_LISTEN_ADDRESS=0.0.0.0:8200\n`, { mode: 0o600 });
  docker('run', '-d', '--rm', '--network', 'bridge', '--name', name, '--publish', `127.0.0.1:${port}:8200`, '--env-file', join(scratch, 'env'), 'hashicorp/vault:1.15', 'server', '-dev');
  started = true;
  const deadline = Date.now() + 30000;
  while (true) {
    try { const r = await fetch(`${addr}/v1/sys/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) break; } catch { /* bounded startup */ }
    assert(Date.now() < deadline, 'Fixture Vault startup timeout');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const source = readFileSync(join(root, 'infra/vault/vault-init.sh'), 'utf8');
  const policy = source.match(/vault policy write idlezero-gateway - <<'HCL'\n([\s\S]*?)\nHCL/)?.[1];
  assert(policy, 'Cannot find deployment gateway policy');
  await admin('sys/policies/acl/idlezero-gateway', 'PUT', { policy });
  await admin('sys/auth/approle', 'POST', { type: 'approle' });
  await admin('auth/approle/role/idlezero-gateway', 'POST', { token_policies: ['idlezero-gateway'], token_ttl: '1h' });
  const roleId = (await admin('auth/approle/role/idlezero-gateway/role-id')).data.role_id;
  const secretId = (await admin('auth/approle/role/idlezero-gateway/secret-id', 'POST', {})).data.secret_id;
  const login = await request('auth/approle/login', '', 'POST', { role_id: roleId, secret_id: secretId });
  assert(login.ok, 'Fixture AppRole login failed');
  const scoped = (await login.json()).auth.client_token;
  writeFileSync(join(scratch, 'scoped'), `SCOPED_TOKEN=${scoped}\nVAULT_ROLE_ID=${roleId}\nVAULT_SECRET_ID=${secretId}\n`, { mode: 0o600 });
  const a = randomBytes(32).toString('base64'), b = randomBytes(32).toString('base64');
  const ringA = { activeKid: 'a', keys: { a } };
  const gateway = { SESSION_SECRET: randomBytes(40).toString('base64'), CSRF_SECRET: randomBytes(40).toString('base64'), GATEWAY_SESSION_KEYRING_JSON: JSON.stringify(ringA) };
  const oidc = { OIDC_CLIENT_SECRET: randomBytes(40).toString('base64') };
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const envDecoys = { ...gateway, ...oidc, GATEWAY_CONTEXT_PRIVATE_KEY: privateKey };
  const rejectLoader = (extra, expected) => assert.rejects(loadGatewaySecrets({ ...baseEnv(), ...envDecoys, ...extra }), expected);
  await seed('idlezero-gateway', gateway); await seed('idlezero-oidc', oidc); await seed('idlezero-gateway-context', { privatePem: privateKey });
  await seed('idlezero-api', { sentinel: 'fixture-only' }); await seed('idlezero-keycloak', { sentinel: 'fixture-only' });
  const loaded = await boot(); assert.equal(loaded.env.OIDC_CLIENT_SECRET, oidc.OIDC_CLIENT_SECRET); assert.equal(loaded.env.GATEWAY_CONTEXT_PRIVATE_KEY, privateKey); checks.push('compiled production boot loads own secrets/context using actual scoped AppRole policy');
  for (const path of ['secret/data/idlezero-api', 'secret/data/idlezero-keycloak', 'secret/data/orgs/other/accounts/foreign', 'sys/policies/acl']) {
    assert.equal((await request(path, scoped)).status, 403, `Scope denial ${path}`); checks.push(`scoped read denied: ${path}`);
  }
  assert.equal((await request('secret/data/idlezero-gateway', scoped, 'POST', { data: {} })).status, 403); checks.push('gateway cannot overwrite its own secret');
  assert.equal((await request('auth/token/create', scoped, 'POST', {})).status, 403); checks.push('gateway cannot mint privileged tokens');
  await boot({ VAULT_TOKEN: 'fixture-expired-token' }); checks.push('expired token self-heals once through the scoped AppRole');
  writeFileSync(join(scratch, 'root-only'), `ROOT_TOKEN=${adminToken}\n`, { mode: 0o600 });
  await rejectLoader({ VAULT_CREDENTIALS_FILE: join(scratch, 'root-only') }, /no token could be resolved/); checks.push('root-only credentials file is rejected rather than used as fallback');
  await rejectLoader({ VAULT_CREDENTIALS_FILE: join(scratch, 'missing') }, /no token could be resolved/); checks.push('configured Vault without credentials fails closed');
  for (const field of ['SESSION_SECRET', 'CSRF_SECRET', 'GATEWAY_SESSION_KEYRING_JSON']) {
    const bad = { ...gateway }; delete bad[field]; await seed('idlezero-gateway', bad); await assert.rejects(boot()); checks.push(`missing required ${field} fails boot`);
  }
  await seed('idlezero-gateway', gateway); await seed('idlezero-oidc', {}); await assert.rejects(boot()); checks.push('missing OIDC secret fails boot'); await seed('idlezero-oidc', oidc);
  await seed('idlezero-gateway-context', { privatePem: 'invalid-fixture-pem' }); await assert.rejects(boot()); checks.push('malformed context key fails boot'); await seed('idlezero-gateway-context', { privatePem: privateKey });
  await seed('idlezero-gateway', { ...gateway, GATEWAY_SESSION_KEYRING_JSON: '{}' }); await assert.rejects(boot()); checks.push('malformed session keyring fails config'); await seed('idlezero-gateway', gateway);
  const ciphertext = await createSessionCrypto((await boot()).cfg.sessionKeyring).encrypt('fixture payload');
  await seed('idlezero-gateway', { ...gateway, GATEWAY_SESSION_KEYRING_JSON: JSON.stringify({ activeKid: 'a', keys: { a, b } }) });
  const compatible = createSessionCrypto((await boot()).cfg.sessionKeyring); assert.equal(await compatible.decrypt(ciphertext), 'fixture payload'); checks.push('reader rollout with old+new keys retains old session');
  await seed('idlezero-gateway', { ...gateway, GATEWAY_SESSION_KEYRING_JSON: JSON.stringify({ activeKid: 'b', keys: { a, b } }) });
  const rotated = createSessionCrypto((await boot()).cfg.sessionKeyring), next = await rotated.encrypt('fixture payload'); assert(next.startsWith('gw-session:v1:b:')); assert.equal(await rotated.decrypt(ciphertext), 'fixture payload'); assert.equal(await compatible.decrypt(next), 'fixture payload'); checks.push('new active key writes b; compatible rollback reader still reads both');
  await seed('idlezero-gateway', { ...gateway, GATEWAY_SESSION_KEYRING_JSON: JSON.stringify({ activeKid: 'b', keys: { b } }) });
  await assert.rejects(createSessionCrypto((await boot()).cfg.sessionKeyring).decrypt(ciphertext)); checks.push('retired key cannot restore an old session');
  await assert.rejects(rotated.decrypt('plaintext fixture')); await assert.rejects(rotated.decrypt(next.slice(0, -8) + 'AAAAAAAA')); checks.push('plaintext and tampered sessions remain refused');
  await admin('sys/seal', 'PUT', {}); await rejectLoader({}, /Vault read .*HTTP 503/); checks.push('sealed Vault fails boot instead of falling back to environment');
} catch (error) { failure = error.message; }
finally {
  try { if (started || docker('ps', '-aq', '--filter', `name=^/${name}$`)) docker('rm', '--force', name); cleaned = !docker('ps', '-aq', '--filter', `name=^/${name}$`); } catch { cleaned = false; }
  rmSync(scratch, { recursive: true, force: true });
  const result = { result: failure || !cleaned ? 'FAIL' : 'PASS', observedAt: new Date().toISOString(), checks, checkCount: checks.length, ...(failure ? { failure } : {}), cleanup: { containerRemoved: cleaned, privateCredentialsDirectoryRemoved: true }, inputs: { bootModuleSha256: createHash('sha256').update(readFileSync(bootPath)).digest('hex'), gatewayPolicySource: 'infra/vault/vault-init.sh' }, scope: 'Disposable real Vault and actual compiled gateway loader/config/crypto; fresh consumer instances, not live deployment secret rotation or provider login. No real deployment secrets read or modified.' };
  const out = process.argv[2]; if (out) writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2)); if (result.result !== 'PASS') process.exitCode = 1;
}
