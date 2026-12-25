/** Execute the real runner with fake workloads: no build, DB, Docker or provider calls. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceSnapshot } from './verify-evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('fixture did not reach its expected state');
    await pause(10);
  }
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'verify-regression-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const dir of ['scripts', 'packages/sample/src', 'docs', 'design', 'process', '.data', '.verify-logs']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const name of ['verify.sh', 'verify-evidence.mjs']) copyFileSync(join(here, name), join(root, 'scripts', name));
  for (const [name, text] of Object.entries({
    'package.json': '{}', 'packages/sample/src/index.js': 'export const value = 1;',
    'PLAN.md': 'plan', 'STATUS.md': 'status', 'CONFORMANCE.md': 'conformance',
    'docs/DOMAIN.md': 'domain', 'design/active.md': 'design', 'process/lifecycle.json': '{}',
  })) writeFileSync(join(root, name), text);
  return root;
}

// Exported functions keep interception intact when verify.sh prepends ~/.local/bin to PATH.
// Only the evidence helper executes real Node; fake node never runs the registered suites recursively.
const fakeCommands = `
fixture_step() {
  printf '%s | %s\\n' "$FIXTURE_TAG" "$*"
  if [ "$1" = yarn ] && [ "$2" = lint ]; then
    if [ -n "$FIXTURE_CHILD_SCRIPT" ]; then command node "$FIXTURE_CHILD_SCRIPT"; fi
    if [ -n "$FIXTURE_READY" ]; then
      touch "$FIXTURE_READY"
      while [ ! -e "$FIXTURE_RELEASE" ]; do sleep 0.01; done
    fi
    [ "$FIXTURE_FAIL" != 1 ] || return 7
  fi
  if [ "$1" = node ] && [ "$2" = --test ]; then
    case "$FIXTURE_BAD_STATUS" in
      malformed) printf '0 nope\\n' > "$WORK/lint.status";;
      missing) rm -f "$WORK/lint.status";;
      missing-log) rm -f "$WORK/lint.log";;
    esac
  fi
  return 0
}
yarn() { fixture_step yarn "$@"; }
node() { if [ "$1" = scripts/verify-evidence.mjs ]; then command node "$@"; else fixture_step node "$@"; fi; }
sh() { fixture_step sh "$@"; }
python3() { fixture_step python3 "$@"; }
docker() { return 0; }
export -f fixture_step yarn node sh python3 docker
exec /bin/bash "$1"
`;

function run(root, options = {}) {
  const child = spawn('/bin/bash', ['-c', fakeCommands, 'fixture', join(root, 'scripts/verify.sh')], {
    cwd: root, env: { ...process.env, VERIFY_JOBS: '1', VERIFY_TEST_WORKERS: '1', VERIFY_TIMING: '0',
      VERIFY_LOG_DIR: join(root, '.verify-logs'), FIXTURE_TAG: 'fixture', FIXTURE_FAIL: '0', FIXTURE_BAD_STATUS: '',
      FIXTURE_READY: '', FIXTURE_RELEASE: '', FIXTURE_CHILD_SCRIPT: '', ...options }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => { clearTimeout(timeout); resolve({ code, signal, output }); });
  });
  return { child, done };
}
function evidence(root, directory = '.verify-logs') {
  return readdirSync(join(root, directory)).filter((name) => name.startsWith('verify-run-')).map((name) => {
    const path = join(root, directory, name);
    return { path, manifest: json(join(path, 'manifest.json')) };
  });
}
function assertComplete(record, tag, status) {
  const { path, manifest } = record;
  assert.equal(manifest.status, status);
  assert.equal(manifest.steps.length, 11);
  assert.equal(manifest.source.changed, false);
  assert.equal(manifest.source.beforeDigest, manifest.source.afterDigest);
  assert.equal(json(join(path, manifest.source.before)).root, manifest.root);
  for (const step of manifest.steps) {
    assert.match(readFileSync(join(path, step.log), 'utf8'), new RegExp(`^${tag} \\|`));
    assert.match(step.logSha256, /^[0-9a-f]{64}$/);
    assert.match(step.statusSha256, /^[0-9a-f]{64}$/);
    assert.notEqual(step.status, 'incomplete');
  }
}

test('failure then success keeps BOTH full runs and pre-existing files; stale logs cannot impersonate success', async (t) => {
  const root = fixture(t);
  const sentinel = join(root, '.verify-logs', 'lint.log');
  writeFileSync(sentinel, 'pre-existing failure log, not owned by this run');
  const failed = await run(root, { FIXTURE_TAG: 'failure', FIXTURE_FAIL: '1' }).done;
  assert.equal(failed.code, 1, failed.output);
  assert.doesNotMatch(failed.output, /verify green/);
  assert.equal(evidence(root).length, 1, 'a failed run must preserve its own directory and manifest');
  const first = evidence(root)[0];
  assertComplete(first, 'failure', 'failed');
  assert.equal(first.manifest.steps[0].exitCode, 7);
  const firstBytes = readFileSync(join(first.path, 'manifest.json'), 'utf8');
  const passed = await run(root, { FIXTURE_TAG: 'success' }).done;
  assert.equal(passed.code, 0, passed.output);
  assert.match(passed.output, /verify green/);
  const records = evidence(root);
  assert.equal(records.length, 2);
  const second = records.find((record) => record.path !== first.path);
  assertComplete(second, 'success', 'passed');
  assert.match(passed.output, new RegExp(second.manifest.runId));
  assert.equal(readFileSync(join(first.path, 'manifest.json'), 'utf8'), firstBytes);
  assert.equal(readFileSync(sentinel, 'utf8'), 'pre-existing failure log, not owned by this run');
});

test('concurrent runs sharing even a source-directory log parent have distinct evidence and no cross-talk', async (t) => {
  const root = fixture(t);
  const ready = join(root, '.data', 'ready');
  const release = join(root, '.data', 'release');
  const common = { VERIFY_LOG_DIR: join(root, 'packages') };
  const first = run(root, { ...common, FIXTURE_TAG: 'one', FIXTURE_READY: ready, FIXTURE_RELEASE: release });
  t.after(() => { if (existsSync(dirname(release))) writeFileSync(release, 'release'); });
  await until(() => existsSync(ready));
  const second = await run(root, { ...common, FIXTURE_TAG: 'two', FIXTURE_FAIL: '1' }).done;
  assert.equal(second.code, 1, second.output);
  writeFileSync(release, 'release');
  const result = await first.done;
  assert.equal(result.code, 0, result.output);
  const records = evidence(root, 'packages');
  assert.equal(records.length, 2);
  assertComplete(records.find((r) => r.manifest.status === 'passed'), 'one', 'passed');
  assertComplete(records.find((r) => r.manifest.status === 'failed'), 'two', 'failed');
  const snapshot = json(join(records[0].path, 'source-before.json'));
  assert(snapshot.files.some((file) => file.path === 'packages/sample/src/index.js'), 'log parent must not exclude source');
});

test('SIGTERM preserves interrupted state, partial logs and pending steps without success', async (t) => {
  const root = fixture(t);
  const ready = join(root, '.data', 'ready');
  const release = join(root, '.data', 'release');
  const active = run(root, { FIXTURE_READY: ready, FIXTURE_RELEASE: release });
  t.after(() => { if (existsSync(dirname(release))) writeFileSync(release, 'release'); });
  await until(() => existsSync(ready));
  active.child.kill('SIGTERM');
  const result = await active.done;
  assert.equal(result.code, 130, result.output);
  assert.doesNotMatch(result.output, /verify green/);
  const [{ path, manifest }] = evidence(root);
  assert.equal(manifest.status, 'interrupted');
  assert.equal(manifest.exitCode, 130);
  assert(manifest.finishedAt);
  assert(manifest.steps.some((step) => step.status === 'incomplete'));
  assert.match(readFileSync(join(path, 'lint.log'), 'utf8'), /fixture \| yarn lint/);
});

test('SIGKILL leaves an explicit unfinished running marker, never a successful manifest', async (t) => {
  const root = fixture(t);
  const ready = join(root, '.data', 'ready');
  const release = join(root, '.data', 'release');
  const active = run(root, { FIXTURE_READY: ready, FIXTURE_RELEASE: release });
  await until(() => existsSync(ready));
  active.child.kill('SIGKILL');
  writeFileSync(release, 'release'); // Let the deliberately fake background step finish; no real processes were launched.
  const result = await active.done;
  assert.equal(result.signal, 'SIGKILL', result.output);
  assert.doesNotMatch(result.output, /verify green/);
  const [record] = evidence(root);
  await until(() => existsSync(join(record.path, 'lint.status')));
  assert.equal(record.manifest.status, 'running');
  assert.equal(record.manifest.exitCode, null);
  assert.equal(record.manifest.finishedAt, undefined);
  assert.match(record.manifest.note, /unfinished/);
});

for (const stubborn of [false, true]) {
  test(`SIGTERM cancels only its owned workload group, including a ${stubborn ? 'TERM-ignoring' : 'cooperative'} grandchild`, async (t) => {
    const root = fixture(t);
    const childScript = join(root, '.data', 'child.mjs');
    const grandchildScript = join(root, '.data', 'grandchild.mjs');
    const childPid = join(root, '.data', 'child.pid');
    const grandchildPid = join(root, '.data', 'grandchild.pid');
    writeFileSync(grandchildScript, `import { writeFileSync } from 'node:fs';
      process.on('SIGTERM', () => { ${stubborn ? '' : 'process.exit(0);'} });
      writeFileSync(${JSON.stringify(grandchildPid)}, String(process.pid)); setInterval(() => {}, 1000);`);
    writeFileSync(childScript, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
      const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });
      child.once('exit', () => process.exit(0)); process.on('SIGTERM', () => {});
      writeFileSync(${JSON.stringify(childPid)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const active = run(root, { FIXTURE_CHILD_SCRIPT: childScript });
    await until(() => existsSync(childPid) && existsSync(grandchildPid));
    const pids = [childPid, grandchildPid].map((path) => Number(readFileSync(path, 'utf8')));
    const isLive = (pid) => {
      try {
        process.kill(pid, 0);
        // A reparented, already-exited zombie is not a running worker. Linux CI/container init may reap later.
        return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
      } catch { return false; }
    };
    t.after(() => { for (const pid of pids) { if (isLive(pid)) process.kill(pid, 'SIGKILL'); } });
    active.child.kill('SIGTERM');
    const result = await active.done;
    assert.equal(result.code, 130, result.output);
    await until(() => pids.every((pid) => !isLive(pid)));
    assert.equal(evidence(root)[0].manifest.status, 'interrupted');
    assert.doesNotMatch(result.output, /verify green/);
  });
}

test('a changed doc-gate input during a passing workload invalidates the result', async (t) => {
  const root = fixture(t);
  const ready = join(root, '.data', 'ready');
  const release = join(root, '.data', 'release');
  const active = run(root, { FIXTURE_READY: ready, FIXTURE_RELEASE: release });
  await until(() => existsSync(ready));
  writeFileSync(join(root, 'STATUS.md'), 'changed while checking');
  writeFileSync(release, 'release');
  const result = await active.done;
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /source changed/);
  assert.doesNotMatch(result.output, /verify green/);
  const [{ manifest }] = evidence(root);
  assert.equal(manifest.status, 'failed');
  assert.equal(manifest.source.changed, true);
  assert.notEqual(manifest.source.beforeDigest, manifest.source.afterDigest);
  assert(manifest.steps.every((step) => step.status === 'passed'));
});

for (const bad of ['missing', 'malformed', 'missing-log']) {
  test(`${bad} step evidence cannot pass even when commands all succeeded`, async (t) => {
    const root = fixture(t);
    const result = await run(root, { FIXTURE_BAD_STATUS: bad }).done;
    assert.equal(result.code, 1, result.output);
    assert.doesNotMatch(result.output, /verify green/);
    const [{ manifest }] = evidence(root);
    assert.equal(manifest.status, 'incomplete');
    assert.equal(manifest.steps[0].status, 'incomplete');
  });
}

test('fingerprint includes live docs/design/contracts/config and omits actual secrets and generated outputs', (t) => {
  const root = fixture(t);
  for (const dir of ['packages/sample/dist', 'packages/sample/src/secrets', 'process/review-logs', '.vault']) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['.env', 'actual.env', 'packages/sample/.env.local', '.vault/token', 'packages/sample/dist/generated.js']) {
    writeFileSync(join(root, file), 'sensitive-value-must-not-be-recorded');
  }
  writeFileSync(join(root, '.env.example'), 'PUBLIC_TEMPLATE=');
  writeFileSync(join(root, 'packages/sample/src/secrets/vault-client.ts'), 'export class VaultClient {}');
  writeFileSync(join(root, 'packages/sample/src/env.ts'), 'export const required = [];');
  const before = sourceSnapshot(root);
  for (const path of ['PLAN.md', 'STATUS.md', 'CONFORMANCE.md', 'docs/DOMAIN.md', 'design/active.md',
    'process/lifecycle.json', 'packages/sample/src/index.js', 'packages/sample/src/secrets/vault-client.ts',
    'packages/sample/src/env.ts', '.env.example']) {
    assert(before.files.some((file) => file.path === path), `missing source input ${path}`);
  }
  assert(!before.files.some((file) => file.path === '.env' || file.path === 'actual.env' || file.path.includes('.env.local')));
  assert.doesNotMatch(JSON.stringify(before), /sensitive-value-must-not-be-recorded/);
  writeFileSync(join(root, '.env'), 'different secret');
  writeFileSync(join(root, 'process/review-logs', 'current.log'), 'new output');
  assert.equal(sourceSnapshot(root).digest, before.digest);
  writeFileSync(join(root, 'design/active.md'), 'changed design');
  assert.notEqual(sourceSnapshot(root).digest, before.digest);
});

test('unsupported source symlink fails closed with durable incomplete evidence', async (t) => {
  const root = fixture(t);
  symlinkSync(join(root, '.data'), join(root, 'packages/sample/src/linked'));
  const result = await run(root).done;
  assert.notEqual(result.code, 0);
  assert.doesNotMatch(result.output, /verify green/);
  const [{ manifest }] = evidence(root);
  assert.equal(manifest.status, 'incomplete');
});

test('a root config symlink is rejected instead of silently omitted from the fingerprint', async (t) => {
  const root = fixture(t);
  writeFileSync(join(root, '.data', 'config.mjs'), 'export default [];');
  symlinkSync(join(root, '.data', 'config.mjs'), join(root, 'eslint.config.mjs'));
  const result = await run(root).done;
  assert.notEqual(result.code, 0);
  assert.match(result.output, /source symlink/);
  assert.equal(evidence(root)[0].manifest.status, 'incomplete');
});

test('the helper can be imported through node stdin, without executing its CLI or statting a fictitious entry file', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-'], {
    input: `import { sourceSnapshot } from ${JSON.stringify(new URL('./verify-evidence.mjs', import.meta.url).href)}; console.log(typeof sourceSnapshot);`,
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'function');
});

test('actual verify registers this suite, and CI always retains the per-run directory', () => {
  const runner = readFileSync(join(here, 'verify.sh'), 'utf8');
  assert.match(runner, /launch "scripts-unit" node --test[^\n]*scripts\/verify\.test\.mjs/);
  // the Stop hook's own tests ran nowhere until 2026-10-23 — keep them inside the blocking path
  // PLAN-MODEL=OPTION2: the generated plan block is checked on every verify, and its generator's tests run with the scripts
  // transfer-lane-global (2026-10-28): the DEVRAL recorder's tests, incl. the byte-equality pin against ~/.agents/transfer-lane, run in verify
  // Deletion boundaries and DEV/PROD authority regressions must stay on the blocking path.
  assert.match(runner, /launch "scripts-unit" node --test[^\n]*scripts\/e2e-cleanup\.test\.mjs/);
  // OSS-P2-005: an old package scope or installation name coming back fails every verify
  assert.match(runner, /launch "old-names"[^\n]*rename-package-scope\.mjs --check && node scripts\/rename-installation-names\.mjs --check/);
  // the label order is the report order: it must equal the order the steps are launched in
  const labelOrder = /^labels=\(([^)]*)\)/m.exec(runner)[1].trim().split(/\s+/);
  const launchOrder = [...runner.matchAll(/^launch "([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(labelOrder, launchOrder);
  const ci = readFileSync(join(here, '../.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /id: verify\s+run: \.\/scripts\/verify\.sh/);
  assert.match(ci, /Upload verify logs and source manifests\s+if: \$\{\{ always\(\) && steps\.verify\.outcome != 'skipped' \}\}[\s\S]*?path: \.verify-logs\/\s+include-hidden-files: true/);
});

test('source receipts exclude generated bytecode and the session inbox without hiding neighboring source or lifecycle input', (t) => {
  const root = fixture(t);
  const generated = ['scripts/__pycache__/gate.cpython-314.pyc', 'process/board-inbox/.follower.json'];
  const real = ['scripts/__pycache__/source.py', 'process/board-inbox-policy.json',
    'process/board-inbox-sibling/task.json', 'packages/sample/src/board-inbox/runtime.ts', 'process/lifecycle.json'];
  for (const file of [...generated, ...real]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), 'initial');
  }
  const before = sourceSnapshot(root);
  for (const file of generated) writeFileSync(join(root, file), 'runtime-only change');
  assert.equal(sourceSnapshot(root).digest, before.digest, 'cache/session activity must not invalidate a source receipt');
  for (const file of real) {
    const prior = sourceSnapshot(root).digest;
    writeFileSync(join(root, file), 'source change');
    assert.notEqual(sourceSnapshot(root).digest, prior, `${file} must remain a source input`);
  }
});
