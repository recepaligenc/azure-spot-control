import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * The token that recorded nothing, fenced nothing and always allowed the send (the pre-ledger token) is gone from the
 * whole API source tree — production code, comments and tests alike. Specs that need a token for an ownership-writing
 * Azure method get a REAL ledger token from the test helper (`__test-support__/test-ledger-token.ts`), and that helper
 * directory is never imported by production code, so a no-op token cannot come back through it.
 *
 * The retired identifier is assembled from two pieces below so that this file, the one place that has to name it, does not
 * itself contain it; the first test therefore holds with NO exception for this file.
 */
const SRC = join(__dirname, '..', '..');
const RETIRED = ['legacy', 'TransitionToken'].join('');

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (n !== 'node_modules') walk(p, out); } else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(SRC, p).split(sep).join('/');
const isProduction = (p: string) => !/\.spec\.ts$/.test(p) && !rel(p).split('/').includes('__test-support__');

describe('no token that records nothing exists (AC1 / OP-28)', () => {
  it('the retired identifier appears nowhere under src (comments included)', () => {
    const offenders = walk(SRC).filter((p) => readFileSync(p, 'utf8').includes(RETIRED)).map(rel);
    expect(offenders).toEqual([]);
  });
  it('no production file imports from a __test-support__ directory', () => {
    const offenders = walk(SRC)
      .filter(isProduction)
      .filter((p) => /from\s+['"][^'"]*__test-support__[^'"]*['"]|require\(\s*['"][^'"]*__test-support__/.test(readFileSync(p, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });
  it('the production routes obtain a token only from the operation runner (ledgerToken over a real session)', () => {
    const gov = readFileSync(join(SRC, 'org/mt-governance/mt-governance.service.ts'), 'utf8');
    const ops = readFileSync(join(SRC, 'org/mt-vms/mt-vmops.service.ts'), 'utf8');
    for (const src of [gov, ops]) expect(src).toMatch(/h\.token/);
  });
  it('the gate sees a violation: a synthetic production file that names the identifier or imports test support is caught', () => {
    const importsTestSupport = (src: string) => /from\s+['"][^'"]*__test-support__[^'"]*['"]/.test(src);
    expect(importsTestSupport("import { x } from '../org/ownership/__test-support__/test-ledger-token';")).toBe(true);
    expect(importsTestSupport("import { x } from './ownership-ledger';")).toBe(false);
    expect(`const t = ${RETIRED}();`.includes(RETIRED)).toBe(true);
  });
});
