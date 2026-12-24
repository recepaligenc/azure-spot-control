/**
 * NOTHING MAY RAISE A CONSENT ROW — enforced, not merely intended (2026-09-08).
 *
 * `express-consent.repo.ts`'s `has()` decides whether an org may SKIP the approval step for a directory, and a
 * `true` sends the attempt straight to `granting` (`express-connect.service.ts:165-172`). So `verified` is not a
 * label, it is the gate. F05 established that a forged callback must never set it.
 *
 * The design round of 2026-09-08 went further and removed the RAISING BASIS itself. The hook that existed —
 * confirm our service principal in the customer's directory with a client-credentials token — carries no
 * information beyond the gate that would guard it: obtaining the verified id_token such a raise would require is
 * a user sign-in to our MULTI-TENANT app, which is itself the event that provisions the service principal there.
 * The probe would fire identically whether the administrator approved or clicked Cancel.
 *
 * WHY A SOURCE GATE AND NOT A BEHAVIOUR TEST. The property is "no code path can produce a raise", and a
 * behaviour test can only demonstrate that the paths it happens to exercise do not. The union having exactly one
 * member, and the writer taking no basis, is what makes the absence structural — so those two facts are what is
 * pinned. It reads the file with `readFileSync` rather than a shell search, deliberately: this host's `grep` is
 * ugrep, which silently reports no matches for a file containing a NUL byte (finding
 * `grep-silently-skips-four-source-files`), and a gate that can be blinded by a byte is not a gate.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoSrc = readFileSync(join(__dirname, 'express-consent.repo.ts'), 'utf8');
/**
 * The same source with COMMENTS REMOVED, for the assertions that count occurrences.
 *
 * Counting over the raw file counts prose, and this file's prose deliberately QUOTES the very pattern the rule
 * forbids — the `verifiedAt` docblock says "a bare `verified: true` is one shell command away". My first count
 * failed on exactly that, which is the right failure: an assertion about what the CODE does must not be movable
 * by what a comment says about it.
 */
const repoCode = repoSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const serviceSrc = readFileSync(join(__dirname, 'express-connect.service.ts'), 'utf8');

describe('the consent basis cannot be raised by editing a string', () => {
  it('GUARD THE GUARD: the sources this gate reads are actually there', () => {
    // A gate whose input silently became empty would pass forever while enforcing nothing.
    expect(repoSrc).toContain('ConsentBasis');
    expect(serviceSrc).toContain('consents.record(');
  });

  it('ConsentBasis has EXACTLY ONE member, and it is the honest one', () => {
    const decl = /export type ConsentBasis = ([^;]+);/.exec(repoSrc);
    expect(decl).not.toBeNull();
    const members = decl![1].split('|').map((m) => m.trim());
    expect(members).toEqual(["'callback-echo'"]);
  });

  it('record() takes NO basis argument — the writer cannot be handed a stronger one', () => {
    expect(repoSrc).toMatch(/async record\(ctx: OrgContext, tenantId: string, attemptId: string\): Promise<void>/);
    expect(repoSrc).not.toMatch(/async record\([^)]*basis/);
  });

  it('NOTHING WRITES `verified: true` — the only occurrence is the read filter', () => {
    // My first version of this asserted the string was absent entirely, and it failed: `has()`'s own FILTER
    // contains it. That assertion could not tell a write from a read, which is the distinction the whole rule is
    // about. So the check is on the UPDATE operators — a raise would have to appear inside `$set`/`$setOnInsert`.
    expect(repoCode).not.toMatch(/\$set(OnInsert)?:\s*\{[^}]*verified:\s*true/);
    // …and, belt and braces, `verified: true` occurs exactly once in the file: in the read filter above.
    const occurrences = repoCode.match(/verified:\s*true/g) ?? [];
    expect(occurrences).toHaveLength(1);
    // Line-based, because a character-class regex trips over the `)` in `key(tenantId)` inside the same call —
    // my second attempt did exactly that. The claim is simply: the one occurrence lives on a read.
    const line = repoCode.split('\n').find((l) => /verified:\s*true/.test(l))!;
    expect(line).toContain('findOne');
  });

  it('has() demands a real verifiedAt DATE, not merely the boolean', () => {
    // A bare `verified: true` is one shell command away for anyone who can reach the database, and it would buy a
    // permanent approval skip for a directory nobody approved. `$type: 'date'` refuses a conjured flag — and
    // refuses a string 'true' or a truthy number, which `$exists` alone would accept.
    expect(repoSrc).toMatch(/verified: true, verifiedAt: \{ \$type: 'date' \}/);
  });

  it('the one call site passes no basis', () => {
    expect(serviceSrc).toMatch(/consents\.record\(ctx,\s*verdict\.tenantId,\s*attemptId\)/);
    expect(serviceSrc).not.toMatch(/consents\.record\([^)]*'entra-confirmed'/);
  });
});
