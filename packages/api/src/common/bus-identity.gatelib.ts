/**
 * Shared machinery for the two U6 event-bus gates (retention + exposure).
 *
 * NOT PRODUCTION CODE — it is only imported by `*.gate.spec.ts`. It lives under `src/` because jest's `rootDir` is
 * `src`, and it is named `.gatelib.ts` so the gates' own file sweep can skip it by extension rather than by a
 * fragile path check.
 *
 * WHY IT IS SHARED. Both gates need the same two questions answered — "is this class a bus?" and "is this type an
 * unbounded collection?" — and codex broke BOTH gates through the same hole three rounds running: each had its own
 * private, slightly different, name-based answer. One answer, in one place, is the only version of this that stops
 * drifting apart.
 *
 * WHAT DEFEATED THE EARLIER VERSIONS, and what this therefore does:
 *   v1 (regex)  → renamed file / class / field, `= [] as T[]`
 *   v2 (syntax) → type alias, factory initializer, INHERITED sink, module-scope sink, non-bus-sounding name
 *   v3 (types)  → STATIC property, NESTED object (`{ sink: [] }`), CLOSURE captured in the constructor, and a DI
 *                 token that does not end in `_EVENTS`
 * The pattern across all three is the same: every version answered a question about SPELLING when the real question
 * was about STRUCTURE. So identity comes from DI registration + the presence of a publish method, and retention is
 * asked of the type checker, recursively, on the instance side AND the static side AND the closure.
 */
import { readFileSync } from 'node:fs';
import * as ts from 'typescript';

/** Reads that hand back the shared CROSS-ORG buffer (payloads, or the aggregate volume of other tenants' activity). */
export const CROSS_ORG_READS = new Set(['drain', 'peek', 'droppedCount']);

/** The one approved retention. Recursion stops here — its whole job is to hold a bounded array. */
const APPROVED_SINK = 'BoundedEventSink';

const UNBOUNDED_NAME = /^(Array|ReadonlyArray|Map|ReadonlyMap|Set|ReadonlySet|WeakMap|WeakSet)$/;

/**
 * Is this type an unbounded collection — asked STRUCTURALLY, and RECURSIVELY.
 *
 * Structurally, because `type Queue<T> = T[]` prints as `Queue<number>`: the name says nothing, `isArrayType` says
 * array. Recursively, because `private state = { sink: [] as number[] }` hides the array one level down and codex
 * proved the flat check misses it. The recursion descends into DATA SHAPES — anonymous type literals, inline object
 * literals, AND named interfaces / type aliases (r4: `interface State { messages: string[] }` defeated an
 * anonymous-only rule). It stops at anything with a construct signature: descending into named CLASSES would flag
 * every collaborator that happens to hold a list internally, including `BoundedEventSink`, turning the gate into
 * noise. An index signature (`Record<string, X>`) counts as a collection; fixed-length binary does not.
 */
export function isUnboundedType(checker: ts.TypeChecker, type: ts.Type, depth = 0): boolean {
  if (depth > 4) return false; // a cycle guard; nothing legitimate nests a sink deeper than this
  if (type.isUnionOrIntersection()) return type.types.some((t) => isUnboundedType(checker, t, depth + 1));
  if (checker.isArrayType(type) || checker.isTupleType(type)) return true;

  const ref = type as ts.TypeReference;
  const name = type.getSymbol()?.getName() ?? ref.target?.getSymbol()?.getName();
  if (name && UNBOUNDED_NAME.test(name)) return true;
  if (name === APPROVED_SINK) return false;

  if (!(type.flags & ts.TypeFlags.Object)) return false;

  // FIXED-LENGTH BINARY is not a growable collection. `Buffer`/`Uint8Array` carry a NUMERIC index signature, so the
  // rule below would otherwise flag every crypto key and wire buffer in the codebase — noise that would train a
  // reader to skim the inventory, which is worse than a shorter honest one. Their length is set at allocation.
  if (name && /^(Buffer|(Ui|I)nt(8|16|32)Array|Uint8ClampedArray|Float(32|64)Array|Big(Ui|I)nt64Array|ArrayBuffer|SharedArrayBuffer|DataView)$/.test(name)) return false;

  // An INDEX SIGNATURE is a growable collection wearing object syntax: `Record<string, X>` / `{ [k: string]: X }`
  // grows exactly like a Map (codex r4 — `(this.entries[k] ??= []).push(v)` was invisible to the earlier check).
  if (checker.getIndexInfoOfType(type, ts.IndexKind.String) || checker.getIndexInfoOfType(type, ts.IndexKind.Number)) return true;

  // Descend into DATA SHAPES — anonymous type literals AND named interfaces/type aliases (codex r4: hiding the array
  // behind `interface State { messages: string[] }` defeated the anonymous-only rule). Stop at anything with a
  // construct signature: a CLASS is a collaborator, and descending into classes would flag every service that holds
  // a list internally — including BoundedEventSink, whose whole job is to hold a bounded one.
  const decl = type.getSymbol()?.declarations?.[0];
  const isDataShape =
    type.getConstructSignatures().length === 0 &&
    type.getCallSignatures().length === 0 &&
    (!decl ||
      ts.isInterfaceDeclaration(decl) ||
      ts.isTypeLiteralNode(decl) ||
      ts.isTypeAliasDeclaration(decl) ||
      // An inline `{ sink: [] }` infers a type whose symbol declaration is the OBJECT LITERAL itself, not a type
      // literal — omitting it silently reopened the nested-object bypass, caught by the mutation table.
      ts.isObjectLiteralExpression(decl));
  if (!isDataShape) return false;

  return type.getProperties().some((p) => {
    const d = p.valueDeclaration ?? p.declarations?.[0];
    return !!d && isUnboundedType(checker, checker.getTypeOfSymbolAtLocation(p, d), depth + 1);
  });
}

/**
 * Every class bound to a DI token, with the token it is bound under.
 *
 * Codex r3: the previous version only accepted tokens ending `_EVENTS`, which silently excluded
 * `OBSERVABILITY_NOTIFICATIONS` — so the sixth bus was found by accident (its `emit` member) rather than by the
 * mechanism that was supposed to find it. Harvest every provider; decide bus-ness afterwards from what the class
 * actually does.
 */
export function registeredProviders(files: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (!/provide\s*:/.test(text)) continue;
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.ES2022, true);
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const provide = node.properties.find((p) => ts.isPropertyAssignment(p) && p.name?.getText(sf) === 'provide');
        if (provide && ts.isPropertyAssignment(provide)) {
          const token = provide.initializer.getText(sf);
          for (const p of node.properties) {
            if (!ts.isPropertyAssignment(p)) continue;
            const key = p.name?.getText(sf);
            if (key === 'useClass') out.set(p.initializer.getText(sf), token);
            else if (key === 'useFactory' || key === 'useValue') {
              for (const m of p.initializer.getText(sf).matchAll(/new\s+([A-Za-z_$][\w$]*)/g)) out.set(m[1], token);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

/** A class that PUBLISHES — the structural half of bus identity, independent of every name. */
export function hasPublishMember(node: ts.ClassDeclaration, sf: ts.SourceFile): boolean {
  return node.members.some(
    (m) =>
      (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) &&
      /^(emit|publish)$/.test(m.name?.getText(sf) ?? ''),
  );
}

export function isBusClass(node: ts.ClassDeclaration, sf: ts.SourceFile, registered: Map<string, string>): boolean {
  const name = node.name?.text;
  if (name && registered.has(name) && hasPublishMember(node, sf)) return true; // registered AND publishes
  if (name && /(Events|Notifications)$/.test(name)) return true;
  if ((node.heritageClauses ?? []).some((h) => h.types.some((t) => /(Events|Notifications)$/.test(t.expression.getText(sf))))) return true;
  return hasPublishMember(node, sf);
}

export interface Offence {
  file: string;
  cls: string;
  prop: string;
  why: string;
}

/** Class names known to be buses, for the exposure gate's receiver check. */
export function busClassNames(program: ts.Program, files: string[], registered: Map<string, string>): Set<string> {
  const out = new Set<string>();
  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const visit = (n: ts.Node): void => {
      if (ts.isClassDeclaration(n) && n.name && isBusClass(n, sf, registered)) out.add(n.name.text);
      if (ts.isInterfaceDeclaration(n) && /(Events|Notifications)$/.test(n.name.text)) out.add(n.name.text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

export function findUnboundedBusRetention(program: ts.Program, files: string[], registered: Map<string, string>, srcRoot = ''): Offence[] {
  const checker = program.getTypeChecker();
  const out: Offence[] = [];

  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const rel = srcRoot && file.startsWith(srcRoot) ? file.slice(srcRoot.length + 1) : file;

    // Module-scope variables a class here could retain into (v2 finding: retention outside the class).
    const moduleScopeSinks = new Map<string, string>();
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const t = checker.getTypeAtLocation(d);
        if (isCollectionType(checker, t)) moduleScopeSinks.set(d.name.text, checker.typeToString(t));
      }
    }

    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && isBusClass(node, sf, registered)) {
        const cls = node.name?.text ?? '(anonymous)';
        const symbol = node.name ? checker.getSymbolAtLocation(node.name) : undefined;
        const add = (prop: string, why: string) => out.push({ file: rel, cls, prop, why });

        const scan = (type: ts.Type, side: string) => {
          for (const prop of checker.getPropertiesOfType(type)) {
            const decl = prop.valueDeclaration ?? prop.declarations?.[0];
            if (!decl || ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl)) continue;
            const t = checker.getTypeOfSymbolAtLocation(prop, decl);
            if (!isUnboundedType(checker, t)) continue;
            const inherited = decl.parent !== node;
            add(prop.getName(), `${side}${checker.typeToString(t)}${inherited ? ' (inherited)' : ''}`);
          }
        };
        if (symbol) {
          scan(checker.getDeclaredTypeOfSymbol(symbol), ''); // instance side, INCLUDING inherited members
          scan(checker.getTypeOfSymbolAtLocation(symbol, node), 'static '); // codex r3: statics were unchecked
        }

        // Retention into a module-scope collection this class writes to.
        const body = node.getText(sf);
        for (const [name, text] of moduleScopeSinks) {
          if (new RegExp(`\\b${name}\\s*\\.\\s*(push|set|add|unshift|splice)\\s*\\(`).test(body)) {
            add(name, `module-scope ${text} written from the class`);
          }
        }

        // CLOSURE retention (codex r3): a local collection declared in a method/constructor and captured by a
        // nested function that outlives the call — `const sink: T[] = []; this.emit = e => sink.push(e)`.
        for (const member of node.members) {
          const fnBody = (member as ts.MethodDeclaration | ts.ConstructorDeclaration).body;
          if (!fnBody) continue;
          const locals = new Map<string, string>();
          for (const st of fnBody.statements) {
            if (!ts.isVariableStatement(st)) continue;
            for (const d of st.declarationList.declarations) {
              if (!ts.isIdentifier(d.name)) continue;
              const t = checker.getTypeAtLocation(d);
              // DIRECT test only — a local holding one document is not a sink (see `isCollectionType`).
              if (isCollectionType(checker, t)) locals.set(d.name.text, checker.typeToString(t));
            }
          }
          if (!locals.size) continue;
          const inNested = (n: ts.Node): void => {
            if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
              const text = n.getText(sf);
              for (const [name, type] of locals) {
                if (new RegExp(`\\b${name}\\b`).test(text)) add(name, `${type} captured by a closure that escapes the call`);
              }
            }
            ts.forEachChild(n, inNested);
          };
          inNested(fnBody);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

export interface Exposure {
  file: string;
  member: string;
  receiver: string;
}

/**
 * Reads of a bus's cross-org buffer, anywhere in the given files.
 *
 * NOT "every" read (codex U6-r6 corrected that word): this recognises a member access — dotted or via a string
 * literal element access — on an expression the checker types as a bus. A DESTRUCTURED read (`const { peek } = bus`)
 * or a computed key built at runtime evades it. Those are non-idiomatic and visible in review; they are not gated.
 *
 * Codex r3 broke the previous version two ways: `this.events['peek']()` is an ELEMENT access, not a property
 * access; and a controller that delegates to an injected service was never scanned because only files containing a
 * literal `@Controller(` were looked at. Both are answered by dropping the controller heuristic entirely — the
 * caller set is checked EVERYWHERE, so delegation has nowhere to hide, and both access forms are recognised.
 */
export function findBusBufferReads(program: ts.Program, files: string[], busTypes: Set<string>, srcRoot = ''): Exposure[] {
  const checker = program.getTypeChecker();
  const out: Exposure[] = [];
  const receiverName = (expr: ts.Expression): string | undefined => {
    const t = checker.getTypeAtLocation(expr);
    const direct = t.getSymbol()?.getName();
    if (direct && busTypes.has(direct)) return direct;
    for (const part of t.isUnionOrIntersection() ? t.types : [t]) {
      const n = part.getSymbol()?.getName();
      if (n && busTypes.has(n)) return n;
    }
    return undefined;
  };
  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const rel = srcRoot && file.startsWith(srcRoot) ? file.slice(srcRoot.length + 1) : file;
    const visit = (node: ts.Node): void => {
      let member: string | undefined;
      let receiver: ts.Expression | undefined;
      if (ts.isPropertyAccessExpression(node) && CROSS_ORG_READS.has(node.name.text)) {
        member = node.name.text;
        receiver = node.expression;
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && CROSS_ORG_READS.has(node.argumentExpression.text)) {
        member = node.argumentExpression.text; // `bus['peek']()` — the r3 bypass
        receiver = node.expression;
      }
      if (member && receiver) {
        const name = receiverName(receiver);
        if (name) out.push({ file: rel, member, receiver: name });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

// ── the accumulation inventory ───────────────────────────────────────────────────────────────────────────────────
/**
 * Every class member in the api whose type resolves to a growable in-memory collection — properties, getters and
 * constructor parameter properties alike. There is deliberately NO "is something written into it?" condition (see
 * below); that filter existed once and was the last evadable heuristic in the gate.
 *
 * WHY THIS EXISTS AND WHY IT HAS *NO* BUS FILTER. Four rounds of the bus-retention gate were an arms race: each
 * version answered "how might someone hide a sink INSIDE A BUS?", the reviewer found another spelling, and the
 * detector grew. The last bypass ended it — a class called `Relay` with a `dispatch()` method, matching no name, no
 * heritage, no DI token — because it showed the question was wrong. Bus-ness was never the risk; **unbounded
 * in-memory accumulation** is, and it is a risk in a rate limiter and a price cache exactly as much as in a bus.
 *
 * So this scans EVERY class and requires each accumulator to be declared with the reason it is bounded. A new one
 * fails the gate until someone writes down why it cannot grow forever. That turns an open-ended detection problem
 * (undecidable) into a closed bookkeeping one (a reviewed list), and it is the same shape as the §1.3 conformance
 * matrix: the failure becomes visible instead of silent.
 *
 * NO "IS IT WRITTEN TO?" FILTER — deliberately removed (codex r4). The first version only inventoried a collection
 * if a regex found `name.push(`/`.set(` in the class body, to skip constant lookup tables. That single heuristic was
 * the last piece of SPELLING-based reasoning left in the gate, and it re-opened five bypasses at once: a mutator on
 * the next line, `const q = this.messages; q.push(x)`, a subclass mutating a base's field, a helper doing the write,
 * and `(this.entries[k] ??= []).push(v)`. Every declared growable collection is now inventoried whether or not this
 * file can prove something writes into it — a constant table costs one line to justify, and that is a far better
 * trade than an evadable filter.
 *
 * HONEST LIMIT (§1.3 — stated rather than glossed). This sees DECLARED members (properties, getters, constructor
 * parameter properties) whose type resolves to a collection, an index signature, or a data shape containing one. It
 * does NOT see retention installed by `Object.assign(this, …)`, written onto a prototype, or hand-rolled as a linked
 * structure of named CLASSES (descending into classes would flag every collaborator holding a list). Those are
 * non-idiomatic here and visible in review, but they are NOT gated, and this gate must not be described as closing
 * them.
 */
/**
 * Is this type a collection ITSELF — not merely a data shape that happens to contain one?
 *
 * `indexSignatureCounts` is the second distinction, and it is NOT cosmetic. A declared FIELD typed
 * `Record<string, X>` IS a growable map (that was a real bypass). But this repo's document types extend the driver's
 * `Document`, i.e. `{ [key: string]: any }` — so treating an index signature as a collection flagged every local
 * holding ONE fetched document the moment a closure captured it (observed after `mapBox` gained a transaction
 * callback: `const box = await this.vms.getByAzureId(...)`, type `VmDoc | null`). Statically a map and a
 * permits-extra-keys document are indistinguishable, so the split is by POSITION: index signatures count for a
 * declared class member, not for a local or module-scope variable.
 *
 * The recursive `isUnboundedType` is right for a declared FIELD (`private state = { sink: [] }` hides the array one
 * level down). It is WRONG for an arbitrary local: `const box = await repo.getByAzureId(...)` holds ONE document, and
 * that document type contains arrays like any document does — so the recursive test flagged it the moment a closure
 * captured it (observed 2026-07-27 after `mapBox` gained a transaction callback). A local is a sink only if it IS a
 * collection.
 */
export function isCollectionType(checker: ts.TypeChecker, type: ts.Type, indexSignatureCounts = false): boolean {
  if (type.isUnionOrIntersection()) return type.types.some((t) => isCollectionType(checker, t, indexSignatureCounts));
  if (checker.isArrayType(type) || checker.isTupleType(type)) return true;
  const ref = type as ts.TypeReference;
  const name = type.getSymbol()?.getName() ?? ref.target?.getSymbol()?.getName();
  if (name && /^(Buffer|(Ui|I)nt(8|16|32)Array|Uint8ClampedArray|Float(32|64)Array|Big(Ui|I)nt64Array|ArrayBuffer|SharedArrayBuffer|DataView)$/.test(name)) return false;
  if (name && UNBOUNDED_NAME.test(name)) return true;
  if (!indexSignatureCounts) return false;
  return !!(type.flags & ts.TypeFlags.Object) &&
    (!!checker.getIndexInfoOfType(type, ts.IndexKind.String) || !!checker.getIndexInfoOfType(type, ts.IndexKind.Number));
}

export interface Accumulator {
  file: string;
  cls: string;
  prop: string;
  type: string;
}

export function findAccumulators(program: ts.Program, files: string[], srcRoot = ''): Accumulator[] {
  const checker = program.getTypeChecker();
  const out: Accumulator[] = [];
  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const rel = srcRoot && file.startsWith(srcRoot) ? file.slice(srcRoot.length + 1) : file;
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name) {
        const seen = new Set<string>();
        const add = (name: string, t: ts.Type) => {
          if (!name || seen.has(name) || !isUnboundedType(checker, t)) return;
          seen.add(name);
          out.push({ file: rel, cls: node.name!.text, prop: name, type: checker.typeToString(t) });
        };
        for (const m of node.members) {
          if (ts.isPropertyDeclaration(m)) add(m.name.getText(sf), checker.getTypeAtLocation(m));
          // A getter returning a collection is retention with different syntax.
          else if (ts.isGetAccessorDeclaration(m)) {
            const sig = checker.getSignatureFromDeclaration(m);
            if (sig) add(m.name.getText(sf), checker.getReturnTypeOfSignature(sig));
          }
          // A CONSTRUCTOR PARAMETER PROPERTY is a field (codex r4: `constructor(private entries = new Map())`).
          else if (ts.isConstructorDeclaration(m)) {
            for (const param of m.parameters) {
              if (!param.modifiers?.length || !ts.isIdentifier(param.name)) continue;
              add(param.name.text, checker.getTypeAtLocation(param));
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}
