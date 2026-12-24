#!/usr/bin/env node
/**
 * The dependency-audit gate — and the reason it is a FILE rather than a shell block in `ci.yml`.
 *
 * WHAT WENT WRONG (F09, plan/code review 2026-09-08). The gate lived as an inline `run:` block. It ended
 * `yarn npm audit ... 2>/dev/null || true` and `jq ... || echo 0`, so THREE different outcomes collapsed
 * into one: advisories found, the scan failed to run, and the report failed to parse. The reviewer replayed
 * the real block with a network error and with corrupt JSON; both printed `audit ok` and exited 0. A gate
 * that reports success when it never ran is worse than no gate, because it is also a claim.
 *
 * WHY IT SURVIVED, which is the actual root cause: a shell block embedded in YAML cannot be unit-tested, so
 * nothing could ever have caught it. Moving the decision into a pure function is the fix; the CI step becomes
 * a caller. `classifyAudit` takes the audit's bytes and exit code and returns a verdict — no process, no
 * network, no filesystem — so every failure mode above is a test case in `dependency-audit.test.mjs`.
 *
 * THE ONE RULE THIS FILE ENFORCES: an outcome we cannot READ is never an outcome we PASS. An unparseable
 * line, an unreadable severity, and an advisory with no GHSA id each fail closed, because each of them is a
 * way for a real vulnerability to leave through a hole shaped like tidiness.
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { inspectPatch, auditPatchedOrigins, isReviewedMitigation } from './braces-patch-verification.mjs';

/**
 * Advisories we have deliberately accepted, each with the reason it is not reachable here.
 *
 * An entry is a JUDGEMENT ON RECORD, not a mute button: it names the package, the advisory, and why the
 * code path cannot be reached in this product. A high advisory in a RUNTIME dependency is never acceptable
 * and must not appear here (repo CLAUDE.md, "Accepted tradeoffs").
 */
// SEC-P0-002/003: patched multer and Vite replace the historical exceptions.
// Keep no dead exemption: a future reintroduction must fail the security gate.
export const ACCEPTED_ADVISORIES = [];

/** Severities this gate is asked about. Anything at or above `high` blocks unless explicitly accepted. */
const BLOCKING_SEVERITIES = new Set(['high', 'critical']);

/**
 * The severity vocabulary this gate KNOWS. Anything outside it is not a lower severity — it is a severity we
 * cannot read, and this file's whole rule is that an outcome we cannot read is never an outcome we pass.
 *
 * This closes a FAIL-OPEN the file's own docblock claimed was already closed. The check used to be
 * `sev === null || BLOCKING_SEVERITIES.has(sev)`, which fails closed on an ABSENT severity and silently DROPS an
 * unrecognised one — so a report labelling something `severe`, or any future vocabulary, sailed through as
 * "clean". Measured before fixing: 'severe' -> clean, 'unknown' -> clean, while 'high'/'HIGH'/'Critical' blocked.
 * The run is already filtered to `--severity high`, so everything reported is high-or-worse by construction; an
 * unreadable label is a reason to stop, never a reason to skip.
 */
const KNOWN_SEVERITIES = new Set(['info', 'low', 'moderate', 'high', 'critical']);

/**
 * A GHSA id is `GHSA-xxxx-xxxx-xxxx`. Two deliberate choices, both learned by attacking this file before a
 * reviewer had to:
 *   - the character class is WIDE (`[0-9a-z]`) rather than GitHub's base32 alphabet. Being strict here fails to
 *     EXTRACT an id it does not recognise, and a missing id is treated as blocking — so a stricter class buys
 *     nothing and risks blocking a real advisory on a spelling technicality. Precision comes from the exact
 *     comparison against the allow-list, not from the alphabet.
 *   - BOTH boundaries are required, and I originally wrote only the trailing one. Without the trailing lookahead
 *     `GHSA-fx2h-pf6j-xcffZZ` yields the accepted id as a PREFIX; without the leading lookbehind
 *     `XGHSA-fx2h-pf6j-xcff` yields it as a SUFFIX. Fixing one and not its mirror is the sweep stopping one
 *     character short of its own sibling.
 */
const GHSA_RE = /(?<![0-9a-z-])GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}(?![0-9a-z-])/i;

/** Pull the advisory id out of wherever the report carries it. Yarn Berry puts it ONLY in `children.URL`. */
export function ghsaOf(entry) {
  const url = entry?.children?.URL ?? entry?.url ?? '';
  const direct = entry?.children?.GHSA ?? entry?.ghsa ?? '';
  const m = GHSA_RE.exec(String(direct)) ?? GHSA_RE.exec(String(url));
  return m ? m[0].toUpperCase() : null;
}

/** The reported severity, lowercased — or `null` when the report does not say, which is NOT the same as low. */
export function severityOf(entry) {
  const raw = entry?.children?.Severity ?? entry?.severity ?? null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim().toLowerCase();
}

export function packageOf(entry) {
  const v = entry?.value ?? entry?.children?.Package ?? null;
  return typeof v === 'string' && v.trim() ? v.trim() : '(unnamed package)';
}

/**
 * Decide what an audit run MEANS. Pure: no I/O, no clock, no randomness.
 *
 * @param {object} input
 * @param {string} input.stdout    raw NDJSON the audit printed
 * @param {string} [input.stderr]  captured for the failure message; never used to decide
 * @param {number} input.exitCode  the audit's exit status — non-zero means "advisories found" OR "it broke"
 * @param {string[]} [input.allowed] accepted GHSA ids (defaults to ACCEPTED_ADVISORIES)
 * @returns {{verdict:'clean'|'blocked'|'scan-failed', reason:string, blocking:Array, accepted:Array, parsed:number}}
 */
export function classifyAudit({ stdout, stderr = '', exitCode, allowed, patchProof }) {
  const allowSet = new Set((allowed ?? ACCEPTED_ADVISORIES.map((a) => a.ghsa)).map((g) => String(g).toUpperCase()));
  const lines = String(stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const parsed = [];
  const envelopes = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      // YARN SPEAKS TWO LANGUAGES ON THIS STREAM, and grading them the same way broke the gate in the one
      // direction nobody would have noticed: `yarn npm audit --json` does NOT print nothing when it finds
      // nothing — it prints a StreamReport envelope, `{"type":"info","name":1,"displayName":"YN0001",...,
      // "data":"No audit suggestions"}`. Graded as an advisory that has no `children`, that envelope has no
      // severity, so the "unreadable severity blocks" rule fired and CI hard-failed naming no package, no id and
      // no severity. The gate would therefore have broken on the exact day its own goal was reached — both
      // accepted advisories patched, nothing left to report. Verified against yarn 4.5.0's own bundle, which
      // contains that string, and reproduced end to end before fixing.
      if (entry && typeof entry === 'object' && typeof entry.type === 'string' && entry.children === undefined) {
        envelopes.push(entry);
        continue;
      }
      parsed.push(entry);
    } catch {
      // A report we cannot read is an UNKNOWN result, and an unknown result is not a pass. The old gate
      // turned this exact case into `0` findings.
      return {
        verdict: 'scan-failed',
        reason: `the audit report could not be parsed (offending line: ${line.slice(0, 160)}). The scan result is UNKNOWN, which is not a pass.`,
        blocking: [],
        accepted: [],
        parsed: parsed.length,
      };
    }
  }

  // An ERROR envelope is the tool telling us the run went wrong in its own words. Believe it.
  const errored = envelopes.find((e) => e.type === 'error');
  if (errored) {
    return {
      verdict: 'scan-failed',
      reason: `the audit reported an error of its own: ${String(errored.data ?? errored.displayName ?? 'unspecified').slice(0, 300)}`,
      blocking: [],
      accepted: [],
      parsed: parsed.length,
    };
  }

  // A report is only trustworthy if the process that produced it finished. `exitCode: -1` is this module's
  // marker for "did not exit normally" (a spawn error, or a kill that leaves `status === null`), and yarn writes
  // one complete JSON line per advisory — so a signal that lands between writes leaves a SHORT but perfectly
  // parseable report. Grading that as a complete one is a fail-open on the same axis as F09: an outcome we
  // cannot READ is never an outcome we pass, and a truncated report is exactly that.
  if (exitCode === -1) {
    return {
      verdict: 'scan-failed',
      reason:
        `the audit did not exit normally (no exit status), so its ${parsed.length} reported advisory(ies) may be a ` +
        `PARTIAL report — a kill between line writes leaves complete lines and a short list.` +
        (stderr.trim() ? ` stderr: ${stderr.trim().slice(0, 300)}` : ''),
      blocking: [],
      accepted: [],
      parsed: parsed.length,
    };
  }

  // Empty output is legitimate ONLY when the command itself succeeded: `yarn npm audit` exits 0 when it
  // finds nothing at or above the requested severity (emitting the info envelope handled above, or nothing).
  // A non-zero exit with nothing to show means it never got as far as producing a report.
  if (parsed.length === 0) {
    if (exitCode === 0) {
      return { verdict: 'clean', reason: 'the audit ran and reported no advisory at or above `high`.', blocking: [], accepted: [], parsed: 0 };
    }
    return {
      verdict: 'scan-failed',
      reason:
        `the audit exited ${exitCode} without producing a report — it could not RUN, so nothing was checked.` +
        (stderr.trim() ? ` stderr: ${stderr.trim().slice(0, 400)}` : ''),
      blocking: [],
      accepted: [],
      parsed: 0,
    };
  }

  const blocking = [];
  const accepted = [];
  const mitigated = [];
  for (const entry of parsed) {
    const sev = severityOf(entry);
    const ghsa = ghsaOf(entry);
    const pkg = packageOf(entry);

    // The run is already filtered to `--severity high`, so an entry whose severity we cannot READ is a
    // high-or-worse advisory with an unreadable label — never a reason to drop it. The previous jq filter
    // silently discarded exactly these, and so did the first version of this line, which treated an unrecognised
    // string as "some lower severity" instead of as "unreadable".
    const isBlockingSeverity = sev === null || !KNOWN_SEVERITIES.has(sev) || BLOCKING_SEVERITIES.has(sev);
    if (!isBlockingSeverity) continue;

    if (sev === 'high' && ghsa === 'GHSA-VFJ7-8CJW-P6XM' && isReviewedMitigation(entry, patchProof)) {
      mitigated.push({ package: pkg, ghsa, severity: sev });
      continue;
    }

    // An advisory with no id cannot be matched against the allow-list. Treating "unmatched" as "accepted"
    // would let every unidentifiable advisory through, so it fails closed instead.
    // Existing accepted risk is package-bound and high-only. A reused ID on a
    // different package, unreadable label or severity escalation needs review.
    const policyPackage = ACCEPTED_ADVISORIES.find(a => a.ghsa.toUpperCase() === ghsa)?.package;
    if (ghsa && allowSet.has(ghsa) && sev === 'high' && (allowed !== undefined || policyPackage === pkg)) {
      accepted.push({ package: pkg, ghsa, severity: sev ?? 'unstated' });
      continue;
    }
    blocking.push({
      package: pkg,
      ghsa: ghsa ?? '(no advisory id in the report)',
      severity: sev === null ? 'unstated (treated as blocking)' : KNOWN_SEVERITIES.has(sev) ? sev : `${sev} — UNRECOGNISED, treated as blocking`,
      issue: entry?.children?.Issue ?? '',
    });
  }

  if (blocking.length > 0) {
    return {
      verdict: 'blocked',
      reason: `${blocking.length} high/critical advisory(ies) are not on the accepted list.`,
      blocking,
      accepted,
      mitigated,
      parsed: parsed.length,
    };
  }
  return {
    verdict: 'clean',
    reason: `the audit ran; ${accepted.length} accepted and ${mitigated.length} source-mitigated advisory(ies); no unresolved high/critical finding.`,
    blocking: [],
    accepted,
    mitigated,
    parsed: parsed.length,
  };
}

/** Render a verdict for a human reading CI output. Kept separate so the decision stays pure. */
export function formatVerdict(v) {
  const out = [];
  if (v.verdict === 'clean') {
    out.push(`audit ok — ${v.reason}`);
    for (const a of v.accepted) out.push(`  accepted: ${a.package} ${a.ghsa} (${a.severity})`);
    for (const a of v.mitigated ?? []) out.push(`  verified source mitigation: ${a.package} ${a.ghsa} (${a.severity})`);
    return out.join('\n');
  }
  if (v.verdict === 'blocked') {
    out.push(`::error::dependency audit FAILED — ${v.reason}`);
    for (const b of v.blocking) out.push(`  BLOCKING: ${b.package} ${b.ghsa} [${b.severity}] ${b.issue}`);
    for (const a of v.accepted) out.push(`  accepted: ${a.package} ${a.ghsa} (${a.severity})`);
    for (const a of v.mitigated ?? []) out.push(`  verified source mitigation: ${a.package} ${a.ghsa} (${a.severity})`);
    return out.join('\n');
  }
  return `::error::dependency audit COULD NOT RUN — ${v.reason}`;
}

/** The real invocation. Separated from the decision so the decision is testable without a network. */
export function runAudit(spawn = spawnSync) {
  const res = spawn('yarn', ['npm', 'audit', '--severity', 'high', '--all', '--recursive', '--json'], {
    encoding: 'utf8',
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120000,
  });
  // A spawn that never started (yarn missing, ENOENT) has no exit code at all — that is a failed scan, and
  // reporting it as exit 0 would recreate the very hole this file closes.
  if (res.error) return { stdout: '', stderr: String(res.error.message ?? res.error), exitCode: -1 };
  // `status === null` means the child did not exit normally — it was killed by a signal. Map it to the same
  // -1 the spawn-error path uses, and keep the signal in stderr so the failure is diagnosable (§3.7).
  const killed = res.status === null;
  const stderr = `${res.stderr ?? ''}${killed && res.signal ? `\n(killed by ${res.signal})` : ''}`;
  return { stdout: res.stdout ?? '', stderr, exitCode: killed ? -1 : res.status };
}

/**
 * Is this module the process entry point?
 *
 * EXPORTED AND INJECTABLE because the rest of this file exists to make a decision testable, and I originally left
 * the one branch that decides whether the gate RUNS AT ALL untestable — which is the funniest possible place to
 * skip it.
 *
 * `realpath` is the part that matters, and it closes a FAIL-OPEN hole. Node resolves module specifiers through the
 * real path, so `import.meta.url` is already canonical, while `process.argv[1]` is whatever the caller typed.
 * Invoked through a symlink the two differ, the guard answers false, the CLI never runs, and the process exits
 * **0** having checked nothing. A gate that a packaging change can silently turn into a no-op is not a gate.
 * Measured before fixing: through a symlink the naive comparison returned false, the resolved one returned true.
 *
 * An unreadable argv[1] falls back to the raw path rather than throwing: this branch decides only whether to RUN,
 * never whether the audit passed, so refusing to start would be a different and worse failure.
 */
export function isEntryPoint(argv1, moduleUrl, realpath = realpathSync) {
  if (!argv1) return false;
  let resolved;
  try {
    resolved = realpath(argv1);
  } catch {
    resolved = argv1;
  }
  return moduleUrl === pathToFileURL(resolved).href;
}

/**
 * The whole CLI, as a function that RETURNS its exit code instead of calling process.exit.
 *
 * Extracted because the three lines that make this a gate had no coverage at all: the exit-code mapping, the
 * verdict rendering, and `runAudit`'s success path. A review demonstrated three mutations that kept every test
 * green, and one of them — returning exitCode 0 instead of the real status — restores F09 verbatim: a registry
 * failure then reads as an empty successful run and the gate reports "audit ok". A test suite that cannot see the
 * defect the file exists to prevent is decoration.
 */
export async function main({ audit = runAudit, inspect = inspectPatch, supplement = auditPatchedOrigins,
  write = (t) => process.stdout.write(t) } = {}) {
  try {
    const proof = inspect();
    write(`verified installed patch: ${JSON.stringify(proof)}\n`);
    const raw = audit();
    if (raw.stdout.trim()) write(raw.stdout.endsWith('\n') ? raw.stdout : `${raw.stdout}\n`);
    const verdict = classifyAudit(raw);
    write(`${formatVerdict(verdict)}\n`);
    const extra = await supplement(proof.payload);
    write(`patched npm origins: ${JSON.stringify(extra.payload)}\nprovider report: ${extra.raw}\n`);
    const patched = classifyAudit({ ...extra, patchProof: proof });
    write(`${formatVerdict(patched)}\n`);
    return verdict.verdict === 'clean' && patched.verdict === 'clean' ? 0 : 1;
  } catch (error) {
    write(`::error::dependency audit COULD NOT RUN — ${error.message}\n`);
    return 1;
  }
}

// CLI: only when this file is the entry point, so importing it for tests never shells out.
if (isEntryPoint(process.argv[1], import.meta.url)) {
  process.exitCode = await main();
}
