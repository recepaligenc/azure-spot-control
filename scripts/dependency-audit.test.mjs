/**
 * The dependency-audit gate, held to the failure it actually had.
 *
 * F09 (plan/code review 2026-09-08): the old inline CI block printed `audit ok` and exited 0 when the scan
 * NEVER RAN — proven by replaying the real shell with a network error and with corrupt JSON. The first two
 * tests here are that replay, expressed against the new decision function; they FAIL on the old behaviour by
 * construction, because the old behaviour returned "no findings" for both.
 *
 * The fixtures are REAL Yarn Berry audit lines, copied byte-for-byte from
 * process/review-logs/2026-09-08-refund-durability/implementation-dependency-audit.jsonl — a hand-written
 * approximation of the report shape is how the previous filter came to test `.value` (the package NAME)
 * against a list of GHSA ids and match nothing for weeks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyAudit, ghsaOf, severityOf, ACCEPTED_ADVISORIES, runAudit, isEntryPoint, main } from './dependency-audit.mjs';

/** A real line from a real run — do not "tidy" this shape. */
const REAL_HIGH = JSON.stringify({
  value: 'brace-expansion',
  children: {
    ID: 1123896,
    Issue: 'brace-expansion: DoS via exponential-time expansion of consecutive non-expanding {} groups',
    URL: 'https://github.com/advisories/GHSA-3jxr-9vmj-r5cp',
    Severity: 'high',
    'Vulnerable Versions': '>=2.0.0 <2.1.2',
    'Tree Versions': ['2.1.1'],
    Dependents: ['minimatch@npm:9.0.9'],
  },
});

const acceptedLine = (ghsa, pkg) =>
  JSON.stringify({ value: pkg, children: { ID: 1, Issue: 'accepted', URL: `https://github.com/advisories/${ghsa}`, Severity: 'high' } });

test('THE REGRESSION: a scan that could not run is NOT a pass', () => {
  // The exact replay the reviewer ran: the audit fails to reach the registry, prints nothing, exits non-zero.
  const v = classifyAudit({ stdout: '', stderr: 'getaddrinfo ENOTFOUND registry.yarnpkg.com', exitCode: 1 });
  assert.equal(v.verdict, 'scan-failed', 'the old gate answered "audit ok" here — that is the defect');
  assert.match(v.reason, /could not RUN/);
  assert.match(v.reason, /ENOTFOUND/, 'the real error must survive into the message, not be swallowed');
});

test('THE REGRESSION: an unparseable report is NOT a pass', () => {
  const v = classifyAudit({ stdout: '{"value":"brace-expansion", TRUNCATED', stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'scan-failed', 'the old `jq ... || echo 0` turned this into zero findings');
  assert.match(v.reason, /could not be parsed/);
});

test('a spawn that never started reports a failed scan, not a clean one', () => {
  const raw = runAudit(() => ({ error: new Error('spawn yarn ENOENT') }));
  assert.equal(raw.exitCode, -1);
  assert.equal(classifyAudit(raw).verdict, 'scan-failed');
});

test('exit 0 with no report is the one legitimate empty result', () => {
  const v = classifyAudit({ stdout: '', stderr: '', exitCode: 0 });
  assert.equal(v.verdict, 'clean');
  assert.equal(v.blocking.length, 0);
});

test('a non-zero exit WITH a readable report is findings, not a broken scan', () => {
  // `yarn npm audit` exits 1 precisely because it found something. That must be graded, never treated as an error.
  const v = classifyAudit({ stdout: REAL_HIGH, stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'blocked');
  assert.equal(v.blocking.length, 1);
  assert.equal(v.blocking[0].package, 'brace-expansion');
  assert.equal(v.blocking[0].ghsa, 'GHSA-3JXR-9VMJ-R5CP');
});

test('the accepted allow-list is matched on the ADVISORY id, never the package name', () => {
  // The original filter compared `.value` (a package name) against GHSA ids, so it matched nothing and the
  // two accepted highs counted as new. Pin the direction that broke.
  const allowed = ['GHSA-fx2h-pf6j-xcff'];
  const stdout = acceptedLine(allowed[0], 'vite');
  const v = classifyAudit({ stdout, stderr: '', exitCode: 1, allowed });
  assert.equal(v.verdict, 'clean');
  assert.equal(v.accepted.length, 1);
  assert.equal(v.blocking.length, 0);
});

test('one new advisory beside the accepted ones still fails the gate', () => {
  const stdout = [...ACCEPTED_ADVISORIES.map((a) => acceptedLine(a.ghsa, a.package)), REAL_HIGH].join('\n');
  const v = classifyAudit({ stdout, stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'blocked');
  assert.equal(v.blocking.length, 1, 'the accepted ones must not mask the new one');
  assert.equal(v.accepted.length, ACCEPTED_ADVISORIES.length, 'and the accepted ones stay visible in the output');
});

test('an advisory whose severity cannot be read BLOCKS — it is not silently dropped', () => {
  // The run is already filtered to --severity high, so an unreadable label is a high-or-worse advisory with a
  // bad label. The old `select(.sev == "high" or "critical")` dropped exactly these.
  const stdout = JSON.stringify({ value: 'mystery', children: { URL: 'https://github.com/advisories/GHSA-3jxr-9vmj-r5cp' } });
  const v = classifyAudit({ stdout, stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'blocked');
  assert.match(v.blocking[0].severity, /unstated/);
});

test('an advisory with no id BLOCKS — an allow-list cannot match an absence', () => {
  const stdout = JSON.stringify({ value: 'anonymous', children: { Severity: 'critical', Issue: 'no URL field' } });
  const v = classifyAudit({ stdout, stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'blocked');
  assert.match(v.blocking[0].ghsa, /no advisory id/);
});

test('a severity below the gate does not block', () => {
  const stdout = JSON.stringify({ value: 'minor-thing', children: { Severity: 'moderate', URL: 'https://github.com/advisories/GHSA-3jxr-9vmj-r5cp' } });
  const v = classifyAudit({ stdout, stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'clean');
  assert.equal(v.blocking.length, 0);
});

test('blank lines in the NDJSON stream are not a parse failure', () => {
  const v = classifyAudit({ stdout: `\n${REAL_HIGH}\n\n`, stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'blocked');
  assert.equal(v.parsed, 1);
});

test('field readers pull from where Yarn Berry actually puts them', () => {
  const entry = JSON.parse(REAL_HIGH);
  assert.equal(ghsaOf(entry), 'GHSA-3JXR-9VMJ-R5CP');
  assert.equal(severityOf(entry), 'high');
  assert.equal(severityOf({ children: {} }), null, 'a missing severity is null, never a default');
});

test('every accepted advisory carries a written reason — an allow-list entry is a judgement on record', () => {
  for (const a of ACCEPTED_ADVISORIES) {
    assert.match(a.ghsa, /^GHSA-/, `${a.package} must be accepted by advisory id`);
    assert.ok(a.reason && a.reason.length > 20, `${a.package} needs a real reason, not a label`);
  }
});

/**
 * The PACKAGE and the ADVISORY must be the same fact.
 *
 * I got this wrong on the first write: I copied the pairing from the old ci.yml comment, which read "multer/vite"
 * while the regex listed the ids in the other order, so each reason ended up attached to the OTHER advisory. The
 * gate still passed — it matches on id alone — and the previous version of the test above still passed too,
 * because it only asked whether a reason EXISTED. A justification filed against the wrong advisory is not a
 * justification; it is a sentence. These fixtures are the real audit lines, so the pairing is checked against
 * data rather than against my memory of it.
 */
test('retired Vite advisory is blocked again rather than retained as a dead exemption', () => {
  assert.deepEqual(ACCEPTED_ADVISORIES, []);
  const v = classifyAudit({ stdout: acceptedLine('GHSA-fx2h-pf6j-xcff', 'vite'), exitCode: 1 });
  assert.equal(v.verdict, 'blocked');
});

/**
 * The multer accept is gone, so what needs guarding is the thing that REPLACED it.
 *
 * `@nestjs/platform-express` pins multer EXACTLY, so the patched version is only reached by a root `resolutions`
 * override. Delete that line and the install silently returns to the vulnerable version — and the audit would go
 * red again, but only on the next dependency change or CI run, with nothing saying why the pin ever existed.
 * This is the invariant in the one place it can be read.
 */
test('the multer override that replaced the accept is still pinned to a patched version', () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  const pinned = pkg.resolutions?.multer;
  assert.ok(pinned, 'the root resolutions override for multer is gone — the install falls back to the version Nest pins, which is vulnerable');
  const [major, minor] = String(pinned).split('.').map(Number);
  assert.ok(major > 2 || (major === 2 && minor >= 5), `multer must stay at or above the patched 2.5.0; found ${pinned}`);
});

test('multer is NOT on the accepted list any more — a dead exemption is how the next advisory gets waved through', () => {
  assert.equal(ACCEPTED_ADVISORIES.find((a) => a.package === 'multer'), undefined);
});

test('the Vite override keeps the fixed 6.4.5 line or newer', () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  const [major, minor, patch] = String(pkg.resolutions?.vite).split('.').map(Number);
  assert.ok(major > 6 || (major === 6 && (minor > 4 || (minor === 4 && patch >= 5))));
});

test('an id that merely STARTS with an accepted one is not accepted', () => {
  // Without a trailing boundary the regex returns the accepted prefix and an unrelated advisory sails through.
  const stdout = JSON.stringify({
    value: 'impostor',
    children: { Severity: 'high', URL: 'https://github.com/advisories/GHSA-fx2h-pf6j-xcffZZ' },
  });
  const v = classifyAudit({ stdout, stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'blocked', 'a longer id must not match the accepted prefix');
});

test('an id using characters outside GitHub base32 is still EXTRACTED, not silently dropped', () => {
  // Failing to extract means "no id", which blocks — safe, but it would block a real advisory for a spelling
  // reason. Extraction stays wide; precision comes from the exact allow-list comparison.
  const stdout = JSON.stringify({
    value: 'oddly-named',
    children: { Severity: 'high', URL: 'https://github.com/advisories/GHSA-a1b2-d3e4-f5g6' },
  });
  const v = classifyAudit({ stdout, stderr: '', exitCode: 1 });
  assert.equal(v.blocking[0].ghsa, 'GHSA-A1B2-D3E4-F5G6');
});

test('importing this module never shells out — the CLI guard is an identity test, not a filename test', async () => {
  // If the guard fired on import, this very test file would trigger a real `yarn npm audit`.
  const mod = await import('./dependency-audit.mjs');
  assert.equal(typeof mod.classifyAudit, 'function');
});

/**
 * The entry-point guard — a FAIL-OPEN I introduced myself and then found by attacking my own work.
 *
 * The first version compared `import.meta.url` to `pathToFileURL(process.argv[1])` directly. Node resolves module
 * specifiers through the REAL path, so through a symlink the two differ: the guard answers false, the CLI never
 * runs, and the process exits 0 having audited nothing. Measured with a real symlink before fixing — the naive
 * comparison returned false, the resolved one returned true. A gate that a packaging change can silently turn into
 * a no-op is not a gate, which is the whole point of the file this branch sits at the bottom of.
 */
const url = (p) => `file://${p}`;

test('the entry-point guard survives a SYMLINK — the fail-open that made the gate a silent no-op', () => {
  const real = '/opt/tools/dependency-audit.mjs';
  const link = '/usr/local/bin/dep-audit';
  const realpath = (p) => (p === link ? real : p);
  // The naive comparison this replaced: link !== real, so it answered false and the CLI never ran.
  assert.equal(url(link) === url(real), false, 'precondition: the two paths really do differ');
  assert.equal(isEntryPoint(link, url(real), realpath), true, 'resolved through realpath, the guard must fire');
});

test('the guard still says NO when this module is merely imported', () => {
  // argv[1] is the TEST runner, not this module — importing must never shell out to a real audit.
  assert.equal(isEntryPoint('/somewhere/vitest.mjs', url('/opt/tools/dependency-audit.mjs'), (p) => p), false);
});

test('an unreadable argv[1] falls back rather than throwing — this branch decides RUN, not PASS', () => {
  const boom = () => { throw new Error('ENOENT'); };
  assert.equal(isEntryPoint('/gone.mjs', url('/gone.mjs'), boom), true, 'falls back to the raw path');
  assert.doesNotThrow(() => isEntryPoint('/gone.mjs', url('/other.mjs'), boom));
});

test('no argv[1] at all is not an entry point', () => {
  assert.equal(isEntryPoint(undefined, url('/x.mjs'), (p) => p), false);
});

/**
 * The severity FAIL-OPEN, and its mirror in the id boundary.
 *
 * The file's docblock claimed twice that an unreadable severity fails closed. It did not: the check was
 * `sev === null || BLOCKING_SEVERITIES.has(sev)`, so an ABSENT severity blocked while an unrecognised STRING was
 * silently dropped. Measured before fixing — 'severe' and 'unknown' both returned `clean`. The run is already
 * filtered to `--severity high`, so everything reported is high-or-worse by construction and an unreadable label
 * is a reason to stop, not to skip.
 */
const sevLine = (sev) =>
  JSON.stringify({ value: 'x', children: { Severity: sev, URL: 'https://github.com/advisories/GHSA-3jxr-9vmj-r5cp' } });

test('THE FAIL-OPEN: an unrecognised severity string BLOCKS — it is unreadable, not lower', () => {
  for (const sev of ['severe', 'unknown', 'sev:high', '']) {
    const v = classifyAudit({ stdout: sevLine(sev), stderr: '', exitCode: 1 });
    assert.equal(v.verdict, 'blocked', `severity ${JSON.stringify(sev)} must block, not be dropped`);
  }
});

test('a KNOWN lower severity still passes — the fix must not turn the gate into a blanket refusal', () => {
  for (const sev of ['moderate', 'low', 'info']) {
    assert.equal(classifyAudit({ stdout: sevLine(sev), stderr: '', exitCode: 1 }).verdict, 'clean', sev);
  }
});

test('the blocking row says WHY, so an operator can tell "unstated" from "unrecognised"', () => {
  const unstated = classifyAudit({ stdout: JSON.stringify({ value: 'x', children: { URL: 'https://github.com/advisories/GHSA-3jxr-9vmj-r5cp' } }), stderr: '', exitCode: 1 });
  assert.match(unstated.blocking[0].severity, /unstated/);
  const weird = classifyAudit({ stdout: sevLine('severe'), stderr: '', exitCode: 1 });
  assert.match(weird.blocking[0].severity, /UNRECOGNISED/);
});

test('the id boundary holds on BOTH sides — a suffix match is the mirror of the prefix one', () => {
  const suffix = JSON.stringify({ value: 'impostor', children: { Severity: 'high', URL: 'https://github.com/advisories/XGHSA-fx2h-pf6j-xcff' } });
  assert.equal(classifyAudit({ stdout: suffix, stderr: '', exitCode: 1 }).verdict, 'blocked', 'a longer id must not match the accepted suffix');
});

/**
 * The three lines that make this a GATE — previously untested, and a review showed three mutations that kept
 * every other test green. One of them (returning exitCode 0 from runAudit) restores F09 verbatim.
 */
const CLEAN_RUN_BYTES = '{"type":"info","name":1,"displayName":"YN0001","indent":"","data":"No audit suggestions"}\n';

test('THE REAL CLEAN RUN: yarn prints a report ENVELOPE, not nothing — and that is not an advisory', () => {
  // Verified against yarn 4.5.0's own bundle, which contains "No audit suggestions". Graded as an advisory this
  // envelope has no severity, so the "unreadable severity blocks" rule fired and the gate hard-failed naming no
  // package — on the exact day its own goal (both accepted advisories patched) was reached.
  const v = classifyAudit({ stdout: CLEAN_RUN_BYTES, stderr: '', exitCode: 0 });
  assert.equal(v.verdict, 'clean');
  assert.equal(v.blocking.length, 0);
});

test('an ERROR envelope is the tool saying the run went wrong — believe it', () => {
  const v = classifyAudit({ stdout: '{"type":"error","displayName":"YN0035","data":"request failed"}\n', stderr: '', exitCode: 1 });
  assert.equal(v.verdict, 'scan-failed');
  assert.match(v.reason, /request failed/);
});

test('a report from a process that did NOT exit normally is PARTIAL, not clean', () => {
  // yarn writes one complete JSON line per advisory, so a kill between writes leaves a short but parseable list.
  const allowed = ['GHSA-fx2h-pf6j-xcff'];
  const twoAccepted = acceptedLine(allowed[0], 'vite');
  assert.equal(classifyAudit({ stdout: twoAccepted, stderr: '', exitCode: -1, allowed }).verdict, 'scan-failed');
  assert.equal(classifyAudit({ stdout: twoAccepted, stderr: '', exitCode: 1, allowed }).verdict, 'clean', 'a normal exit still grades');
});

test('runAudit carries the REAL exit status through — the mutation that restores F09', () => {
  assert.equal(runAudit(() => ({ status: 1, stdout: 'x', stderr: '' })).exitCode, 1);
  assert.equal(runAudit(() => ({ status: 0, stdout: '', stderr: '' })).exitCode, 0);
  // killed by a signal: no status at all, and the signal must survive into stderr for diagnosis
  const killed = runAudit(() => ({ status: null, signal: 'SIGKILL', stdout: 'partial', stderr: '' }));
  assert.equal(killed.exitCode, -1);
  assert.match(killed.stderr, /SIGKILL/);
});

test('runAudit asks for the severity the gate is about — pinned as argv, not as a comment', () => {
  let seen;
  runAudit((cmd, args) => { seen = [cmd, ...args]; return { status: 0, stdout: '', stderr: '' }; });
  assert.equal(seen[0], 'yarn');
  assert.deepEqual(seen.slice(1, 4), ['npm', 'audit', '--severity']);
  assert.equal(seen[4], 'high', 'asking for `critical` would silently stop blocking the class this gate exists for');
  assert.ok(seen.includes('--json') && seen.includes('--all') && seen.includes('--recursive'));
});

test('the exit code follows the verdict — clean 0, everything else 1', async () => {
  const out = [];
  const write = (t) => out.push(t);
  const controls = { inspect: () => ({ payload: { braces: ['3.0.3'] } }), supplement: async () => ({ stdout: '', exitCode: 0, raw: '{}' }), write };
  assert.equal(await main({ ...controls, audit: () => ({ stdout: CLEAN_RUN_BYTES, stderr: '', exitCode: 0 }) }), 0);
  assert.equal(await main({ ...controls, audit: () => ({ stdout: REAL_HIGH, stderr: '', exitCode: 1 }) }), 1);
  assert.equal(await main({ ...controls, audit: () => ({ stdout: '', stderr: 'ENOTFOUND', exitCode: 1 }) }), 1);
  assert.ok(out.join('').includes('::error::'), 'a failure must render an error line, not a quiet one');
});

test('accepted risk cannot hide a foreign package, unreadable severity or critical escalation', () => {
  for (const [pkg, severity] of [['braces', 'high'], ['vite', 'severe'], ['vite', 'critical']]) {
    const stdout = JSON.stringify({ value: pkg, children: {
      URL: 'https://github.com/advisories/GHSA-fx2h-pf6j-xcff', Severity: severity,
    } });
    assert.equal(classifyAudit({ stdout, exitCode: 1 }).verdict, 'blocked');
  }
});
