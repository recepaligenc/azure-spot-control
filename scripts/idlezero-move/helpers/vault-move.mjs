// vault-move.mjs — the secret-store part of scripts/idlezero-move (OSS-P2-005, wave 3, plan section 5 steps 2, 3, 7).
//
// Runs inside a stock node container on the private network the move tool creates; the secret store answers at
// http://vault:8200 and runs on the COPY of the volume, never on the source. The root token and the unseal keys are
// read from the credentials volume (mounted at /creds); they are never printed, and neither is any stored value:
// the manifest holds field NAMES and a keyed checksum of each value. The last line of output is `RESULT <json>`.
//
// Commands (env CMD): age · manifest · migrate · render-db-secrets · render-kc-env · write-record · record-state · set-state · verify
import { readFileSync, writeFileSync, renameSync, existsSync, chownSync, chmodSync } from 'node:fs';
import { createHmac } from 'node:crypto';

const ADDR = process.env.VAULT_ADDR ?? 'http://vault:8200';
const OLD = process.env.OLD_PREFIX ?? 'spot'; // rename-keep
const NEW = process.env.NEW_PREFIX ?? 'idlezero';
/** `reverse`: OLD_PREFIX and NEW_PREFIX are swapped by the tool, and what only the new names know is taken off. */
const REVERSE = process.env.REVERSE === '1';
/** The 9 product paths and the 7 policies/roles the start script creates (infra/vault/vault-init.sh). */
const PATHS = ['api', 'gateway', 'oidc', 'gateway-context', 'context-public', 'keycloak', 'aws-adapter', 'assistant-bridge', 'mongo'];
const ROLES = ['gateway', 'keys-init', 'keycloak', 'aws-adapter', 'assistant-bridge', 'mongo', 'api'];
/** A copy the start script keeps, and the source it must equal: [copy path, copy field, source path, source field,
 *  whether the start script makes a differing copy equal again at each start (it leaves the last two alone)]. */
const COPIES = [
  ['api', 'MONGO_PASSWORD', 'mongo', 'API_PASSWORD', true],
  ['gateway', 'MONGO_PASSWORD', 'mongo', 'GATEWAY_PASSWORD', true],
  ['api', 'AWS_ADAPTER_SERVICE_CREDENTIAL', 'aws-adapter', 'SERVICE_CREDENTIAL', false],
  ['api', 'ASSISTANT_BRIDGE_TOKEN', 'assistant-bridge', 'BRIDGE_TOKEN', false],
];
const DATABASE_FIELDS = ['KEYFILE', 'ROOT_PASSWORD', 'API_PASSWORD', 'GATEWAY_PASSWORD'];
/** Every key a KV-v2 metadata answer of Vault 1.15 carries. Another key means settings this tool cannot carry over. */
const KNOWN_METADATA = new Set(['cas_required', 'created_time', 'current_version', 'custom_metadata', 'delete_version_after', 'max_versions', 'oldest_version', 'updated_time', 'versions']);
const CARRIED_SETTINGS = ['max_versions', 'cas_required', 'delete_version_after', 'custom_metadata'];

/** JSON with every object's keys in a fixed order: the manifest file is stored with sorted keys, so a comparison
 *  must never depend on the order in which a server happened to list them. */
const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value === undefined ? null : value);
};

class Refusal extends Error {}
const refuse = (why) => { throw new Refusal(why); };
const say = (line) => console.log(`  ${line}`);

function credentials() {
  for (const prefix of [NEW, OLD]) {
    const file = `/creds/${prefix}-vault-keys.txt`;
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const get = (name) => (new RegExp(`^${name}=(.+)$`, 'm').exec(text) ?? [])[1];
    const keys = [1, 2, 3].map((i) => get(`UNSEAL_KEY_${i}`));
    const token = get('ROOT_TOKEN');
    if (!token || keys.some((k) => !k)) refuse(`the credentials file ${file} does not hold a root token and three unseal keys`);
    return { file, prefix, token, keys };
  }
  return refuse('no credentials file in the credentials volume (neither the new nor the old name)');
}

let TOKEN;
async function vault(method, path, body, okStatuses = [200, 204]) {
  const res = await fetch(`${ADDR}/v1/${path}`, {
    method,
    headers: { ...(TOKEN ? { 'x-vault-token': TOKEN } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!okStatuses.includes(res.status)) {
    // Vault's error text names paths and reasons, never stored values.
    const text = (await res.text()).slice(0, 300);
    throw new Error(`secret store answered ${res.status} to ${method} ${path}: ${text}`);
  }
  if (res.status === 204 || res.status === 404) return { status: res.status, data: null };
  const json = await res.json().catch(() => ({}));
  return { status: res.status, data: json.data ?? null, raw: json };
}

async function unseal() {
  const creds = credentials();
  for (let i = 0; i < 60; i += 1) {
    try {
      const health = await fetch(`${ADDR}/v1/sys/seal-status`);
      if (health.ok) break;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 59) throw new Error('the secret store did not answer within a minute');
  }
  let status = (await (await fetch(`${ADDR}/v1/sys/seal-status`)).json());
  if (!status.initialized) refuse('the copied secret store is not initialised — there is nothing to move');
  for (const key of creds.keys) {
    if (!status.sealed) break;
    status = await (await fetch(`${ADDR}/v1/sys/unseal`, { method: 'PUT', body: JSON.stringify({ key }) })).json();
  }
  if (status.sealed) refuse('the copied secret store did not unseal with the keys in its credentials volume');
  TOKEN = creds.token;
  await vault('GET', 'auth/token/lookup-self');
  return creds;
}

async function list(path) {
  const { status, data } = await vault('GET', `${path}?list=true`, undefined, [200, 404]);
  return status === 404 ? [] : data.keys;
}
/** Every KV path under secret/, deepest first is not needed: a flat list of full names. */
async function allPaths(prefix = '') {
  const found = [];
  for (const key of await list(`secret/metadata/${prefix}`)) {
    if (key.endsWith('/')) found.push(...(await allPaths(prefix + key)));
    else found.push(prefix + key);
  }
  return found;
}
const checksum = (value) => createHmac('sha256', process.env.MANIFEST_KEY).update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

async function readPath(path) {
  const meta = await vault('GET', `secret/metadata/${path}`);
  const unknown = Object.keys(meta.data).filter((k) => !KNOWN_METADATA.has(k));
  if (unknown.length) refuse(`secret/${path} carries settings this tool does not know (${unknown.join(', ')})`);
  const got = await vault('GET', `secret/data/${path}`, undefined, [200, 404]);
  if (got.status === 404 || !got.data?.data) refuse(`the latest version of secret/${path} is deleted — repair it before the move`);
  const settings = Object.fromEntries(CARRIED_SETTINGS.map((k) => [k, meta.data[k] ?? null]));
  return { values: got.data.data, settings, version: meta.data.current_version };
}
const describe = ({ values, settings, version }) => ({
  fields: Object.fromEntries(Object.keys(values).sort().map((f) => [f, checksum(values[f])])),
  settings,
  version,
});

/** The manifest: taken from the copy BEFORE anything is changed. Product paths are listed without their prefix. */
async function manifest(prefix) {
  if (!process.env.MANIFEST_KEY) throw new Error('MANIFEST_KEY is not set');
  const paths = await allPaths();
  const product = {}; const others = {}; const raw = {};
  for (const path of paths) {
    const entry = await readPath(path);
    const own = path.startsWith(`${prefix}-`) && !path.includes('/') ? path.slice(prefix.length + 1) : null;
    // While both generations exist (between the copy and the removal) the other one is neither "product" nor "other".
    if (own === null && !path.includes('/') && path.startsWith(`${prefix === OLD ? NEW : OLD}-`)) continue;
    if (own === 'installation') continue; // the installation record: written by step 7, never part of the manifest
    if (REVERSE && own === 'mongo') delete entry.values.INSTALLATION_ID; // a copy of the record's id; the old code never had it
    if (own !== null) {
      if (!PATHS.includes(own)) refuse(`secret/${path} is named like a product path but this tool does not know it`);
      product[own] = describe(entry); raw[own] = entry.values;
    } else {
      others[path] = describe(entry);
    }
  }
  return { product, others, raw };
}

function checkInvariants(raw) {
  if (!raw.api) refuse('the secret store has no API entry — this is not an installation this tool can move');
  if (!raw.mongo) refuse('the secret store has no database entry: the update that adds the database login did not run on this copy');
  for (const field of DATABASE_FIELDS) if (!raw.mongo[field]) refuse(`the database entry has no value for ${field}`);
  for (const [copyPath, copyField, sourcePath, sourceField, repairedAtStart] of COPIES) {
    const copy = raw[copyPath]?.[copyField]; const source = raw[sourcePath]?.[sourceField];
    if (copy === undefined && source === undefined) continue;
    if (copy !== undefined && source === undefined) refuse(`${copyPath}.${copyField} exists but its source ${sourcePath}.${sourceField} does not`);
    if (copy !== undefined && copy !== source) {
      refuse(`${copyPath}.${copyField} differs from its source ${sourcePath}.${sourceField} — the move does not repair that; ` +
        (repairedAtStart ? 'start the installation once with the version it runs under, which makes them equal again'
          : 'no start repairs it either (an existing copy is left alone), so the two services already refuse each other: make the two values equal first'));
    }
  }
}

/** The update of an older copy may only ADD. Every field that was there has the value it had; the added ones are named. */
function addedByUpdate(before, now) {
  const added = [];
  for (const [name, entry] of Object.entries(before.product)) {
    for (const [field, sum] of Object.entries(entry.fields)) {
      if (now.product[name]?.fields[field] !== sum) throw new Error(`the update of the copy changed or removed ${OLD}-${name}.${field}`);
    }
    if (stable(entry.settings) !== stable(now.product[name].settings)) throw new Error(`the update of the copy changed the settings of ${OLD}-${name}`);
  }
  if (stable(before.others) !== stable(now.others)) throw new Error('the update of the copy changed an entry outside the product paths');
  for (const [name, entry] of Object.entries(now.product)) {
    for (const field of Object.keys(entry.fields)) if (!(field in (before.product[name]?.fields ?? {}))) added.push(`${name}.${field}`);
  }
  return added.sort();
}

async function namesStartingWith(listPath, prefix) {
  return (await list(listPath)).filter((n) => n.startsWith(`${prefix}-`));
}

/** What each role may do, measured and not read off the policy text: a real login with the role, then the secret
 *  store's own answer for one sample path per pattern any policy names. Names appear without the installation
 *  prefix, so that the table of the old installation and the table of the new one can be compared as they are.
 *  The login made for this is taken back (token revoked, its secret-id destroyed). */
async function accessTable(prefix) {
  const neutral = (text) => text.split(`${prefix}-`).join('<name>-');
  const patterns = new Set();
  for (const policy of await namesStartingWith('sys/policies/acl', prefix)) {
    const text = (await vault('GET', `sys/policies/acl/${policy}`)).data.policy;
    for (const found of text.matchAll(/path\s+"([^"]+)"/g)) patterns.add(found[1]);
  }
  const samples = [...patterns].sort().map((pattern) => ({ pattern, path: pattern.replace(/[+*]/g, 'sample') }));
  const table = {};
  for (const role of (await namesStartingWith('auth/approle/role', prefix)).sort()) {
    const roleId = (await vault('GET', `auth/approle/role/${role}/role-id`)).data.role_id;
    const secretId = (await vault('POST', `auth/approle/role/${role}/secret-id`)).data.secret_id;
    const login = await vault('POST', 'auth/approle/login', { role_id: roleId, secret_id: secretId }, [200, 400]);
    if (login.status !== 200) throw new Error(`a login with the role ${role} does not work`);
    const token = login.raw.auth.client_token;
    const answer = await vault('POST', 'sys/capabilities', { token, paths: samples.map((s) => s.path) });
    await vault('POST', 'auth/token/revoke', { token });
    await vault('POST', `auth/approle/role/${role}/secret-id/destroy`, { secret_id: secretId });
    table[neutral(role)] = Object.fromEntries(samples.map((s) => [neutral(s.pattern), [...(answer.data[s.path] ?? [])].sort()]));
  }
  return table;
}

const commands = {
  /** Does this installation know database logins? One from before them has no database entry. Its product entries are
   *  described here, so that `manifest` can prove afterwards that the update on the copy changed none of them. */
  async age() {
    await unseal();
    const m = await manifest(OLD);
    if (!m.raw.api) refuse('the secret store has no API entry — this is not an installation this tool can move');
    return m.raw.mongo ? { older: false } : { older: true, before: { product: m.product, others: m.others } };
  },

  /** Unseal the copy, describe it, check that it can be moved. Nothing stored is changed (the one login per role
   *  that measures the access table is taken back). */
  async manifest() {
    await unseal();
    const m = await manifest(OLD);
    checkInvariants(m.raw);
    const added = process.env.BEFORE_UPDATE ? addedByUpdate(JSON.parse(process.env.BEFORE_UPDATE), m) : [];
    const already = (await allPaths()).filter((p) => p.startsWith(`${NEW}-`) && !p.includes('/'));
    if (already.length) refuse(`the secret store already holds entries with the new name (${already.join(', ')})`);
    for (const [what, listPath] of [['policy', 'sys/policies/acl'], ['role', 'auth/approle/role']]) {
      const strange = (await namesStartingWith(listPath, OLD)).filter((n) => !ROLES.includes(n.slice(OLD.length + 1)));
      if (strange.length) refuse(`the secret store holds a ${what} this tool does not know (${strange.join(', ')})`);
    }
    const access = await accessTable(OLD);
    return { manifest: { product: m.product, others: m.others, access }, productPaths: Object.keys(m.product).sort(), otherPaths: Object.keys(m.others).length, roles: Object.keys(access).length, added };
  },

  /** Step 3: every product path under its new name, then the old paths, policies, roles and tokens go. */
  async migrate() {
    const creds = await unseal();
    const before = await manifest(OLD);
    checkInvariants(before.raw);
    const expected = JSON.parse(process.env.EXPECTED_PRODUCT);
    if (stable(before.product) !== stable(expected)) refuse('the secret store changed since the manifest was taken');

    // A login that works NOW with an old role, to prove afterwards that it is refused.
    let oldLogin = null;
    const oldRoles = await namesStartingWith('auth/approle/role', OLD);
    if (oldRoles.length) {
      const role = oldRoles[0];
      const roleId = (await vault('GET', `auth/approle/role/${role}/role-id`)).data.role_id;
      const secretId = (await vault('POST', `auth/approle/role/${role}/secret-id`)).data.secret_id;
      const works = await vault('POST', 'auth/approle/login', { role_id: roleId, secret_id: secretId }, [200, 400]);
      if (works.status !== 200) throw new Error(`a login with ${role} did not work before the move — the proof would be worthless`);
      oldLogin = { role, roleId, secretId };
    }

    for (const name of Object.keys(before.raw).sort()) {
      const target = `${NEW}-${name}`;
      const settings = Object.fromEntries(Object.entries(before.product[name].settings).filter(([, v]) => v !== null));
      await vault('POST', `secret/metadata/${target}`, settings);
      await vault('POST', `secret/data/${target}`, { options: { cas: 0 }, data: before.raw[name] });
      say(`copied secret/${OLD}-${name} → secret/${target} (${Object.keys(before.raw[name]).length} field(s))`);
    }
    const after = await manifest(NEW);
    for (const name of Object.keys(before.product)) {
      const a = before.product[name]; const b = after.product[name];
      if (!b || stable(a.fields) !== stable(b.fields) || stable(a.settings) !== stable(b.settings)) {
        refuse(`secret/${NEW}-${name} does not equal its source after the copy — the old entries were NOT removed`);
      }
    }
    if (stable(before.others) !== stable(after.others)) refuse('an entry outside the product paths changed during the copy — the old entries were NOT removed');

    for (const name of Object.keys(before.raw)) await vault('DELETE', `secret/metadata/${OLD}-${name}`);
    if (REVERSE) await vault('DELETE', `secret/metadata/${OLD}-installation`);
    const policies = await namesStartingWith('sys/policies/acl', OLD);
    for (const policy of policies) await vault('DELETE', `sys/policies/acl/${policy}`);
    for (const role of oldRoles) await vault('DELETE', `auth/approle/role/${role}`);

    // Tokens outlive the role that issued them: every token that names an old policy is revoked by its accessor.
    let revoked = 0;
    for (const accessor of await list('auth/token/accessors')) {
      const info = await vault('POST', 'auth/token/lookup-accessor', { accessor }, [200, 400, 403]);
      const named = [...(info.data?.policies ?? []), ...(info.data?.identity_policies ?? [])];
      if (named.some((p) => p.startsWith(`${OLD}-`))) { await vault('POST', 'auth/token/revoke-accessor', { accessor }); revoked += 1; }
    }
    let live = 0;
    for (const accessor of await list('auth/token/accessors')) {
      const info = await vault('POST', 'auth/token/lookup-accessor', { accessor }, [200, 400, 403]);
      if ([...(info.data?.policies ?? []), ...(info.data?.identity_policies ?? [])].some((p) => p.startsWith(`${OLD}-`))) live += 1;
    }

    let oldLoginRefused = null;
    if (oldLogin) {
      const again = await vault('POST', 'auth/approle/login', { role_id: oldLogin.roleId, secret_id: oldLogin.secretId }, [200, 400]);
      oldLoginRefused = again.status === 400;
    }
    const leftPaths = (await allPaths()).filter((p) => p.startsWith(`${OLD}-`));
    const leftPolicies = await namesStartingWith('sys/policies/acl', OLD);
    const leftRoles = await namesStartingWith('auth/approle/role', OLD);
    if (leftPaths.length || leftPolicies.length || leftRoles.length || live || oldLoginRefused === false) {
      throw new Error(`old names remain after the move: ${leftPaths.length} path(s), ${leftPolicies.length} policy(ies), ${leftRoles.length} role(s), ${live} live token(s), old login refused: ${oldLoginRefused}`);
    }
    if (creds.prefix === OLD) renameSync(creds.file, `/creds/${NEW}-vault-keys.txt`);
    return { moved: Object.keys(before.raw).sort(), policiesRemoved: policies.length, rolesRemoved: oldRoles.length, tokensRevoked: revoked, oldLoginRefused, others: Object.keys(before.others).length };
  },

  /** The database credentials, each to a scratch place only the tool's own database containers mount. */
  async 'render-db-secrets'() {
    await unseal();
    const values = (await vault('GET', `secret/data/${NEW}-mongo`)).data.data;
    const put = (file, value) => { writeFileSync(file, value, { mode: 0o400 }); chownSync(file, 999, 999); chmodSync(file, 0o400); };
    put('/keyfile/keyfile', values.KEYFILE);
    put('/secrets/root-password', values.ROOT_PASSWORD);
    put('/secrets/api-password', values.API_PASSWORD);
    put('/secrets/gateway-password', values.GATEWAY_PASSWORD);
    // mongodump and mongorestore read their password from a config file, never from a command line.
    put('/secrets/tools.yaml', `password: ${JSON.stringify(values.ROOT_PASSWORD)}\n`);
    return { rendered: 5 };
  },

  /** The sign-in server's credentials, in the form its start wrappers read (infra/keycloak/keycloak-env-init.sh),
   *  each to a scratch place only the tool's own container for that part mounts. */
  async 'render-kc-env'() {
    await unseal();
    const kc = (await vault('GET', `secret/data/${NEW}-keycloak`, undefined, [200, 404])).data?.data;
    const oidc = (await vault('GET', `secret/data/${NEW}-oidc`, undefined, [200, 404])).data?.data;
    if (!kc?.KC_BOOTSTRAP_ADMIN_PASSWORD || !kc?.KC_DB_PASSWORD || !oidc?.OIDC_CLIENT_SECRET) refuse('the secret store does not hold the sign-in server\'s credentials');
    const b64 = (value) => Buffer.from(value, 'utf8').toString('base64');
    const put = (file, uid, text) => { writeFileSync(file, text, { mode: 0o400 }); chownSync(file, uid, 0); chmodSync(file, 0o400); };
    put('/kc-keycloak/kc.env', 1000, `KC_BOOTSTRAP_ADMIN_PASSWORD_B64=${b64(kc.KC_BOOTSTRAP_ADMIN_PASSWORD)}\nKC_DB_PASSWORD_B64=${b64(kc.KC_DB_PASSWORD)}\n`);
    put('/kc-postgres/kc.env', 0, `POSTGRES_PASSWORD_B64=${b64(kc.KC_DB_PASSWORD)}\n`);
    put('/kc-config/kc.env', 65534, `KEYCLOAK_PASSWORD_B64=${b64(kc.KC_BOOTSTRAP_ADMIN_PASSWORD)}\nGATEWAY_OIDC_CLIENT_SECRET_B64=${b64(oidc.OIDC_CLIENT_SECRET)}\n`);
    put('/kc-admin/password', 0, kc.KC_BOOTSTRAP_ADMIN_PASSWORD);
    return { rendered: 4 };
  },

  /** Step 7: the installation record. Written last, so an interrupted move can never start. */
  async 'write-record'() {
    await unseal();
    const id = process.env.INSTALLATION_ID;
    if (!/^[0-9a-f]{32}$/.test(id ?? '')) throw new Error('INSTALLATION_ID is not an installation id');
    await vault('POST', `secret/data/${NEW}-installation`, {
      options: { cas: 0 },
      data: { INSTALLATION_ID: id, ORIGIN: 'moved', STATE: 'copied', MANIFEST_SHA256: process.env.MANIFEST_SHA256 ?? '' },
    });
    const mongo = await vault('GET', `secret/data/${NEW}-mongo`);
    await vault('POST', `secret/data/${NEW}-mongo`, { options: { cas: mongo.raw.data.metadata.version }, data: { ...mongo.data.data, INSTALLATION_ID: id } });
    return { record: 'moved/copied' };
  },

  async 'record-state'() {
    await unseal();
    const got = await vault('GET', `secret/data/${NEW}-installation`, undefined, [200, 404]);
    if (got.status === 404) return { record: null };
    const { INSTALLATION_ID, ORIGIN, STATE, MANIFEST_SHA256 } = got.data.data;
    return { record: { installationId: INSTALLATION_ID, origin: ORIGIN, state: STATE, manifestSha256: MANIFEST_SHA256 } };
  },

  /** `enable`: copied → enabled, and only for the installation the move record names. Running it again is harmless.
   *  `reverse` uses the same step for its fence (TO_STATE=reversed): the new code refuses a state it does not start. */
  async 'set-state'() {
    await unseal();
    const to = process.env.TO_STATE ?? 'enabled';
    const from = (process.env.FROM_STATES ?? 'copied').split(',');
    const got = await vault('GET', `secret/data/${NEW}-installation`);
    const data = got.data.data;
    if (data.INSTALLATION_ID !== process.env.INSTALLATION_ID) refuse('the secret store belongs to another installation than the move record');
    if (data.ORIGIN !== 'moved') refuse(`the installation record says "${data.ORIGIN}", not a moved installation`);
    if (data.STATE === to) return { state: to, changed: false };
    if (!from.includes(data.STATE)) refuse(`the installation record is in state "${data.STATE}"`);
    await vault('POST', `secret/data/${NEW}-installation`, { options: { cas: got.raw.data.metadata.version }, data: { ...data, STATE: to } });
    return { state: to, changed: true };
  },

  /** `verify`, on the RUNNING new installation after its first start: the start scripts must not have changed a
   *  value, nothing old may be back, and each role may do exactly what it could before. Reads /manifest.json. */
  async verify() {
    await unseal();
    const { key, manifest: expected } = JSON.parse(readFileSync('/manifest.json', 'utf8'));
    process.env.MANIFEST_KEY = key;
    const now = await manifest(NEW);
    const problems = []; const added = [];
    for (const name of Object.keys(expected.secretStore.product).sort()) {
      const a = expected.secretStore.product[name]; const b = now.product[name];
      if (!b) { problems.push(`secret/${NEW}-${name} is missing`); continue; }
      for (const field of Object.keys(a.fields)) if (b.fields[field] !== a.fields[field]) problems.push(`${NEW}-${name}.${field} ${b.fields[field] === undefined ? 'is missing' : 'has another value than before the move'}`);
      for (const field of Object.keys(b.fields)) if (!(field in a.fields)) added.push(`${NEW}-${name}.${field}`);
      if (stable(a.settings) !== stable(b.settings)) problems.push(`the settings of secret/${NEW}-${name} differ`);
    }
    for (const name of Object.keys(now.product)) if (!(name in expected.secretStore.product)) added.push(`${NEW}-${name} (new entry)`);
    let othersEqual = 0;
    for (const path of Object.keys(expected.secretStore.others).sort()) {
      const b = now.others[path];
      if (!b) problems.push(`secret/${path} is missing`);
      else if (stable(b.fields) !== stable(expected.secretStore.others[path].fields)) problems.push(`secret/${path} has another content than before the move`);
      else othersEqual += 1;
    }
    const newOthers = Object.keys(now.others).filter((p) => !(p in expected.secretStore.others)).length;

    const leftPaths = (await allPaths()).filter((p) => p.startsWith(`${OLD}-`) && !p.includes('/'));
    const leftPolicies = await namesStartingWith('sys/policies/acl', OLD);
    const leftRoles = await namesStartingWith('auth/approle/role', OLD);
    let liveOldTokens = 0;
    for (const accessor of await list('auth/token/accessors')) {
      const info = await vault('POST', 'auth/token/lookup-accessor', { accessor }, [200, 400, 403]);
      if ([...(info.data?.policies ?? []), ...(info.data?.identity_policies ?? [])].some((p) => p.startsWith(`${OLD}-`))) liveOldTokens += 1;
    }
    if (leftPaths.length || leftPolicies.length || leftRoles.length || liveOldTokens) {
      problems.push(`old names are present: ${leftPaths.length} path(s), ${leftPolicies.length} polic(y/ies), ${leftRoles.length} role(s), ${liveOldTokens} live token(s)`);
    }

    const record = (await vault('GET', `secret/data/${NEW}-installation`, undefined, [200, 404])).data?.data;
    if (!record) problems.push('the installation record is missing');
    else if (record.INSTALLATION_ID !== process.env.INSTALLATION_ID || record.ORIGIN !== 'moved' || record.STATE !== 'enabled') problems.push('the installation record does not say "this moved installation, enabled"');

    let access = null;
    if (expected.secretStore.access) {
      const table = await accessTable(NEW);
      access = { roles: Object.keys(table).length, patterns: Object.keys(Object.values(table)[0] ?? {}).length, cells: 0 };
      for (const role of new Set([...Object.keys(table), ...Object.keys(expected.secretStore.access)])) {
        const a = expected.secretStore.access[role]; const b = table[role];
        if (!a || !b) { problems.push(`the role ${role} exists only ${a ? 'before' : 'after'} the move`); continue; }
        for (const pattern of new Set([...Object.keys(a), ...Object.keys(b)])) {
          access.cells += 1;
          if (stable(a[pattern] ?? null) !== stable(b[pattern] ?? null)) problems.push(`access of ${role} to ${pattern}: before ${stable(a[pattern] ?? null)}, now ${stable(b[pattern] ?? null)}`);
        }
      }
    }
    return { problems, product: Object.keys(expected.secretStore.product).length, added, othersEqual, newOthers, access };
  },
};

try {
  const run = commands[process.env.CMD];
  if (!run) throw new Error(`unknown command ${process.env.CMD}`);
  console.log(`RESULT ${JSON.stringify({ ok: true, ...(await run()) })}`);
} catch (e) {
  console.log(`RESULT ${JSON.stringify({ ok: false, refused: e instanceof Refusal, why: String(e.message ?? e) })}`);
  process.exit(e instanceof Refusal ? 3 : 1);
}
