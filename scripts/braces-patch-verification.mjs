/**
 * Yarn 4 omits patch: locators from npm audit. Audit their original npm versions
 * separately; never turn a patch locator or an empty Yarn report into a waiver.
 * The one mitigation below is bound to reviewed bytes AND executable behavior.
 * It limits nesting, not total expansion size or arbitrary malformed parent links.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import yaml from 'js-yaml';
import semver from 'semver';

export const PATCH_PATH = '.yarn/patches/braces-npm-3.0.3-depth-guard.patch';
export const PATCH_REFERENCE = `patch:braces@npm%3A3.0.3#~/${PATCH_PATH}`;
export const PATCH_LOCATOR = `braces@${PATCH_REFERENCE}::version=3.0.3&hash=8e50c0`;
const PATCH_CHECKSUM = '10c0/fae16d0080998fda25ba4bb012fea346bd257fe6df488f55db370fc945a0caab6970047fcd13da53b26613cfe53bb5b9bc8ad48c1e2a1ee201d46c678322ca3e';
export const PATCH_SHA256 = '90c0173e986161d0156bd537cd4dbe4571bd5493b74555838958fc0fe633a02b';
export const PATCH_FILES = Object.freeze({
  'package.json': '56f08b888a4f30dc7cf8a7dbb36ffe92b737912ba36abe9d069d32167c957ac7',
  'index.js': '332ea07c7b006361aad12aa994ca75dc1db8e8382b884909e2f38f10b85c88a4',
  'lib/compile.js': '51a48b3b43dfdbe46236ad90074a27752a3f6f6a091a8ac26e5338aca76fc96a',
  'lib/constants.js': 'f9fb688959232eee3e6ad7906a5b0e3234815db49ee857ef86983d65b917dc7c',
  'lib/expand.js': 'a9205bba81c690010ef237a2b1d279f0901a7cbff16d3ea7cdacd5ce756187a7',
  'lib/parse.js': 'ea400f09d9ef8360fa577ba46435f785cc5cc7041182b690006ace7508ba43f1',
  'lib/stringify.js': '0db52dcf27110580feeff76c690a6e87acaa0ea24075facb38eb9760939b2a9f',
  'lib/utils.js': 'b5a7596aa67730412b3c029ef09e84e6b67b8e445cffd35d1d295549c89066c7',
});
export const REVIEWED_ADVISORY = Object.freeze({
  package: 'braces', version: '3.0.3', ghsa: 'GHSA-VFJ7-8CJW-P6XM',
  issue: 'braces vulnerable to stack-exhaustion denial of service through deeply nested patterns',
  severity: 'high', vulnerable: '<=3.0.3',
});
const REVIEWED_NPM_ADVISORY = {
  id: 1240992, url: 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm',
  title: REVIEWED_ADVISORY.issue, severity: 'high', vulnerable_versions: '<=3.0.3',
  cwe: ['CWE-674'], cvss: { score: 7.5, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' },
};
export function isReviewedMitigation(entry, proof) {
  return isDeepStrictEqual(proof?.mitigation, REVIEWED_ADVISORY) && entry?.value === 'braces' &&
    isDeepStrictEqual(entry?.children?.['Tree Versions'], ['3.0.3']) &&
    isDeepStrictEqual(entry?.children?.['Provider Advisory'], REVIEWED_NPM_ADVISORY);
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const readYaml = path => yaml.load(readFileSync(path, 'utf8'), { schema: yaml.JSON_SCHEMA });
const within = (root, path) => {
  const real = realpathSync(path), rel = relative(root, real);
  assert(!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'), `path escapes root: ${path}`);
  return real;
};

export function npmOrigin(locator, depth = 0) {
  assert(depth < 12 && typeof locator === 'string', 'unsupported locator ancestry');
  const match = /^((?:@[^/@]+\/)?[^/@]+)@(.+)$/.exec(locator);
  assert(match, `invalid locator: ${locator}`);
  const [, name, ref] = match;
  if (ref.startsWith('virtual:')) {
    assert(ref.includes('#'), 'invalid virtual locator');
    return npmOrigin(`${name}@${ref.slice(ref.indexOf('#') + 1)}`, depth + 1);
  }
  if (ref.startsWith('patch:')) {
    assert(ref.includes('#'), 'invalid patch locator');
    const origin = npmOrigin(decodeURIComponent(ref.slice(6, ref.indexOf('#'))), depth + 1);
    assert.equal(origin.name, name, 'patch package identity changed');
    return { ...origin, patched: true };
  }
  assert(ref.startsWith('npm:') && semver.valid(ref.slice(4)), `non-exact npm patch origin: ${locator}`);
  return { name, version: ref.slice(4), patched: false };
}

export function patchedInventory(lock) {
  assert(object(lock) && object(lock.__metadata), 'invalid Yarn lock');
  const payload = Object.create(null), locators = [];
  for (const [key, entry] of Object.entries(lock)) {
    if (key === '__metadata') continue;
    assert(object(entry) && typeof entry.resolution === 'string', `invalid lock entry: ${key}`);
    if (!entry.resolution.includes('@patch:') && !entry.resolution.includes('#patch:')) continue;
    const origin = npmOrigin(entry.resolution);
    assert(origin.patched && origin.version === entry.version, 'patch version binding mismatch');
    payload[origin.name] ??= [];
    if (!payload[origin.name].includes(origin.version)) payload[origin.name].push(origin.version);
    locators.push(entry.resolution);
  }
  assert(locators.length, 'no patched npm inventory');
  return { payload, locators };
}

/** Traverse dependency containers only, including workspace links and npm aliases. */
export function installedBraces(root, state, dangling = []) {
  const seen = new Set(), found = new Set();
  const attestedNames = new Map();
  for (const [locator, entry] of Object.entries(state)) {
    if (locator === '__metadata') continue;
    const match = /^((?:@[^/@]+\/)?[^/@]+)@/.exec(locator);
    assert(match && object(entry) && Array.isArray(entry.locations), 'invalid installed package identity/locations');
    for (const location of entry.locations) {
      const real = within(root, resolve(root, location));
      if (!attestedNames.has(real)) attestedNames.set(real, new Set());
      attestedNames.get(real).add(match[1]);
    }
  }
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const workspaces = [];
  for (const pattern of manifest.workspaces ?? []) {
    assert(typeof pattern === 'string' && !isAbsolute(pattern) && !pattern.split('/').includes('..'), 'unsupported workspace path');
    const wildcard = pattern.endsWith('/*'), base = wildcard ? pattern.slice(0, -2) : pattern;
    assert(!/[*!?{}[\]]/.test(base), 'unsupported workspace glob');
    if (!existsSync(join(root, base))) continue;
    const candidates = wildcard ? readdirSync(join(root, base)).map(name => join(root, base, name)) : [join(root, base)];
    for (const candidate of candidates) if (existsSync(join(candidate, 'package.json'))) workspaces.push(within(root, candidate));
  }
  const moduleRoots = [join(root, 'node_modules'), ...workspaces.map(path => join(path, 'node_modules'))];
  const owned = path => {
    const real = within(root, path);
    assert(workspaces.includes(real) || moduleRoots.some(base => real === base || real.startsWith(`${base}/`)), `dependency path escapes installed tree: ${path}`);
    return real;
  };
  function visitModules(directory) {
    if (!existsSync(directory)) return;
    const real = owned(directory);
    if (seen.has(real)) return;
    seen.add(real);
    for (const entry of readdirSync(real, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const child = join(real, entry.name);
      if (entry.name.startsWith('@')) {
        for (const scoped of readdirSync(owned(child))) visitPackage(join(child, scoped));
      } else visitPackage(child);
    }
  }
  function visitPackage(directory) {
    // Old linker leftovers can be dangling symlinks. They have no executable
    // bytes; record only confirmed ENOENT links. Every Yarn-attested location is
    // still required to exist below, and EACCES/ELOOP/escapes never disappear.
    try { realpathSync(directory); } catch (error) {
      if (error.code === 'ENOENT' && lstatSync(directory).isSymbolicLink()) {
        dangling.push(relative(root, directory)); return;
      }
      throw error;
    }
    const real = owned(directory), manifest = join(real, 'package.json');
    // An executable index.js still resolves without package.json. Unknown package
    // identity must fail, otherwise deleting metadata hides an unsafe alias.
    assert(existsSync(manifest), `unknown dependency package identity: ${directory}`);
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    assert(object(pkg) && typeof pkg.name === 'string' && pkg.name.trim(), `unknown dependency package identity: ${directory}`);
    assert(attestedNames.get(real)?.has(pkg.name), `physical/attested package identity differs: ${directory}`);
    if (pkg.name === 'braces') found.add(real);
    visitModules(join(real, 'node_modules'));
  }
  for (const directory of moduleRoots) visitModules(directory);
  for (const [locator, entry] of Object.entries(state)) {
    if (locator === '__metadata') continue;
    assert(object(entry) && Array.isArray(entry.locations), 'invalid installed package locations');
    for (const location of entry.locations) visitModules(join(within(root, resolve(root, location)), 'node_modules'));
  }
  return [...found].sort();
}

/** Shared by the actual audit child and permanent tests; no arbitrary-AST safety claim. */
export function exerciseDepthGuard(braces) {
  let checks = 0;
  const controlled = fn => {
    assert.throws(fn, error => /(?:Input|AST) depth \(\d+\), exceeds max depth \(\d+\)/.test(error.message));
    checks++;
  };
  const actions = ['parse', 'compile', 'expand', 'stringify', 'create'];
  for (const method of actions) {
    for (const pair of ['{}', '()']) {
      const pattern = depth => pair[0].repeat(depth) + 'a' + pair[1].repeat(depth);
      braces[method](pattern(100)); checks++;
      controlled(() => braces[method](pattern(101)));
      controlled(() => braces[method](pattern(4000)));
      for (const [maxDepth, limit] of [[0, 0], [1.5, 1], [-3, 0], [NaN, 100], [Infinity, 100], [10000, 100]]) {
        controlled(() => braces[method](pattern(limit + 1), { maxDepth }));
      }
    }
  }
  for (const method of ['compile', 'expand', 'stringify']) {
    let node = { type: 'text', value: 'a' };
    for (let i = 0; i < 101; i++) node = { type: 'brace', nodes: [node] };
    controlled(() => braces[method]({ type: 'root', nodes: [node] }));
    const cycle = { type: 'root', nodes: [] }; cycle.nodes.push(cycle);
    controlled(() => braces[method](cycle));
  }
  assert.deepEqual(braces.expand('x/{a,b}/{1..3}'), ['x/a/1', 'x/a/2', 'x/a/3', 'x/b/1', 'x/b/2', 'x/b/3']); checks++;
  assert.equal(braces.stringify('{a,{b}}', { escapeInvalid: true }), '{a,{b}}'); checks++;
  assert.deepEqual(braces('x/{a,b}'), ['x/(a|b)']); checks++;
  return checks;
}

export function inspectPatch(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  root = realpathSync(root);
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.resolutions?.['braces@npm:^3.0.3'], PATCH_REFERENCE, 'missing reviewed resolution');
  assert.equal(hash(within(root, join(root, PATCH_PATH))), PATCH_SHA256, 'patch bytes changed');
  const lock = readYaml(join(root, 'yarn.lock')), inventory = patchedInventory(lock);
  const entry = Object.values(lock).find(value => value?.resolution === PATCH_LOCATOR);
  assert(entry && entry.checksum === PATCH_CHECKSUM, 'missing reviewed lock/checksum binding');
  assert.deepEqual(inventory.payload.braces, ['3.0.3'], 'unchecked patched braces version');
  assert(inventory.locators.filter(value => value.startsWith('braces@')).every(value => value === PATCH_LOCATOR), 'unchecked braces patch');
  const state = readYaml(join(root, 'node_modules/.yarn-state.yml'));
  assert(object(state) && object(state.__metadata), 'missing installed Yarn state');
  const attested = new Set();
  for (const [locator, installed] of Object.entries(state)) {
    if (!locator.startsWith('braces@')) continue;
    assert.equal(locator, PATCH_LOCATOR, 'unpatched installed braces locator');
    assert(Array.isArray(installed.locations) && installed.locations.length, 'no installed braces location');
    for (const location of installed.locations) attested.add(within(root, resolve(root, location)));
  }
  const dangling = [], copies = installedBraces(root, state, dangling);
  assert(copies.length, 'no installed braces copy');
  assert.deepEqual(copies, [...attested].sort(), 'physical/attested braces copies differ');
  for (const directory of copies) {
    const executableFiles = [];
    const walk = (at = '') => {
      for (const name of readdirSync(join(directory, at))) {
        if (name === 'node_modules') continue;
        const file = join(at, name), stat = lstatSync(join(directory, file));
        assert(!stat.isSymbolicLink(), `unreviewed package symlink: ${file}`);
        if (stat.isDirectory()) walk(file);
        else if (/\.(?:js|cjs|mjs)$/.test(name)) executableFiles.push(file);
      }
    };
    walk();
    assert.deepEqual(executableFiles.sort(), Object.keys(PATCH_FILES).filter(name => name.endsWith('.js')).sort(), 'unreviewed executable package file');
    for (const [name, expected] of Object.entries(PATCH_FILES)) {
      assert.equal(hash(within(root, join(directory, name))), expected, `unreviewed braces bytes: ${relative(root, directory)}/${name}`);
    }
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import {createRequire} from 'node:module'; import {exerciseDepthGuard} from ${JSON.stringify(import.meta.url)}; console.log(exerciseDepthGuard(createRequire(import.meta.url)(process.argv[1])));`, directory],
    { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, shell: false });
    assert(!child.error && child.status === 0 && /^\d+\s*$/.test(child.stdout), `installed depth guard failed: ${child.error?.message ?? child.stderr}`);
  }
  return { ...inventory, root, copies: copies.map(path => relative(root, path)), danglingUntrackedLinks: dangling.sort(), patchSha256: PATCH_SHA256,
    mitigation: REVIEWED_ADVISORY };
}

/** Public npm endpoint used by Yarn; includes every patched base, including built-in compatibility patches. */
export async function auditPatchedOrigins(payload, fetcher = fetch) {
  assert(object(payload) && Object.keys(payload).length, 'empty audit inventory');
  for (const [name, versions] of Object.entries(payload)) {
    assert(name && Array.isArray(versions) && versions.length && versions.every(version => semver.valid(version)), 'invalid audit inventory');
  }
  const response = await fetcher('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(60000),
  });
  assert(response.status === 200, `patched-origin audit HTTP ${response.status}`);
  // Bound the stream as well as the request; an oversized/truncated response is unknown.
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length; assert(size <= 8 * 1024 * 1024, 'patched-origin audit too large'); chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8'), parsed = JSON.parse(raw);
  assert(object(parsed), 'invalid patched-origin audit response');
  const entries = [];
  for (const [name, advisories] of Object.entries(parsed)) {
    assert(Object.hasOwn(payload, name) && Array.isArray(advisories), 'unexpected audit package');
    for (const advisory of advisories) {
      assert(object(advisory) && typeof advisory.url === 'string' && typeof advisory.title === 'string' &&
        typeof advisory.severity === 'string' && typeof advisory.vulnerable_versions === 'string' &&
        semver.validRange(advisory.vulnerable_versions) !== null, 'invalid patched-origin advisory');
      const versions = payload[name].filter(version => semver.satisfies(version, advisory.vulnerable_versions, { includePrerelease: true }));
      assert(versions.length, 'audit advisory does not bind a queried version');
      entries.push({ value: name, children: { ID: advisory.id, Issue: advisory.title, URL: advisory.url,
        Severity: advisory.severity, 'Vulnerable Versions': advisory.vulnerable_versions, 'Tree Versions': versions,
        'Provider Advisory': advisory } });
    }
  }
  return { payload, raw, stdout: entries.map(entry => JSON.stringify(entry)).join('\n'), exitCode: entries.length ? 1 : 0 };
}
