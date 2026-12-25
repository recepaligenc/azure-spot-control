import test from 'node:test';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { parseArgs, sanitizeProbe, inspectRelease, assess } from './cloud-release-preflight.mjs';
const { probe, validKeyring, scanGcpSigningBindings } = createRequire(import.meta.url)('./cloud-release-probe.cjs');
const hash = 'sha256:' + 'a'.repeat(64), id = 'b'.repeat(64), canary = 'SECRET_CANARY_do_not_output';
const roles = ['api', 'gateway', 'web'];
const config = Object.fromEntries(roles.map(r => [r, { container: `test-${r}`, image: hash }]));
function goodProbe(role) {
  return {
    service: role,
    gcp: { parserAvailable: true, contextKeyReadComplete: true, configured: true, valid: true, source: 'keyring', defaultKid: 'one', publicDigest: 'a'.repeat(64), keys: [],
      bindings: { complete: true, unbound: 0, missingKey: 0, privateUnavailable: 0, materialMismatch: 0, issuerMismatch: 0, invalid: 0, orphanNamespaces: 0 } },
    config: { expressClientIdValid: true, expressCallbacksValid: true, awsVendorRoleValid: true, gcpIssuerValid: true, gcpKeyIdPresent: true },
    artifacts: Object.fromEntries(['aws/connection.yaml', 'gcp/main.tf', 'gcp/variables.tf', 'gcp/outputs.tf'].map(p => [p, true])),
    vault: { tokenMountValid: true, scopedTokenResolvable: true, httpStatus: 200, gatewayKeyringValid: true, gcpSigningKeyValid: true, sessionSecretsValid: true, apiStorageSecretsValid: true,
      nonempty: { SESSION_SECRET: true, EXPRESS_CLIENT_SECRET: true, AUTH_SSO_CLIENT_SECRET: true, CSRF_SECRET: true } },
    mongo: { targetFingerprint: 'c'.repeat(64), replicaSet: true, writablePrimary: true, gatewaySessionsTotal: 0, gatewaySessionsEnvelopeCount: 0,
      gatewayLogoutTtlSeconds: 691200, usersUniqueUsernameIndex: true, usersDuplicateUsernameGroups: 0 },
  };
}
function runner(overrides = {}) {
  const calls = [];
  const run = (_bin, args, options) => {
    calls.push({ args, options });
    if (args[0] === 'inspect') {
      const role = args.at(-1).slice(5);
      return { status: 0, stdout: JSON.stringify({ id, root: '/project', service: role, running: true, image: hash, ...overrides }) };
    }
    assert.deepEqual(args.slice(0, 5), ['exec', '-i', id, 'node', '-']);
    assert.equal(options.input, 'checked-probe');
    return { status: 0, stdout: JSON.stringify(goodProbe(args.at(-1))) };
  };
  return { calls, run };
}
const opts = run => ({ root: '/project', canonicalize: p => p, probeSource: 'checked-probe', run });
test('explicit safe arguments, duplicates, shell text and unsupported actions', () => {
  assert.deepEqual(parseArgs(roles.flatMap(r => [`--${r}-container`, `test-${r}`, `--${r}-image`, hash])), config);
  for (const bad of [[], ['--apply'], ['--api-container', '$(secret)'], ['--api-image', 'latest'], ['--api-container', 'a', '--api-container', 'b']]) {
    assert.throws(() => parseArgs(bad));
  }
});
test('wrong root, shared parent, role, or missing immutable ID prevents ALL execution', () => {
  for (const invalid of [{ root: '/other' }, { root: '/' }, { service: 'vault' }, { id: undefined }]) {
    const { run, calls } = runner(invalid), report = inspectRelease(config, opts(run));
    assert.equal(calls.filter(c => c.args[0] === 'exec').length, 0);
    assert.equal(report.verdict, 'NOT-READY');
  }
});
test('metadata pass pins exec ID and never claims release readiness', () => {
  const { run, calls } = runner(), report = inspectRelease(config, opts(run));
  assert.equal(report.verdict, 'METADATA-READY');
  assert.equal(report.releaseReady, false);
  assert.ok(report.unverified.includes('live-azure-aws-gcp-acceptance'));
  assert.equal(calls.filter(c => c.args[0] === 'exec').length, 2);
});
test('missing or different candidate digest remains blocked', () => {
  const { run } = runner();
  for (const candidate of [undefined, 'sha256:' + 'c'.repeat(64)]) {
    const report = inspectRelease({ ...config, web: { ...config.web, image: candidate } }, opts(run));
    assert.equal(report.verdict, 'NOT-READY');
    assert.equal(report.checks.find(c => c.id === 'web.candidate-image').status, 'blocked');
  }
});
test('timeout, malformed output, raw error and injected fields cannot leak secrets', () => {
  for (const result of [{ status: 1, stdout: canary, stderr: canary }, { status: null, error: new Error(canary) }, { status: 0, stdout: canary }]) {
    const report = inspectRelease(config, opts(() => result));
    assert.equal(report.verdict, 'NOT-READY');
    assert.equal(JSON.stringify(report).includes(canary), false);
  }
  const raw = goodProbe('api'); raw.unknown = canary; raw.mongo.gatewaySessionsTotal = canary; raw.vault.nonempty.SESSION_SECRET = canary;
  assert.equal(JSON.stringify(sanitizeProbe(raw, 'api')).includes(canary), false);
  assert.equal(sanitizeProbe({ ...raw, service: 'gateway' }, 'api').readFailed, true);
});
test('old TTL blocks even with zero sessions; incomplete Mongo reads never pass', () => {
  const { run } = runner(), report = inspectRelease(config, opts(run));
  report.services.gateway.probe.mongo.gatewayLogoutTtlSeconds = 28800;
  assert.equal(assess(report.services).checks.find(c => c.id === 'mongo.logout-ttl-eight-days').status, 'blocked');
  report.services.gateway.probe.mongo.gatewayLogoutTtlSeconds = 691200;
  report.services.api.probe.mongo.readFailed = true;
  report.services.gateway.probe.mongo.readFailed = true;
  assert.equal(assess(report.services).checks.filter(c => c.id.startsWith('mongo.') && c.id !== 'mongo.same-service-database').every(c => c.status === 'blocked'), true);
});
test('invalid key, missing template, secret and provider identity each block metadata', () => {
  for (const mutate of [s => { s.gateway.probe.vault.gatewayKeyringValid = false; }, s => { s.api.probe.artifacts['gcp/main.tf'] = false; },
    s => { s.api.probe.vault.nonempty.EXPRESS_CLIENT_SECRET = false; }, s => { s.api.probe.config.awsVendorRoleValid = false; }]) {
    const { run } = runner(), report = inspectRelease(config, opts(run)); mutate(report.services);
    assert.equal(assess(report.services).verdict, 'NOT-READY');
  }
});
const keyring = JSON.stringify({ activeKid: 'one', keys: { one: Buffer.alloc(32, 6).toString('base64') } });
const env = { VAULT_CREDENTIALS_FILE: '/vault-api/idlezero-api-token.txt', VAULT_ADDR: 'http://vault:8200', MONGO_URI: 'mongodb://db:27017/app', MONGO_DB: 'app' };
test('Vault uses only existing scoped token, GET and redirect:error; no root fallback or provider requests', async () => {
  let fetched = 0;
  const out = await probe('api', { env: { ...env, MONGO_URI: '' }, exists: () => false, readFile: () => `ROOT_TOKEN=${canary}\nSCOPED_TOKEN=scoped\n`, fetch: async (url, options) => {
    fetched++; assert.ok(['http://vault:8200/v1/secret/data/idlezero-api', 'http://vault:8200/v1/secret/data/idlezero-context-public'].includes(url));
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error'); assert.equal(options.headers['X-Vault-Token'], 'scoped');
    return { ok: true, status: 200, json: async () => ({ data: { data: { SESSION_SECRET: canary } } }) };
  } });
  assert.equal(fetched, 2); assert.equal(JSON.stringify(out).includes(canary), false);
  for (const bad of [{ VAULT_ADDR: 'https://evil.invalid' }, { VAULT_ADDR: 'http://vault:8200/redirect' },
    { VAULT_ADDR: 'http://user:pass@vault' }, { VAULT_CREDENTIALS_FILE: '/vault-root.txt' }]) {
    await probe('api', { env: { ...env, MONGO_URI: '', ...bad }, exists: () => false, readFile: () => 'ROOT_TOKEN=root\nSCOPED_TOKEN=scoped', fetch: () => assert.fail('must not fetch') });
  }
  await probe('api', { env: { ...env, MONGO_URI: '' }, exists: () => false, readFile: () => 'ROOT_TOKEN=root', fetch: () => assert.fail('no scoped token') });
});
test('Mongo adapters expose only bounded reads; explicit DB and local URI required', async () => {
  const operations = [];
  class MongoClient {
    constructor(uri) { operations.push(['uri', uri]); }
    async connect() {} async close() {}
    db(name) {
      assert.equal(name, 'app');
      return {
        command: async command => { assert.deepEqual(command, { hello: 1, maxTimeMS: 5000 }); return { setName: 'rs', isWritablePrimary: true }; },
        collection: name => ({
          countDocuments: async (_filter, options) => { assert.equal(options.maxTimeMS, 5000); operations.push(['count', name]); return 0; },
          listIndexes: options => { assert.equal(options.maxTimeMS, 5000); return { toArray: async () => name === 'users' ? [{ key: { username: 1 }, unique: true }] : [{ key: { createdAt: 1 }, expireAfterSeconds: 691200 }] }; },
          aggregate: (_pipeline, options) => { assert.equal(options.maxTimeMS, 5000); assert.equal(options.allowDiskUse, false); return { toArray: async () => [] }; },
        }),
      };
    }
  }
  const out = await probe('api', { env, MongoClient, readFile: () => '', exists: () => false });
  assert.equal(out.mongo.readFailed, undefined); assert.equal(out.mongo.gatewayLogoutTtlSeconds, 691200);
  const before = operations.length;
  for (const bad of [{ MONGO_DB: undefined }, { MONGO_URI: 'mongodb://unrelated:27017/app' }]) {
    assert.equal((await probe('api', { env: { ...env, ...bad }, MongoClient, readFile: () => '', exists: () => false })).mongo.attempted, false);
  }
  assert.equal(operations.length, before);
});
test('keyring strictness and private-key validation without printing material', async () => {
  assert.equal(validKeyring(keyring), true);
  for (const bad of ['{}', '{', '[]', JSON.stringify({ activeKid: 'one', keys: [Buffer.alloc(32).toString('base64')] }),
    JSON.stringify({ activeKid: 'a', keys: { a: Buffer.alloc(32).toString('base64'), b: Buffer.alloc(32).toString('base64') } })]) assert.equal(validKeyring(bad), false);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const out = await probe('api', { env: { ...env, MONGO_URI: '' }, exists: () => false, readFile: () => 'SCOPED_TOKEN=opaque',
    signingMetadata: effective => { assert.equal(effective.GCP_WIF_SIGNING_KEY_PEM, privateKey); return { configured: true, valid: true, keys: [] }; },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: { data: { GCP_WIF_SIGNING_KEY_PEM: privateKey } } }) }) });
  assert.equal(out.vault.gcpSigningKeyValid, true); assert.equal(JSON.stringify(out).includes('PRIVATE KEY'), false);
});
test('actual stdin entry executes and invalid mode produces only redacted failure', () => {
  const result = spawnSync(process.execPath, ['-', canary], { input: readFileSync(new URL('./cloud-release-probe.cjs', import.meta.url)), encoding: 'utf8' });
  assert.equal(result.status, 1); assert.deepEqual(JSON.parse(result.stdout), { readFailed: true, detailsRedacted: true });
  assert.equal(result.stderr, '');
});
test('session secret length and required storage secrets are validated, not just present', async () => {
  const out = await probe('api', { env: { ...env, MONGO_URI: '' }, exists: () => false, readFile: () => 'SCOPED_TOKEN=opaque',
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: { data: { SESSION_SECRET: 'x', CSRF_SECRET: 'x', COOKIE_SECRET: 'x' } } }) }) });
  assert.equal(out.vault.nonempty.SESSION_SECRET, true);
  assert.equal(out.vault.sessionSecretsValid, false);
  assert.equal(out.vault.apiStorageSecretsValid, false);
  const { run } = runner(), report = inspectRelease(config, opts(run));
  report.services.api.probe.vault = out.vault;
  assert.equal(assess(report.services).checks.find(c => c.id === 'api.session-secrets').status, 'blocked');
  assert.equal(assess(report.services).checks.find(c => c.id === 'api.storage-secrets').status, 'blocked');
  for (const prefix of ['', 'base64:']) {
    const valid = await probe('api', { env: { ...env, MONGO_URI: '' }, exists: () => false, readFile: () => 'SCOPED_TOKEN=opaque',
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: { data: { SESSION_SECRET: 's'.repeat(32), CSRF_SECRET: 'c'.repeat(32),
        COOKIE_SECRET: 'k'.repeat(32), ADMIN_PASSWORD: canary, SECRETS_KEY: prefix + Buffer.alloc(32, 7).toString('base64') } } }) }) });
    assert.equal(valid.vault.sessionSecretsValid, true); assert.equal(valid.vault.apiStorageSecretsValid, true);
    assert.equal(JSON.stringify(valid).includes(canary), false);
  }
});
test('partial TTL or partial/sparse unique index is not whole-collection protection', async () => {
  for (const modifier of [{ partialFilterExpression: { enabled: true } }, { sparse: true }]) {
    class MongoClient {
      async connect() {} async close() {}
      db() { return {
        command: async () => ({ setName: 'rs', isWritablePrimary: true }),
        collection: name => ({ countDocuments: async () => 0,
          listIndexes: () => ({ toArray: async () => name === 'users' ? [{ key: { username: 1 }, unique: true, ...modifier }] :
            [{ key: { createdAt: 1 }, expireAfterSeconds: 691200, partialFilterExpression: { enabled: true } }] }),
          aggregate: () => ({ toArray: async () => [] }),
        }),
      }; }
    }
    const out = await probe('api', { env, MongoClient, readFile: () => '', exists: () => false });
    assert.equal(out.mongo.usersUniqueUsernameIndex, false);
    assert.equal(out.mongo.gatewayLogoutTtlSeconds, null);
    assert.equal(out.mongo.usersDuplicateUsernameGroups, 0);
  }
});
test('gateway checks its own database and differing target cannot produce a metadata pass', async () => {
  let inspectedDb;
  class MongoClient {
    async connect() {} async close() {}
    db(name) { inspectedDb = name; return {
      command: async () => ({ setName: 'rs', isWritablePrimary: true }),
      collection: name => { assert.notEqual(name, 'users'); return {
        countDocuments: async () => 0,
        listIndexes: () => ({ toArray: async () => [{ key: { createdAt: 1 }, expireAfterSeconds: 28800 }] }),
      }; },
    }; }
  }
  const out = await probe('gateway', { env: { ...env, MONGO_DB: 'gateway_other', VAULT_CREDENTIALS_FILE: '/vault-gateway/idlezero-gateway-token.txt' }, MongoClient, readFile: () => '', exists: () => false });
  assert.equal(inspectedDb, 'gateway_other'); assert.equal(out.mongo.gatewayLogoutTtlSeconds, 28800);
  const { run } = runner();
  const report = inspectRelease(config, opts((bin, args, options) => {
    const result = run(bin, args, options);
    if (args[0] === 'exec' && args.at(-1) === 'gateway') {
      const raw = JSON.parse(result.stdout); raw.mongo.targetFingerprint = 'd'.repeat(64); result.stdout = JSON.stringify(raw);
    }
    return result;
  }));
  assert.equal(report.verdict, 'NOT-READY'); assert.equal(report.services.gateway.databaseMatchesApi, false);
  assert.equal(JSON.stringify(report).includes('targetFingerprint'), false);
});

const publicMeta = { configured: true, valid: true, issuer: 'https://issuer.test/cloud', defaultKid: 'next', legacyKid: 'old',
  source: 'keyring', publicDigest: 'd'.repeat(64), keys: [
    { kid: 'old', thumbprint: 'a'.repeat(43), canSign: true }, { kid: 'next', thumbprint: 'b'.repeat(43), canSign: true },
  ] };
function scanDb({ orgs = [{ _id: 'one' }], namespaces = ['o_one_cloud_connections'], docs = {}, fail, operations = [] } = {}) {
  const cursor = rows => ({
    sort() { return this; }, limit(n) { assert.ok(n > 0); return cursor(rows.slice(0, n)); },
    async close() { operations.push('close'); },
    async *[Symbol.asyncIterator]() { if (fail) throw new Error(canary); yield* rows; },
  });
  return {
    collection(name) { return { find(filter, options) {
      operations.push({ name, filter, options }); assert.equal(options.maxTimeMS, 2000);
      return cursor(name === 'orgs' ? orgs : docs[name] || []);
    } }; },
    listCollections(filter, options) { assert.ok(filter.name.test('o_x_cloud_connections')); assert.equal(options.nameOnly, true);
      return cursor(namespaces.map(name => ({ name })));
    },
  };
}
const conn = (extra = {}) => ({ _id: 'cc' + '1'.repeat(24), orgId: 'one', status: 'connected', generation: 1,
  gcp: { issuer: publicMeta.issuer, signingKey: { kid: 'old', jwkThumbprint: publicMeta.keys[0].thumbprint } }, ...extra });
test('keyring-only effective config uses runtime parser; empty explicit env overrides Vault', async () => {
  for (const override of [undefined, '', '{malformed}']) {
    let effective;
    const out = await probe('api', { env: { ...env, MONGO_URI: '', GCP_WIF_SIGNING_KEYRING_JSON: override }, exists: () => false,
      readFile: () => 'SCOPED_TOKEN=scoped', signingMetadata: e => { effective = e; return publicMeta; },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: { data: { GCP_WIF_SIGNING_KEYRING_JSON: canary } } }) }),
    });
    assert.equal(effective.GCP_WIF_SIGNING_KEYRING_JSON, override === undefined ? canary : override);
    assert.equal(out.gcp.parserAvailable, true); assert.equal(out.gcp.valid, true);
    assert.equal(out.config.gcpKeyIdPresent, false);
    assert.equal(JSON.stringify(out).includes(canary), false);
  }
});
test('missing runtime parser cannot validate GCP using a weaker duplicate implementation', async () => {
  const out = await probe('api', { env: { MONGO_URI: '' }, exists: () => false, readFile: () => '',
    signingMetadata: () => { throw new Error(canary); },
  });
  assert.equal(out.gcp.valid, false); assert.equal(out.vault.gcpSigningKeyValid, false);
  assert.equal(JSON.stringify(out).includes(canary), false);
});
test('reference scan covers more than 200 records and includes suspended orgs without emitting IDs', async () => {
  const operations = [], rows = Array.from({ length: 205 }, () => conn());
  const result = await scanGcpSigningBindings(scanDb({ docs: { o_one_cloud_connections: rows }, operations }), publicMeta);
  assert.equal(result.complete, true); assert.equal(result.connections, 205); assert.equal(result.references.old, 205);
  assert.equal(result.retirementApproved, false);
  assert.deepEqual(operations.find(x => x.name === 'orgs').filter, {});
  assert.equal(JSON.stringify(result).includes(rows[0]._id), false);
});
test('unbound, missing, retired, replaced, issuer mismatch and orphan references remain visible', async () => {
  const meta = { ...publicMeta, keys: publicMeta.keys.map(k => ({ ...k, canSign: k.kid !== 'old' })) };
  const rows = [conn(), conn({ gcp: { issuer: meta.issuer } }),
    conn({ gcp: { issuer: meta.issuer, signingKey: { kid: 'removed', jwkThumbprint: 'z'.repeat(43) } } }),
    conn({ gcp: { issuer: meta.issuer, signingKey: { kid: 'next', jwkThumbprint: 'z'.repeat(43) } } }),
    conn({ gcp: { issuer: 'https://different.test', signingKey: { kid: 'old', jwkThumbprint: 'a'.repeat(43) } } }),
  ];
  const result = await scanGcpSigningBindings(scanDb({ namespaces: ['o_one_cloud_connections', 'o_orphan_cloud_connections'],
    docs: { o_one_cloud_connections: rows, o_orphan_cloud_connections: [conn({ orgId: 'other' })] } }), meta);
  assert.equal(result.complete, true); assert.equal(result.unbound, 1); assert.equal(result.missingKey, 1);
  assert.equal(result.privateUnavailable, 3); assert.equal(result.materialMismatch, 1); assert.equal(result.issuerMismatch, 1);
  assert.equal(result.orphanNamespaces, 1); assert.equal(result.invalid, 1); assert.equal(result.references.old, 3);
});
test('scan limits, failures, malformed org/namespace cannot become empty reference success', async () => {
  for (const [input, limits] of [
    [{ orgs: [{ _id: 'one' }, { _id: 'two' }] }, { maxOrgs: 1 }],
    [{ docs: { o_one_cloud_connections: [conn(), conn()] } }, { maxConnections: 1 }],
    [{ fail: true }, {}], [{ orgs: [{ _id: '../escape' }] }, {}], [{ namespaces: ['o_bad-name_cloud_connections'] }, {}],
  ]) {
    const out = await scanGcpSigningBindings(scanDb(input), publicMeta, limits);
    assert.equal(out.complete, false); assert.equal(out.retirementApproved, false);
    assert.equal(JSON.stringify(out).includes(canary), false);
  }
});
test('sanitizer strips material and emits only safe per-key counts; failed/incomplete bindings block', () => {
  const raw = goodProbe('api');
  raw.gcp = { ...publicMeta, parserAvailable: true, contextKeyReadComplete: true, issuer: canary, privateKeyPem: canary, keys: publicMeta.keys.map(k => ({ ...k, privateKeyPem: canary })),
    bindings: { ...raw.gcp.bindings, references: { old: 3, next: 0 }, retirementApproved: true, docs: [canary] } };
  const clean = sanitizeProbe(raw, 'api');
  assert.equal(JSON.stringify(clean).includes(canary), false); assert.equal(clean.gcp.keys[0].references, 3);
  assert.equal(clean.gcp.bindings.retirementApproved, false);
  const { run } = runner(); const services = inspectRelease(config, opts(run)).services;
  services.api.probe = clean;
  assert.equal(assess(services).checks.find(c => c.id === 'gcp.workload-identity').status, 'pass');
  for (const key of ['complete', 'unbound', 'missingKey', 'privateUnavailable', 'materialMismatch', 'issuerMismatch', 'invalid', 'orphanNamespaces']) {
    const changed = JSON.parse(JSON.stringify(services)); changed.api.probe.gcp.bindings[key] = key === 'complete' ? false : 1;
    assert.equal(assess(changed).checks.find(c => c.id === 'gcp.signing-bindings').status, 'blocked');
  }
});

test('optional gateway context public key follows boot precedence and read failure blocks configuration parity', async () => {
  const publicPem = '-----BEGIN PUBLIC KEY-----\npublic-fixture\n-----END PUBLIC KEY-----';
  for (const explicit of [undefined, '', 'explicit-env-public-key']) {
    let effective;
    const out = await probe('api', { env: { ...env, MONGO_URI: '', GATEWAY_CONTEXT_PUBLIC_KEY: explicit }, exists: () => false,
      readFile: () => 'SCOPED_TOKEN=scoped', signingMetadata: e => { effective = e; return publicMeta; },
      fetch: async url => ({ ok: true, status: 200, json: async () => ({ data: { data: url.endsWith('idlezero-context-public') ? { publicPem } : {} } }) }),
    });
    assert.equal(effective.GATEWAY_CONTEXT_PUBLIC_KEY, explicit === undefined ? publicPem : explicit);
    assert.equal(out.gcp.contextKeyReadComplete, true); assert.equal(JSON.stringify(out).includes(publicPem), false);
  }
  const malformed = await probe('api', { env: { ...env, MONGO_URI: '' }, exists: () => false, readFile: () => 'SCOPED_TOKEN=scoped',
    signingMetadata: () => publicMeta, fetch: async url => ({ ok: true, status: 200, json: async () => ({ data: { data:
      url.endsWith('idlezero-context-public') ? { publicPem: '-----BEGIN PUBLIC KEY----- without footer' } : {} } }) }),
  });
  assert.equal(malformed.gcp.contextKeyReadComplete, false);
  for (const status of [403, 500, 404]) {
    const out = await probe('api', { env: { ...env, MONGO_URI: '' }, exists: () => false, readFile: () => 'SCOPED_TOKEN=scoped',
      signingMetadata: () => publicMeta, fetch: async url => ({ ok: !url.endsWith('idlezero-context-public'), status: url.endsWith('idlezero-context-public') ? status : 200,
        json: async () => ({ data: { data: {} } }),
      }),
    });
    assert.equal(out.gcp.contextKeyReadComplete, status === 404);
    const { run } = runner(), report = inspectRelease(config, opts(run)); report.services.api.probe = sanitizeProbe(out, 'api');
    assert.equal(assess(report.services).checks.find(c => c.id === 'gcp.workload-identity').status, status === 404 ? 'pass' : 'blocked');
  }
});
test('even an empty last cursor closing after the scan budget remains incomplete', async () => {
  const now = Date.now; let clock = 0;
  Date.now = () => clock;
  try {
    const db = scanDb(); const original = db.collection;
    db.collection = name => {
      const col = original(name), find = col.find;
      col.find = (...args) => {
        const cursor = find(...args);
        if (name !== 'orgs') cursor.limit = () => ({ async *[Symbol.asyncIterator]() { clock = 20000; yield* []; }, async close() {} });
        return cursor;
      }; return col;
    };
    const result = await scanGcpSigningBindings(db, publicMeta); assert.equal(result.complete, false);
  } finally { Date.now = now; }
});

test('actual runtime parser agrees with boot-loaded Vault context key and rejects reused material', () => {
  const code = `
    const { generateKeyPairSync } = require('node:crypto');
    const { probe } = require('./scripts/cloud-release-probe.cjs');
    const { gcpSigningConfigurationMetadata: metadata } = require('./packages/api/src/providers/gcp/gcp-signing-keyring.ts');
    const { loadVaultSecretsIntoEnv } = require('./packages/api/src/secrets/vault-secrets.ts');
    (async () => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
      const pub = pair.publicKey.export({ type: 'spki', format: 'pem' });
      const apiData = { SESSION_SECRET: 's'.repeat(32), CSRF_SECRET: 'c'.repeat(32), COOKIE_SECRET: 'k'.repeat(32),
        SECRETS_KEY: Buffer.alloc(32, 7).toString('base64'), ADMIN_PASSWORD: 'local-fixture',
        GCP_WIF_SIGNING_KEYRING_JSON: JSON.stringify({ v: 1, defaultKid: 'new', keys: [{ kid: 'new', privateKeyPem: pem }] }) };
      const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 'local-fixture', GCP_WIF_ISSUER: 'https://issuer.test/cloud',
        VAULT_CREDENTIALS_FILE: '/vault-api/idlezero-api-token.txt', MONGO_URI: '' };
      const fetcher = async url => ({ ok: true, status: 200, json: async () => ({ data: { data:
        url.endsWith('idlezero-context-public') ? { publicPem: pub } : apiData } }) });
      const bootEnv = { ...env }; await loadVaultSecretsIntoEnv(fetcher, bootEnv);
      const actual = metadata(bootEnv);
      const preflight = await probe('api', { env, fetch: fetcher, signingMetadata: metadata, readFile: () => 'SCOPED_TOKEN=local-fixture', exists: () => false });
      const isolated = metadata({ ...bootEnv, GATEWAY_CONTEXT_PUBLIC_KEY: '' });
      console.log(JSON.stringify({ bootValid: actual.valid, probeValid: preflight.gcp.valid,
        independentKeyValid: isolated.valid, contextRead: preflight.gcp.contextKeyReadComplete }));
    })().catch(() => { console.log(JSON.stringify({ failed: true })); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', code], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, TS_NODE_PROJECT: 'packages/api/tsconfig.json' }, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(child.status, 0, 'runtime parser parity subprocess failed');
  assert.deepEqual(JSON.parse(child.stdout), { bootValid: false, probeValid: false, independentKeyValid: true, contextRead: true });
});
