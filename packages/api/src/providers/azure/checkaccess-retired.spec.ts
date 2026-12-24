/**
 * REPRODUCTION (skill-bug-fix, 2026-07-27) — a test must not probe an endpoint the product has retired.
 *
 * THE DEFECT. `checkAccess` was replaced by the effective-permissions endpoint after live measurement showed it
 * could not discriminate (it answered NotAllowed to an action the identity held). The product moved; the live e2e
 * did not. It still POSTs to `Microsoft.Authorization/checkAccess`, so it asserts against behaviour no shipped code
 * has — a test that can neither pass for the right reason nor fail for one.
 *
 * WHY THIS IS THE RIGHT LAYER. The defect is not a runtime misbehaviour, so there is no request to replay: it is a
 * mismatch between what the product calls and what its test calls. The reproducible fact is therefore textual and
 * checked here — the retired endpoint must appear in NO production call site, and no test may keep probing it.
 * Asserting it in code keeps it true after this fix, which a one-off grep would not.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const API_ROOT = join(__dirname, '..', '..', '..');
const RETIRED = 'Microsoft.Authorization/checkAccess';

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (e === 'node_modules' || e === 'dist') return [];
    if (statSync(p).isDirectory()) return walk(p);
    return p.endsWith('.ts') ? [p] : [];
  });

/** Strip comments: the retired name is NAMED in explanatory blocks on purpose, and that must stay legal. */
const codeOnly = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('the retired checkAccess endpoint is called from nowhere', () => {
  const files = walk(API_ROOT).filter((f) => !f.endsWith('checkaccess-retired.spec.ts'));

  it('no PRODUCTION code posts to it — the product moved to the permissions endpoint', () => {
    const prod = files.filter((f) => !f.includes('.spec.') && !f.includes('/test/'));
    expect(prod.filter((f) => codeOnly(readFileSync(f, 'utf8')).includes(RETIRED)).map((f) => f.slice(API_ROOT.length + 1))).toEqual([]);
  });

  it('no TEST probes it either — a test aimed at a retired endpoint measures nothing', () => {
    // This is the assertion that FAILS before the fix: live-azure-capability.e2e-spec.ts still probes it.
    const tests = files.filter((f) => f.includes('.spec.') || f.includes('/test/'));
    expect(tests.filter((f) => codeOnly(readFileSync(f, 'utf8')).includes(RETIRED)).map((f) => f.slice(API_ROOT.length + 1))).toEqual([]);
  });

  it('the replacement IS used — guard the guard, so this cannot pass by the whole feature vanishing', () => {
    const uses = files.filter((f) => codeOnly(readFileSync(f, 'utf8')).includes('Microsoft.Authorization/permissions'));
    expect(uses.length).toBeGreaterThan(0);
  });
});
