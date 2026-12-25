import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { PATCH_PATH, PATCH_LOCATOR, PATCH_REFERENCE, REVIEWED_ADVISORY, inspectPatch, npmOrigin,
  patchedInventory, exerciseDepthGuard, auditPatchedOrigins } from './braces-patch-verification.mjs';
import { classifyAudit, main } from './dependency-audit.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { verifyGatewayDependencies } = require('./gateway-image-dependencies.cjs');
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'braces-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.yarn/patches'), { recursive: true });
  for (const file of ['package.json', 'yarn.lock', PATCH_PATH]) cpSync(join(root, file), join(dir, file));
  for (const name of ['braces', 'fill-range', 'to-regex-range', 'is-number']) {
    cpSync(join(root, 'node_modules', name), join(dir, 'node_modules', name), { recursive: true });
  }
  const state = { __metadata: { version: 1 }, [PATCH_LOCATOR]: { locations: ['node_modules/braces'] } };
  for (const name of ['fill-range', 'to-regex-range', 'is-number']) state[`${name}@npm:${readJson(join(dir, 'node_modules', name, 'package.json')).version}`] = { locations: [`node_modules/${name}`] };
  writeFileSync(join(dir, 'node_modules/.yarn-state.yml'), yaml.dump(state));
  return dir;
}

test('installed depth guard, all audited patch origins and real micromatch consumer agree', () => {
  const proof = inspectPatch(root);
  assert.deepEqual(proof.payload.braces, ['3.0.3']);
  assert.deepEqual(proof.payload.typescript.sort(), ['5.6.2', '5.9.3']);
  assert.deepEqual(proof.payload.fsevents, ['2.3.3']);
  assert.deepEqual(proof.payload.resolve, ['1.22.12']);
  assert(exerciseDepthGuard(require('braces')) >= 90);
  const consumer = createRequire(require.resolve('micromatch/package.json'));
  assert.equal(consumer.resolve('braces'), require.resolve('braces'));
});

test('the original 8001-character reproducer overflows a fixed child stack; patched bytes reject depth deliberately', t => {
  const dir = fixture(t), pkg = join(dir, 'node_modules/braces');
  const undo = spawnSync('git', ['apply', '--reverse', join(dir, PATCH_PATH)], { cwd: pkg, encoding: 'utf8' });
  assert.equal(undo.status, 0, undo.stderr);
  assert.equal(sha(join(pkg, 'lib/compile.js')), 'dc98f22eee3d511785d92a00758d5f0d48efed5f5813bdecc2de430c529b5c9f');
  // Node20 and Node22 have different recursion capacity at the same default stack size.
  // Fix only the test-child budget; the exact input and both error assertions remain.
  const execute = directory => spawnSync(process.execPath, ['--stack_size=512', '-e',
    'try { require(process.argv[1]).compile("(".repeat(4000)+"a"+")".repeat(4000)); process.exitCode=2; } catch(e) { console.log(e.name+": "+e.message); }', directory],
  { encoding: 'utf8', timeout: 5000 });
  const before = execute(pkg), after = execute(join(root, 'node_modules/braces'));
  assert.equal(before.status, 0); assert.match(before.stdout, /Maximum call stack size exceeded/);
  assert.equal(after.status, 0); assert.match(after.stdout, /Input depth \(101\), exceeds max depth \(100\)/);
  assert.throws(() => inspectPatch(dir), /unreviewed braces bytes/);
});

for (const [label, mutate, reason] of [
  ['comment-only patch', dir => writeFileSync(join(dir, PATCH_PATH), '# no executable repair\n'), /patch bytes changed/],
  ['missing patch', dir => rmSync(join(dir, PATCH_PATH)), /ENOENT/],
  ['wrong resolution', dir => { const p = readJson(join(dir, 'package.json')); p.resolutions['braces@npm:^3.0.3'] = '3.0.3'; writeJson(join(dir, 'package.json'), p); }, /reviewed resolution/],
  ['wrong lock', dir => writeFileSync(join(dir, 'yarn.lock'), readFileSync(join(dir, 'yarn.lock'), 'utf8').replaceAll('hash=8e50c0', 'hash=badbad')), /lock\/checksum/],
  ['stale install state', dir => writeFileSync(join(dir, 'node_modules/.yarn-state.yml'), yaml.dump({ __metadata: {}, 'braces@npm:3.0.3': { locations: ['node_modules/braces'] } })), /unpatched installed/],
  ['changed entrypoint', dir => writeFileSync(join(dir, 'node_modules/braces/index.js'), 'module.exports = () => [];'), /unreviewed braces bytes/],
  ['changed utils', dir => writeFileSync(join(dir, 'node_modules/braces/lib/utils.js'), 'module.exports = {};'), /unreviewed braces bytes/],
  ['extra executable file', dir => writeFileSync(join(dir, 'node_modules/braces/unsafe.cjs'), 'module.exports = {};'), /unreviewed executable/],
  ['wrong lock checksum', dir => writeFileSync(join(dir, 'yarn.lock'), readFileSync(join(dir, 'yarn.lock'), 'utf8').replace('fae16d0080998fda', 'dae16d0080998fda')), /lock\/checksum/],
  ['changed main metadata', dir => { const path = join(dir, 'node_modules/braces/package.json'); const p = readJson(path); p.main = 'unsafe.js'; writeJson(path, p); }, /unreviewed braces bytes/],
  ['missing alias metadata', dir => { cpSync(join(dir, 'node_modules/braces'), join(dir, 'node_modules/alias'), { recursive: true }); rmSync(join(dir, 'node_modules/alias/package.json')); }, /unknown dependency package identity/],
  ['empty alias metadata', dir => { cpSync(join(dir, 'node_modules/braces'), join(dir, 'node_modules/alias'), { recursive: true }); writeJson(join(dir, 'node_modules/alias/package.json'), {}); }, /unknown dependency package identity/],
  ['renamed untracked package', dir => { cpSync(join(dir, 'node_modules/braces'), join(dir, 'node_modules/alias'), { recursive: true }); writeJson(join(dir, 'node_modules/alias/package.json'), { name: 'other' }); }, /physical\/attested/],
  ['unattested root alias', dir => cpSync(join(dir, 'node_modules/braces'), join(dir, 'node_modules/alias'), { recursive: true }), /physical\/attested/],
  ['unattested nested copy', dir => cpSync(join(dir, 'node_modules/braces'), join(dir, 'node_modules/fill-range/node_modules/braces'), { recursive: true }), /physical\/attested/],
  ['unattested scoped alias', dir => cpSync(join(dir, 'node_modules/braces'), join(dir, 'node_modules/@other/alias'), { recursive: true }), /physical\/attested/],
  ['symlink escape', dir => symlinkSync(join(root, 'node_modules/braces'), join(dir, 'node_modules/escaped')), /escapes root/],
  ['artifact escape', dir => { cpSync(join(dir, 'node_modules/braces'), join(dir, 'process/artifact'), { recursive: true }); symlinkSync('../process/artifact', join(dir, 'node_modules/escaped')); }, /escapes installed tree/],
  ['unlinked workspace copy', dir => { const workspace = join(dir, 'packages/unlinked'); mkdirSync(workspace, { recursive: true }); writeJson(join(workspace, 'package.json'), { name: 'unlinked' }); cpSync(join(dir, 'node_modules/braces'), join(workspace, 'node_modules/renamed'), { recursive: true }); }, /physical\/attested/],
  ['missing attested copy', dir => rmSync(join(dir, 'node_modules/braces'), { recursive: true }), /ENOENT/],
]) test(`integrity fails closed: ${label}`, t => {
  const dir = fixture(t); mutate(dir); assert.throws(() => inspectPatch(dir), reason);
});

test('valid isolated installation passes; untracked dangling legacy link is visible; attested dangling link fails', t => {
  const dir = fixture(t);
  symlinkSync('missing-package', join(dir, 'node_modules/legacy'));
  const proof = inspectPatch(dir);
  assert.deepEqual(proof.danglingUntrackedLinks, ['node_modules/legacy']);
  const path = join(dir, 'node_modules/.yarn-state.yml'), state = yaml.load(readFileSync(path, 'utf8'));
  state['other@npm:1.0.0'] = { locations: ['node_modules/legacy'] };
  writeFileSync(path, yaml.dump(state));
  assert.throws(() => inspectPatch(dir), /ENOENT/);
});

test('literal, escapeInvalid and mixed nesting compatibility is preserved', () => {
  const b = require('braces');
  for (const method of ['create', 'parse', 'compile', 'expand', 'stringify']) {
    for (const input of ['"' + '{'.repeat(4000) + 'a' + '}'.repeat(4000) + '"', '[' + '('.repeat(4000) + ']', '\\{'.repeat(4000)]) assert.doesNotThrow(() => b[method](input));
    assert.doesNotThrow(() => b[method]('{('.repeat(50) + 'a' + ')}'.repeat(50)));
    assert.throws(() => b[method]('{('.repeat(51) + 'a' + ')}'.repeat(51)), /max depth/);
  }
  for (const input of ['{a,{b}}', '{a,{1..3}}', '${x,{y}}']) assert.equal(b.stringify(input, { escapeInvalid: true }), input);
});

test('patch ancestry includes virtual/scoped/nested bases and rejects unknown or conflicting sources', () => {
  assert.deepEqual(npmOrigin('@scope/pkg@virtual:a#patch:@scope/pkg@npm%3A1.2.3#fix'), { name: '@scope/pkg', version: '1.2.3', patched: true });
  assert.deepEqual(npmOrigin('braces@patch:braces@patch%3Abraces%40npm%253A3.0.3%23old#new'), { name: 'braces', version: '3.0.3', patched: true });
  for (const locator of ['braces@patch:braces@workspace%3A.#fix', 'braces@patch:other@npm%3A3.0.3#fix', 'braces@patch:braces@npm%3A^3.0.3#fix']) assert.throws(() => npmOrigin(locator));
  assert.throws(() => patchedInventory({ __metadata: {}, x: { resolution: PATCH_LOCATOR, version: '4.0.0' } }), /version binding/);
  assert.throws(() => patchedInventory({ __metadata: {} }), /no patched/);
});

const advisory = { id: 1240992, url: 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm',
  title: 'braces vulnerable to stack-exhaustion denial of service through deeply nested patterns',
  severity: 'high', vulnerable_versions: '<=3.0.3', cwe: ['CWE-674'],
  cvss: { score: 7.5, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' } };
const payload = { braces: ['3.0.3'], fsevents: ['2.3.3'], resolve: ['1.22.12'], typescript: ['5.6.2', '5.9.3'] };
const mockFetch = body => async () => new Response(JSON.stringify(body), { status: 200 });
const patchProof = { mitigation: REVIEWED_ADVISORY, payload };
test('bulk scan sends every original version; raw known finding stays visible and needs installed proof', async () => {
  const report = await auditPatchedOrigins(payload, async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk');
    assert.deepEqual(JSON.parse(options.body), payload);
    assert.equal(options.method, 'POST');
    return new Response(JSON.stringify({ braces: [advisory] }));
  });
  assert.equal(classifyAudit(report).verdict, 'blocked');
  assert.equal(classifyAudit({ ...report, patchProof }).mitigated.length, 1);
  assert(report.raw.includes('CWE-674'));
});
test('same GHSA cannot hide different package/version/threat, unreadable severity or a future advisory', async () => {
  for (const changes of [{ title: 'different threat' }, { severity: 'severe' }, { severity: 'critical' },
    { vulnerable_versions: '<=4.0.0' }, { cwe: ['CWE-400'] }, { url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' }]) {
    const report = await auditPatchedOrigins(payload, mockFetch({ braces: [{ ...advisory, ...changes }] }));
    assert.equal(classifyAudit({ ...report, patchProof }).verdict, 'blocked');
  }
  const wrongPackage = await auditPatchedOrigins(payload, mockFetch({ fsevents: [advisory] }));
  assert.equal(classifyAudit({ ...wrongPackage, patchProof }).verdict, 'blocked');
  const wrongVersion = await auditPatchedOrigins({ braces: ['3.0.2'] }, mockFetch({ braces: [advisory] }));
  assert.equal(classifyAudit({ ...wrongVersion, patchProof }).verdict, 'blocked');
  const future = { ...advisory, url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' };
  const report = await auditPatchedOrigins(payload, mockFetch({ braces: [advisory, future] }));
  const verdict = classifyAudit({ ...report, patchProof });
  assert.equal(verdict.verdict, 'blocked'); assert.equal(verdict.mitigated.length, 1); assert.equal(verdict.blocking.length, 1);
});
test('supplement rejects failed, malformed, oversized, unknown or unbound responses', async () => {
  for (const fetcher of [async () => { throw new Error('network'); }, async () => new Response('{}', { status: 503 }),
    async () => new Response('{broken'), async () => new Response(' '.repeat(8 * 1024 * 1024 + 1)),
    mockFetch([]), mockFetch({ unexpected: [] }), mockFetch({ braces: [{}] }), mockFetch({ braces: [{ ...advisory, vulnerable_versions: '>=4' }] })]) {
    await assert.rejects(auditPatchedOrigins(payload, fetcher));
  }
  assert.equal((await auditPatchedOrigins(payload, mockFetch({}))).exitCode, 0);
});
test('configured composite gate cannot accept Yarn empty exit0 without integrity and supplemental coverage', async () => {
  const options = { audit: () => ({ stdout: '', exitCode: 0 }), inspect: () => patchProof,
    supplement: p => auditPatchedOrigins(p, mockFetch({ braces: [advisory] })), write: () => {} };
  assert.equal(await main(options), 0);
  assert.equal(await main({ ...options, inspect: () => { throw new Error('comment-only patch'); } }), 1);
  assert.equal(await main({ ...options, supplement: async () => { throw new Error('network'); } }), 1);
  assert.equal(await main({ ...options, inspect: () => ({ payload }) }), 1);
  assert.equal(await main({ ...options, audit: () => ({ stdout: '', exitCode: -1, stderr: 'SIGKILL' }) }), 1);
});

test('actual CLI and symlink invocation enforce patch and network failures with an empty successful Yarn scan', t => {
  const dir = fixture(t);
  const statePath = join(dir, 'node_modules/.yarn-state.yml'), state = yaml.load(readFileSync(statePath, 'utf8'));
  for (const name of ['js-yaml', 'argparse', 'semver']) {
    cpSync(join(root, 'node_modules', name), join(dir, 'node_modules', name), { recursive: true });
    state[`${name}@npm:${readJson(join(dir, 'node_modules', name, 'package.json')).version}`] = { locations: [`node_modules/${name}`] };
  }
  writeFileSync(statePath, yaml.dump(state));
  mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'bin'));
  for (const name of ['dependency-audit.mjs', 'braces-patch-verification.mjs']) cpSync(join(root, 'scripts', name), join(dir, 'scripts', name));
  writeFileSync(join(dir, 'bin/yarn'), '#!/bin/sh\nexit 0\n'); chmodSync(join(dir, 'bin/yarn'), 0o755);
  const preload = join(dir, 'preload.mjs');
  writeFileSync(preload, `globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify({ braces: [advisory] }))});\n`);
  const alias = join(dir, 'audit-link.mjs'); symlinkSync('scripts/dependency-audit.mjs', alias);
  const run = () => spawnSync(process.execPath, ['--import', preload, alias], {
    cwd: dir, env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, encoding: 'utf8', timeout: 15000,
  });
  const clean = run(); assert.equal(clean.status, 0, clean.stderr + clean.stdout); assert.match(clean.stdout, /verified source mitigation: braces/);
  writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("controlled registry outage"); };\n');
  const outage = run(); assert.equal(outage.status, 1); assert.match(outage.stdout, /controlled registry outage/);
  writeFileSync(join(dir, 'node_modules/braces/index.js'), 'module.exports = () => [];\n');
  const tampered = run(); assert.equal(tampered.status, 1); assert.match(tampered.stdout, /unreviewed braces bytes/);
});

test('gateway absence check rejects aliases even when executable package metadata is missing or empty', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-dependencies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'packages/gateway'), { recursive: true });
  writeJson(join(dir, 'packages/gateway/package.json'), { name: '@idlezero/gateway', dependencies: {} });
  assert.match(verifyGatewayDependencies(dir), /development packages absent/);
  const alias = join(dir, 'node_modules/renamed');
  cpSync(join(root, 'node_modules/braces'), alias, { recursive: true });
  assert.throws(() => verifyGatewayDependencies(dir), /development package shipped: braces/);
  rmSync(join(alias, 'package.json'));
  assert.throws(() => verifyGatewayDependencies(dir), /unknown dependency package identity/);
  writeJson(join(alias, 'package.json'), {});
  assert.throws(() => verifyGatewayDependencies(dir), /unknown dependency package identity/);
});
