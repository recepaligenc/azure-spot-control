#!/usr/bin/env node
/**
 * Collision-aware lint Stop-gate (global §1.7 guard 2b + enforcement branch (c), owner rule 2026-07-19).
 *
 * Default = the old behavior: `yarn lint` fails → BLOCK the stop. The ONE narrow exception (fail-closed):
 * when EVERY file eslint reports lives in an OPEN entry of process/collisions.json (a durable, evidenced
 * cross-lane collision record — non-empty owningLane + evidence required), the block downgrades to a
 * loud REPORT: another session's in-flight breakage must never force THIS session to edit that lane's
 * files ("fix lint" takeover), and equally must never be silently hidden.
 *
 * Fail-closed rules: unreadable/invalid registry → block; a failing file not covered by an open entry →
 * block; eslint output with no parseable file paths → block. The report path still prints the findings.
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));

let out = '';
try {
  execSync('yarn lint', { cwd: repo, env: { ...process.env, PATH: `${process.env.HOME}/.local/bin:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  process.exit(0); // lint green — nothing to gate
} catch (e) {
  out = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
}

const block = (reason) => {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
};

// Failing files: eslint prints each as an absolute path on its own line.
const failingFiles = [...new Set(
  out.split('\n').map((l) => l.trim()).filter((l) => /^\/[^ ]+\.(ts|tsx|js|jsx|mjs|cjs)$/.test(l)),
)].map((f) => relative(repo, f));

if (failingFiles.length === 0) {
  block(`Stop blocked — \`yarn lint\` failed (no per-file findings parsed — fail-closed):\n${out}`);
}

let registry;
try {
  registry = JSON.parse(readFileSync(join(repo, 'process', 'collisions.json'), 'utf8'));
} catch {
  block(`Stop blocked — \`yarn lint\` failed and process/collisions.json is missing/invalid (fail-closed):\n${out}`);
}

const openCovered = new Set(
  (registry.collisions ?? [])
    .filter((c) => c.status === 'open' && typeof c.owningLane === 'string' && c.owningLane.trim() !== '' && typeof c.evidence === 'string' && c.evidence.trim() !== '')
    .flatMap((c) => c.files ?? []),
);

const uncovered = failingFiles.filter((f) => !openCovered.has(f));
if (uncovered.length > 0) {
  block(`Stop blocked — \`yarn lint\` failed. Fix the lint errors below before ending (files NOT covered by an open cross-lane collision record: ${uncovered.join(', ')}):\n${out}`);
}

// Every failing file is another lane's evidenced open collision — REPORT loudly, do not block (never "fix through").
process.stdout.write(JSON.stringify({
  systemMessage:
    `⚠ lint is RED only inside another session's in-flight files (open collision record(s) in process/collisions.json cover: ${failingFiles.join(', ')}). ` +
    'Per the no-takeover rule this session must not edit them; the owning lane resolves its own diagnostics. Findings:\n' + out.slice(0, 2000),
}));
process.exit(0);
