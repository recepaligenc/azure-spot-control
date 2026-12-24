/** Durable, per-run evidence for verify.sh. No environment values or source contents are recorded. */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_ROOTS = ['packages', 'scripts', 'infra', 'provision', '.github', 'docs', 'design', 'process'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '__screens__', '.verify-logs',
  'review-logs', '.cache', '.turbo', 'test-results', 'playwright-report', '.data', '.vault']);
// "secrets" is also an API source namespace; exclude secret value files, never that source directory.
const isSecret = (name) => (/\.env($|\.)/.test(name) && name !== '.env.example') || /\.(pem|key|p12|pfx)$/i.test(name);
const isGenerated = (path) => /\.(log|tsbuildinfo)$/.test(path)
  || /^packages\/web\/vite\.config\.(js|d\.ts)$/.test(path)
  || /(^|\/)__pycache__\/[^/]+\.py[co]$/.test(path);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const atomicJson = (path, value) => {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
};

/** Scope is explicit: source/config/docs, not installed dependencies, runtime state or historical evidence.
 * Reserved verify-run-* directories are outputs even when VERIFY_LOG_DIR is inside a source directory.
 * We never exclude an arbitrary log parent (VERIFY_LOG_DIR=packages must not hide package source).
 */
export function sourceSnapshot(root) {
  root = realpathSync(root);
  const files = [];
  const walk = (path) => {
    const name = basename(path);
    if (SKIP_DIRS.has(name) || isSecret(name) || name.startsWith('verify-run-')) return;
    const rel = relative(root, path).split('\\').join('/');
    // Local session relay state is neither a build input nor a product rule. Sibling/process source remains covered.
    if (rel === 'process/board-inbox') return;
    if (isGenerated(rel)) return;
    const stat = lstatSync(path);
    // Hashing a link name alone could silently miss changes to executable source outside the scope.
    if (stat.isSymbolicLink()) throw new Error(`source symlink is outside the supported fingerprint scope: ${rel}`);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) walk(join(path, entry));
    } else if (stat.isFile()) {
      files.push({ path: rel, sha256: sha256(readFileSync(path)), executable: !!(stat.mode & 0o111) });
    }
  };
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (SOURCE_ROOTS.includes(name) || stat.isFile() || stat.isSymbolicLink()) walk(path);
  }
  // Yarn's checked-in extensions are inputs; its cache/install state is not.
  for (const name of ['patches', 'plugins', 'releases', 'sdks', 'versions']) {
    const path = join(root, '.yarn', name);
    if (existsSync(path)) walk(path);
  }
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  if (!files.some((file) => file.path === 'package.json')) throw new Error('source scope has no package.json');
  return {
    root, algorithm: 'sha256', digest: sha256(JSON.stringify(files)), fileCount: files.length,
    scope: {
      roots: SOURCE_ROOTS, rootFiles: 'all non-secret, non-generated regular files (including live Markdown)',
      yarn: ['patches', 'plugins', 'releases', 'sdks', 'versions'],
      excludedDirectories: [...SKIP_DIRS], excludedRuntimePaths: ['process/board-inbox'], reservedOutputPrefix: 'verify-run-',
      excludedFiles: ['actual env files (public .env.example included)', '*.pem', '*.key', '*.p12', '*.pfx',
        '*.log', '*.tsbuildinfo', 'packages/web/vite.config.js', 'packages/web/vite.config.d.ts', 'Python __pycache__ bytecode (*.pyc/*.pyo)'],
      limitation: 'Does not freeze installed dependencies, environment values, historical review evidence or external services.',
    },
    files,
  };
}

export function startEvidence(root, directory, jobs, workers, labels) {
  if (!labels.length || new Set(labels).size !== labels.length || labels.some((label) => !/^[a-z][a-z0-9-]*$/.test(label))) {
    throw new Error('invalid expected step labels');
  }
  const manifest = {
    version: 1, runId: basename(directory), root: realpathSync(root), startedAt: new Date().toISOString(),
    status: 'running', exitCode: null, concurrency: { jobs: Number(jobs), testWorkers: Number(workers) },
    expectedSteps: labels, steps: [], source: { before: 'source-before.json', after: null, changed: null },
    note: 'running without finishedAt means unfinished; only status=passed is a completed successful run.',
  };
  atomicJson(join(directory, 'manifest.json'), manifest);
  atomicJson(join(directory, 'source-before.json'), sourceSnapshot(root));
}

export function finishEvidence(root, directory, requestedStatus, exitCode) {
  if (!['completed', 'interrupted', 'incomplete'].includes(requestedStatus)) throw new Error('invalid finish status');
  const manifest = readJson(join(directory, 'manifest.json'));
  const before = readJson(join(directory, 'source-before.json'));
  const after = sourceSnapshot(root);
  atomicJson(join(directory, 'source-after.json'), after);
  const steps = manifest.expectedSteps.map((label) => {
    const step = { label, log: `${label}.log`, statusFile: `${label}.status`, status: 'incomplete', exitCode: null, seconds: null };
    try {
      const record = readFileSync(join(directory, step.statusFile), 'utf8');
      const match = /^(\d{1,3}) ([0-9]+(?:\.[0-9]+)?)\n$/.exec(record);
      step.logSha256 = sha256(readFileSync(join(directory, step.log)));
      if (match && Number(match[1]) <= 255 && Number.isFinite(Number(match[2]))) {
        step.exitCode = Number(match[1]);
        step.seconds = Number(match[2]);
        step.status = step.exitCode === 0 ? 'passed' : 'failed';
        step.statusSha256 = sha256(record);
      }
    } catch { /* Missing/unreadable evidence never passes. */ }
    return step;
  });
  const changed = before.digest !== after.digest;
  const complete = steps.every((step) => step.status !== 'incomplete');
  const passed = requestedStatus === 'completed' && exitCode === 0 && complete && !changed
    && steps.every((step) => step.status === 'passed');
  const status = requestedStatus === 'interrupted' ? 'interrupted'
    : requestedStatus === 'incomplete' || !complete ? 'incomplete' : passed ? 'passed' : 'failed';
  const result = passed ? 0 : exitCode || 1;
  Object.assign(manifest, {
    finishedAt: new Date().toISOString(), status, exitCode: result, steps,
    source: { before: 'source-before.json', after: 'source-after.json', beforeDigest: before.digest, afterDigest: after.digest, changed },
  });
  atomicJson(join(directory, 'manifest.json'), manifest);
  if (changed) console.error('verify evidence: source changed during this run; rerun on a stable snapshot.');
  if (!complete) console.error('verify evidence: missing or malformed step evidence; this run is incomplete.');
  return result;
}

function main() {
  const [action, directory, ...args] = process.argv.slice(2);
  try {
    if (action === 'start') startEvidence(process.cwd(), directory, args[0], args[1], args.slice(2));
    else if (action === 'finish') process.exitCode = finishEvidence(process.cwd(), directory, args[0], Number(args[1]));
    else throw new Error('expected start or finish');
  } catch (error) {
    console.error(`verify evidence: ${error.message}`);
    // Preserve a machine-readable failure even if snapshotting/finalization failed. Never invent a pass.
    try {
      const path = join(directory, 'manifest.json');
      const manifest = readJson(path);
      const exitCode = action === 'finish' && Number.isInteger(Number(args[1])) && Number(args[1]) > 0
        && Number(args[1]) <= 255 ? Number(args[1]) : 1;
      Object.assign(manifest, { status: 'incomplete', exitCode, finishedAt: new Date().toISOString(), evidenceError: error.message });
      atomicJson(path, manifest);
    } catch { /* The existing running marker remains honest if the evidence destination became unwritable. */ }
    process.exitCode = 1;
  }
}

if (process.argv[1] && existsSync(resolve(process.argv[1]))
  && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) main();
