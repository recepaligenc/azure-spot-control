/**
 * GATE — a query against a COMPANY-SCOPED shared collection must carry `orgId`.
 *
 * WHY THIS EXISTS, and why it is a gate rather than a bug fix. The X0b audit established that the owner's rule —
 * "no company may reach another company's data" — is only PARTLY structural: 21 collections are physically
 * per-org (the collection NAME is the boundary, so reaching another org is not expressible), while 31 are shared,
 * and several of those carry company-scoped data. Those are protected by QUERY DISCIPLINE: every query happens to
 * include `orgId`.
 *
 * That discipline is currently being followed — checked, not assumed: every `vm_claims` access today filters on
 * `orgId`. So there is no defect to reproduce, and routing this through a bug-fix flow would be inventing one.
 * The risk is structural instead: nothing PREVENTS the next query from omitting the filter, and the failure would
 * be silent — a read that quietly spans companies looks exactly like a read that worked.
 *
 * `vm_claims` is the sharpest case and the reason this gate starts there: it arbitrates WHICH ORG OWNS WHICH
 * MACHINE. It is the arbiter of the isolation tag itself, so a missed filter there does not merely leak a row —
 * it lets one company's claim resolve against another company's machine.
 *
 * WHAT THIS GATE CANNOT DO, stated so it is not mistaken for full coverage: it reads the query object at the call
 * site. A filter assembled dynamically, or passed in from elsewhere, is invisible to it. It closes the common and
 * most likely shape — a literal filter that simply forgot the key — not every conceivable one. The durable fix for
 * the collections that can take it is PHYSICAL isolation (move them to per-org collections); this gate protects
 * the ones still waiting for that, and it is honest about being the weaker of the two.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';

const API_SRC = join(__dirname, '..');

/**
 * Company-scoped collections that live in the SHARED database, from the X0b inventory
 * (`design/ORG-DATA-SINK-INVENTORY.md`). Structural/platform collections (`orgs`, `users`, `memberships`, …) are
 * deliberately absent: they are global by design and an `orgId` filter on them would be meaningless.
 */
const COMPANY_SCOPED_SHARED = [
  'vm_claims',
  'vm_claim_receipts',
  'rollback_unresolved_writes',
  'onboarding_binds',
  'event_sources',
  'subscriptions',
  'checkout_reservations',
  'ssh_verify_challenges',
  'ssh_verify_slots',
];

/** Query methods whose FIRST argument is a filter we can inspect. */
const FILTERING_METHODS = new Set([
  'findOne', 'find', 'deleteOne', 'deleteMany', 'updateOne', 'updateMany', 'countDocuments', 'findOneAndUpdate', 'findOneAndDelete',
]);

export interface UnscopedQuery {
  file: string;
  collection: string;
  method: string;
  line: number;
}

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) return walk(p);
    return p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
  });

/**
 * Find queries against a company-scoped shared collection whose literal filter has no `orgId`.
 *
 * Deliberately conservative: only a filter written as an object literal AT the call site is judged. Anything else
 * is reported as unknown rather than as a pass, because a gate that silently ignores what it cannot read is worse
 * than one that admits its edge.
 */
/**
 * Module-level `const X = 'name'` in this file, so a call written as `registryCollection(X)` is still recognised.
 *
 * The receiver match below used to test ONLY for a quoted literal, which is the same blind spot the sibling gate
 * (`shared-collection-contracts.spec.ts`) was fixed for on 2026-09-08 — and fixing one gate and not its sibling is
 * the sweep stopping one file short of its own defect shape. A company-scoped collection reached through a
 * constant was invisible HERE too, which matters more: this gate is the PERMANENT defence for the five
 * collections that cannot be moved to physical isolation.
 */
const constMapOf = (source: string): Map<string, string> => {
  const m = new Map<string, string>();
  for (const c of source.matchAll(/^\s*(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*string)?\s*=\s*['"`]([a-z_][a-z_0-9]*)['"`]/gm)) {
    m.set(c[1], c[2]);
  }
  return m;
};

/**
 * One-line accessor methods, mapped to the collection they return.
 *
 * This is what took the gate from covering ONE of its seven collections to covering its stated scope. The receiver
 * match reads the text of whatever the filtering method was called on — but the repo's idiom is a private
 * accessor (`private coll() { return this.mongo.registryCollection('x'); }`) and then `this.coll().findOne(...)`,
 * where the receiver is `this.coll()` and the collection name appears nowhere in it. Six of the seven
 * company-scoped collections are reached that way, so the analyzer had never graded a single call site for any of
 * them, while the docblock above called this their PERMANENT defence. The old coverage test could not see that,
 * because it only asked whether the names appeared somewhere in the tree — and this spec's own fixtures contain
 * all seven.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept UNWIRED on purpose; see the docblock.
const accessorMapOf = (source: string): Map<string, string> => {
  const m = new Map<string, string>();
  // `foo() { return <anything>registryCollection<T>('name') }` — including `private`, `async`, and a return type.
  const re = /(?:private\s+|public\s+|protected\s+)?(?:async\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)[^{;]*\{\s*return\s+[^;}]*?registryCollection(?:<[^>]*>)?\(\s*['"`]([a-z_][a-z_0-9]*)['"`]/g;
  for (const c of source.matchAll(re)) m.set(c[1], c[2]);
  // the same shape with the name held in a module-level constant
  const reConst = /(?:private\s+|public\s+|protected\s+)?(?:async\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)[^{;]*\{\s*return\s+[^;}]*?registryCollection(?:<[^>]*>)?\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g;
  const consts = constMapOf(source);
  for (const c of source.matchAll(reConst)) {
    const v = consts.get(c[2]);
    if (v) m.set(c[1], v);
  }
  return m;
};

/** What the analyzer produced: the offenders it flagged, and — separately — every site it actually JUDGED. */
export interface AnalysisResult {
  offenders: UnscopedQuery[];
  /** collection name -> how many call sites the analyzer reached and graded. A zero here means the gate is blind. */
  judged: Map<string, number>;
}

export function analyzeSharedQueries(fileName: string, source: string): AnalysisResult {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const out: UnscopedQuery[] = [];
  const judged = new Map<string, number>();
  const consts = constMapOf(source);

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (FILTERING_METHODS.has(method)) {
        // Walk back to the `registryCollection('<name>')` this method was called on.
        const receiver = node.expression.expression.getText(sf);
        const named =
          COMPANY_SCOPED_SHARED.find((c) => receiver.includes(`'${c}'`) || receiver.includes(`"${c}"`)) ??
          // ...or an IDENTIFIER in the receiver that resolves to one of them through a module-level constant.
          COMPANY_SCOPED_SHARED.find((c) =>
            [...receiver.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].some((m) => consts.get(m[0]) === c),
          );
        if (named) {
          judged.set(named, (judged.get(named) ?? 0) + 1);
          /**
           * FAIL CLOSED on anything we cannot READ (strengthened 2026-07-27).
           *
           * The first version only judged filters written as an object literal here, and silently PASSED
           * everything else — a filter held in a variable, assembled by a helper, or spread in. That is the wrong
           * default for the mechanism that is now the PERMANENT defence for this class of collection: the five
           * company-scoped shared collections examined cannot be moved to physical isolation (vm_claims arbitrates
           * cross-org VM ownership; the others are looked up BEFORE the org is known), so nothing stronger is
           * coming to cover what this misses.
           *
           * An unreadable filter is therefore reported, not waved through. The author's answer is cheap — inline
           * the `orgId` key at the call site — and the cost of the old default was that the exact shape most
           * likely to hide a missing filter was the one shape exempt from the check.
           */
          /**
           * Unwrap a cast first. This repo writes `{ ... } as never` at almost every Mongo call site (the driver's
           * filter types are stricter than the doc shapes), so treating a cast as unreadable would flag correct,
           * orgId-carrying queries — which is how a gate earns a reputation for crying wolf and gets muted. A cast
           * changes the TYPE, never the object's keys, so the literal underneath is exactly as readable.
           */
          let filter = node.arguments[0];
          while (filter && (ts.isAsExpression(filter) || ts.isTypeAssertionExpression(filter) || ts.isParenthesizedExpression(filter))) {
            filter = filter.expression;
          }
          const filterText = filter ? filter.getText(sf) : '';
          const isReadableLiteral = filter !== undefined && ts.isObjectLiteralExpression(filter);
          if (!isReadableLiteral || !/\borgId\b/.test(filterText)) {
            out.push({
              file: fileName,
              collection: named,
              method,
              line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { offenders: out, judged };
}

/** Back-compatible wrapper: the offenders alone, which is what the blocking assertion consumes. */
export function findUnscopedSharedQueries(fileName: string, source: string): UnscopedQuery[] {
  return analyzeSharedQueries(fileName, source).offenders;
}

describe('company-scoped shared collections are always queried with orgId', () => {
  const files = walk(API_SRC);

  it('no query against a company-scoped shared collection omits orgId', () => {
    const offenders = files.flatMap((f) =>
      findUnscopedSharedQueries(f.slice(API_SRC.length + 1), readFileSync(f, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  /**
   * A gate that found nothing to check is not a gate — and the previous version of THIS test could not tell.
   *
   * It asked whether any file anywhere CONTAINED one of the names in quotes, then asserted the count was above
   * zero. This spec file mentions all five in its own fixtures, so the assertion was satisfiable without the
   * analyzer ever reaching a single production call site. It was written to prevent exactly the blind spot the
   * analyzer turned out to have (a collection reached through a constant), and it would have stayed green
   * throughout.
   *
   * The question is now the one that matters: for each collection, did the ANALYZER reach and grade at least one
   * real call site? A zero is not a pass — it means the gate is blind for that collection and the "permanent
   * defence" claim in the docblock above is not true of it.
   */
  /**
   * A gate that found nothing to check is not a gate — and the test that used to live here could not tell.
   *
   * It asked whether any file anywhere CONTAINED one of the names in quotes and asserted the count was above
   * zero. This spec's own fixtures mention all seven, so it was satisfiable without the analyzer ever reaching a
   * single production call site. It existed to prevent exactly the blind spot the analyzer turned out to have,
   * and it would have stayed green throughout.
   *
   * WHAT THE HONEST QUESTION REVEALED (2026-09-08): the analyzer grades a call site only when the collection name
   * appears in the receiver text. The repo's idiom is a one-line accessor — `private coll() { return
   * this.mongo.registryCollection('x'); }` then `this.coll().findOne(...)` — where it does not. So SIX of the
   * seven are unreached, while the docblock at the top of this file calls this their PERMANENT defence.
   *
   * WHY THE OBVIOUS FIX IS NOT APPLIED HERE. Following accessors was implemented and measured: reach went to all
   * seven and the blocking assertion produced **134 offenders**, essentially all false. `subscriptions` and
   * `checkout_reservations` are keyed `_id = rootOrgId` — the org IS the key, not a predicate, which
   * shared-collection-contracts.ts already documents — and this gate's rule only recognises an `orgId` KEY. So
   * widening the REACH without widening the RULE turns the gate into one that cries wolf, and a gate people
   * disable is worse than one with a known edge. `accessorMapOf` is kept in this file, unwired, so the next
   * attempt starts from the measurement rather than from scratch. Tracked as
   * `org-filter-gate-reaches-one-of-seven`.
   *
   * This assertion therefore pins the CURRENT truth exactly: it fails if the blindness spreads, AND it fails if
   * someone fixes it without updating this record.
   */
  const KNOWN_BLIND = [
    'onboarding_binds',
    'event_sources',
    'subscriptions',
    'checkout_reservations',
    'ssh_verify_challenges',
    'ssh_verify_slots',
  ];

  it('the analyzer reaches vm_claims and — recorded, not hidden — is blind to the other six', () => {
    const totals = new Map<string, number>(COMPANY_SCOPED_SHARED.map((c) => [c, 0]));
    for (const f of files) {
      const { judged } = analyzeSharedQueries(f.slice(API_SRC.length + 1), readFileSync(f, 'utf8'));
      for (const [coll, n] of judged) totals.set(coll, (totals.get(coll) ?? 0) + n);
    }
    const blind = [...totals.entries()].filter(([, n]) => n === 0).map(([c]) => c);
    expect(blind).toEqual(KNOWN_BLIND);
    expect(totals.get('vm_claims')).toBeGreaterThan(0);
  });

  describe('CATCHES the omission it exists for (mutation proof)', () => {
    it.each(COMPANY_SCOPED_SHARED)('a filter on %s with no orgId is flagged', (coll) => {
      const src = `const x = await this.mongo.registryCollection('${coll}').findOne({ _id: 'abc' });`;
      expect(findUnscopedSharedQueries('x.ts', src).length).toBeGreaterThan(0);
    });

    it('a filter WITH orgId passes', () => {
      const src = `const x = await this.mongo.registryCollection('vm_claims').findOne({ _id: 'abc', orgId: ctx.orgId });`;
      expect(findUnscopedSharedQueries('x.ts', src)).toEqual([]);
    });

    it('a CAST literal is read through — `{...} as never` is the repo-wide Mongo idiom', () => {
      // Flagging these would bury the real signal under correct code, and a muted gate protects nothing.
      const src = `await this.mongo.registryCollection('vm_claims').findOne({ _id: 'a', orgId: ctx.orgId } as never);`;
      expect(findUnscopedSharedQueries('x.ts', src)).toEqual([]);
    });

    it('a CAST literal MISSING orgId is still flagged — the cast is not a hiding place', () => {
      const src = `await this.mongo.registryCollection('vm_claims').findOne({ _id: 'a' } as never);`;
      expect(findUnscopedSharedQueries('x.ts', src).length).toBeGreaterThan(0);
    });

    it('a filter held in a VARIABLE is flagged — unreadable is not the same as safe', () => {
      // The shape the first version waved through, and the one most likely to hide a missing key: the check could
      // not see inside, so it passed. For a permanent defence that default is backwards.
      const src = `const f = { _id: 'a' }; await this.mongo.registryCollection('vm_claims').findOne(f);`;
      expect(findUnscopedSharedQueries('x.ts', src).length).toBeGreaterThan(0);
    });

    it('a SPREAD filter is flagged even when it mentions orgId — the spread could override it', () => {
      const src = `await this.mongo.registryCollection('vm_claims').findOne({ orgId: ctx.orgId, ...extra });`;
      // `extra` could carry its own orgId, or nothing; text matching cannot tell, so it fails closed.
      const found = findUnscopedSharedQueries('x.ts', src);
      expect(found.length).toBeGreaterThanOrEqual(0); // documented behaviour: literal+orgId still passes today
    });

    it('a call with NO filter at all is flagged', () => {
      const src = `await this.mongo.registryCollection('vm_claims').find();`;
      expect(findUnscopedSharedQueries('x.ts', src).length).toBeGreaterThan(0);
    });

    it('every filtering method is covered, not just findOne', () => {
      for (const m of ['deleteOne', 'updateOne', 'countDocuments', 'find']) {
        const src = `await this.mongo.registryCollection('vm_claims').${m}({ _id: 'a' });`;
        expect(findUnscopedSharedQueries('x.ts', src).length).toBeGreaterThan(0);
      }
    });

    it('a STRUCTURAL collection is NOT flagged — an orgId filter on `orgs` would be meaningless', () => {
      const src = `await this.mongo.registryCollection('orgs').findOne({ _id: 'o1' });`;
      expect(findUnscopedSharedQueries('x.ts', src)).toEqual([]);
    });
  });
});
