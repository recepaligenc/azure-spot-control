/**
 * A SHAPE PUBLISHED IN `@idlezero/contracts` IS NOT RE-DECLARED IN A PACKAGE.
 *
 * Ten names were declared in both places. Seven were the SAME shape twice, and two of those had already drifted
 * within a week — `storageIncomplete` added to one copy and not the other, so a marker saying "this number is
 * approximate" was computed, carried through the service, returned by the endpoint, and dropped at the boundary
 * before any user saw it. Those seven are now re-exported from the contract: one definition, nothing to keep in
 * sync, and no consumer had to move.
 *
 * The other three were WORSE than duplication — the same name meaning DIFFERENT things. The contract's
 * `IdleSignalSource` includes `'none'`; the policy's could not. The contract's `IdleSkipReason` reports states the
 * policy never decides. The contract's `ScheduleInput` is a request with optional fields; the internal one is what
 * a request becomes once validated. A reader who found the contract's definition and applied it internally would
 * conclude the code handles cases it deliberately does not. Those are RENAMED, not unified.
 *
 * So this gate does not say "never share a name" — it says a name published on the wire may not be re-declared,
 * because that is the case where the two silently disagree.
 *
 * BUILT ON THE TypeScript AST, not on a regex — and that is a correction. The first version matched
 * `^export (interface|type) X` textually, and a reviewer listed what walks past it: two spaces after `export`, a
 * newline between the keywords, `export declare`, `export default`, a name exported later by `export { X }`, and a
 * declaration that is not exported at all but appears in an exported signature. Its header claimed "anywhere in
 * the api" while its matcher claimed much less; parsing makes the claim and the check the same size.
 *
 * WHAT IT STILL CANNOT SEE (§1.3): a shape assembled by a mapped type or produced by a generic has no declared
 * name to collide. It reads `.ts` and `.tsx` only — `.d.ts` is excluded, and `.mts`/`.cts` would escape it, which
 * is worth saying rather than leaving "anywhere in the api" to imply otherwise (this file has already had a header
 * that claimed more than its check did). None of those is the case that happened — twice — which was two
 * plainly-declared copies of one interface.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';

const ROOT = join(__dirname, '..', '..', '..');
const CONTRACTS = join(ROOT, 'contracts', 'src');
const API = join(__dirname, '..');

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { if (e !== 'node_modules' && e !== 'dist') sources(p, out); }
    else if ((e.endsWith('.ts') || e.endsWith('.tsx')) && !e.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/**
 * Every TYPE NAME a file declares — exported or not, at any nesting, however the export is spelled.
 *
 * Not-exported counts deliberately: an internal `interface VmCostEstimate` that never leaves the file is still a
 * second definition a reader will find and believe, and it is one `export` keyword away from being the real thing.
 */
const declared = (files: string[]) => {
  const found = new Map<string, string>();
  for (const f of files) {
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    const walk = (n: ts.Node): void => {
      if ((ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)
           || ts.isClassDeclaration(n) || ts.isEnumDeclaration(n))
          && n.name && ts.isIdentifier(n.name) && !found.has(n.name.text)) {
        found.set(n.name.text, f);
      }
      n.forEachChild(walk);
    };
    walk(sf);
  }
  return found;
};

describe('a published contract shape is never re-declared in the api', () => {
  const contractNames = declared(sources(CONTRACTS));
  const apiNames = declared(sources(API));

  it('finds both trees (a scan over nothing would pass vacuously)', () => {
    expect(contractNames.size).toBeGreaterThan(50);
    expect(apiNames.size).toBeGreaterThan(50);
    expect(contractNames.has('VmCostEstimate')).toBe(true); // one of the two that actually drifted
  });

  it('no name is declared in both places', () => {
    const both = [...apiNames.keys()]
      .filter((n) => contractNames.has(n))
      .map((n) => `${n} — api: ${apiNames.get(n)!.replace(API, 'api')} · contract: ${contractNames.get(n)!.replace(CONTRACTS, 'contracts')}`);
    /**
     * A failure here has exactly two honest resolutions, and picking between them is the work:
     *  · the shapes are THE SAME — re-export the contract's, so there is one definition;
     *  · they are DIFFERENT — rename the internal one, because one name for two meanings is the worse bug.
     * Deleting this assertion is not a third option.
     */
    expect(both).toEqual([]);
  });
});
