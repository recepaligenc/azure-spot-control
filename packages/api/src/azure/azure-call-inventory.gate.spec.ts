import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { AZURE_CALL_INVENTORY, AZURE_REVIEWED_HANDOFFS, EXPRESS_BUNDLES_WITHOUT_A_CALL, type AzureCallInventoryEntry, type AzureCallWrapper, type AzureReviewedHandoff } from './azure-call-inventory';
import { AZURE_REQUIRED_CAPABILITIES, type AzureCapabilityBundleKey } from '../../../contracts/src/azure-permission-model';
import { EXPRESS_MACHINE_BUNDLES, EXPRESS_SUBSCRIPTION_BUNDLES } from '../../../contracts/src/express-manifest';

/**
 * GATE: THE AZURE CALL INVENTORY IS THE CODE'S AZURE CALLS — no more, no fewer (GRANT-1 W1 / AC1, approved 2026-10-08).
 *
 * The whole API source is loaded into ONE TypeScript program with the real `tsconfig.json`, so calls are resolved by the
 * type checker, not matched as text. That is what makes the check hold against the shapes a text match misses: a
 * client held in another variable, an operation group pulled into an alias, an import renamed, a call reached through
 * a helper.
 *
 *  (a) IMPORTERS — only modules the inventory lists may import an `@azure/arm-*` package (value import, `require`,
 *      dynamic `import()`, re-export) or bind `armFetch`. Type-only imports are allowed anywhere: they cannot call, and
 *      (b) still catches any call made with a value typed by them.
 *  (b) OPERATIONS — in EVERY source file, every call expression whose resolved signature is declared in an
 *      `@azure/arm-*` package is an SDK operation `collection.operation` (the collection is the client property whose
 *      type declares it); every call that resolves to `armFetch`, or to a reviewed wrapper, is a raw operation
 *      `VERB route` — the URL expression evaluated through literals, templates, `+`, conditionals (one branch per
 *      condition, consistently across URL and verb) and local constants, with variable parts written `{name}`. Each
 *      operation must be listed on the inventory entry of the ENCLOSING method; an unlisted operation inside a listed
 *      method fails exactly like an unlisted method. A route the evaluation cannot resolve fails unless it is a reviewed
 *      wrapper forwarding its own URL parameter — and then that call's HTTP verb must still be the declared one
 *      (`wrapper-mismatch`), since every caller is resolved with it. Escapes fail too: an SDK operation or `armFetch` referenced without being called
 *      (passed as a callback, `.bind`, `.call`), an SDK value cast to `any`/`unknown`, a call on an SDK value that does
 *      not resolve to an operation.
 *  (c) BUNDLES — every app-identity need names a real bundle and an action that bundle declares; an entry with no
 *      production caller names none (nothing is granted to make this pass).
 *  (d) MANIFEST — every bundle the express manifest grants is used by at least one app-identity call that has a
 *      production caller, or carries a stated reason in `EXPRESS_BUNDLES_WITHOUT_A_CALL`.
 *  And the inventory cannot go stale: a listed operation, method or wrapper the code no longer has fails.
 *
 * WHAT THIS DOES NOT PROVE, said plainly (§1.3):
 *  - That an action string is the one Azure actually checks for the call. Only a first successful real call shows that;
 *    `unsure` marks the strings the plan lists as unconfirmed, and the inventory's mapping is our reading, not Azure's.
 *  - That a feature the manifest excludes is actually disabled for express accounts. Feature tests prove that (e.g. the
 *    quota-increase and run-command refusals in `mt-vmops.service.spec.ts`), not this file.
 *  - `usedBy` (features and routes) is written by hand and not checked.
 *  - A client laundered through a plain `any`-typed variable or parameter, or a URL sent by code that bypasses
 *    `armFetch` entirely, is out of reach of this check; `arm-token-sink.gate.spec.ts` is the gate for bearer tokens
 *    leaving through anything other than `armFetch`.
 *  - Inside a reviewed wrapper, the call that forwards the wrapper's own URL parameter (the parameter itself, a local
 *    const holding it, or `new URL(param, base).href`) is not resolved — its callers are. Its VERB is checked against
 *    the declared one, and a wrapper that forwards nothing fails; any other URL in a wrapper is judged like any other.
 *    What the URL kind (`absolute`/`arm-path`) claims is checked only through the callers: a wrong kind makes their
 *    routes unresolvable.
 *
 * THE WRITE MODEL (review finding, 2026-10-08) — every value the evaluator follows into a URL or a verb is checked for
 * writes, anywhere in its scope (flow-insensitive: before or after the call, reachable or not):
 *  - MODELLED: a value replacement of the variable itself (`=`, `??=`, `||=`, `&&=`). Its right-hand side joins the
 *    variable's possible values, so the change is VISIBLE in the resolved routes (a placeholder cannot hide it).
 *  - UNMODELLED, so `unmodeled-write` (fail closed): a compound assignment, `++`/`--`, destructuring, a for-of/for-in
 *    target, a write to a property or element reached through the value, `delete`.
 * THE ALIAS AND SOURCE INVARIANTS (build review round 4B, R4-B1/R4-B2; `nameIssues`) extend it from the NAME to the
 * OBJECT: a value read from an object (`account.subscriptionId`, `parts[0]`, the options object, a URL object) is
 * trusted only if nothing the gate can see changes that object — through the name, or through ANY OTHER name for it.
 * Every use of the object is judged: another name it is given (a variable, an assignment, a destructuring, a for-of
 * variable, a literal or collection that now holds it, the parameter or `this` of the ONE body a callee's value can be,
 * an inline array callback) is FOLLOWED, and a write through it fails; a library call is judged from a reviewed list; anything the gate
 * cannot follow (a library call not on the list, a return into this module, a deep spread copy) fails closed. Where a
 * value comes FROM is judged the same way: `const { p } = x` is a read of `x.p`, `const [p] = a` of `a[0]`, a for-of
 * variable of an element of what it iterates, a variable initialised from `x.p` of `x.p`.
 * THE CALL INVARIANT (round 8G1, fix class 1; `callProvenance`) — a value that comes out of a CALL is never trusted by
 * itself: a function the program holds one body for is followed into what it returns (its parameters bound to the
 * call's arguments and their defaults, `this` to its receiver); a modelled library call passes on the part of each
 * input the result is made from (`Object.values`, `Object.entries`, `Array.from`, `new Set`, `JSON.parse(JSON.stringify)`,
 * `Promise.resolve`, `Reflect.get`, `find`/`map`/`slice`…); anything else is a placeholder ONLY if no input carries a
 * WRITE the gate can see. A literal a followed call returns is shown in the route, not hidden behind a placeholder.
 * DEFAULT-DENY (round 8G1 re-check; `PROVENANCE_FOLLOWS`/`PROVENANCE_REFUSES`) — every expression kind provenance and
 * value resolution can meet has an explicit case; a kind with none fails closed, never an empty or placeholder answer
 * (a kept test enumerates TypeScript's own expression kinds). A TAGGED TEMPLATE is a call to its tag; reading or
 * writing an ACCESSOR runs its getter or setter, followed into its one body with `this` the receiver (no single body:
 * an opaque hand-off); `new` of a class the program declares once is modelled member by member (a getter, a field's
 * initialiser and constructor writes; written anywhere else — fails closed). A body's CAPTURED variables are followed
 * where it reads them. A direct `eval` is a write to everything in scope; a call the gate cannot see into, handed a
 * local object or function it could return, fails closed.
 * Writes (fix class 2): a write whose target is reached through `?:`, `&&`/`||`/`??`, a comma or `await`
 * (`(a ?? b).p = …`) is a write through every name it may reach, and the use walk waives a write only where the write
 * model resolved that exact target's root.
 * THE PAGING INVARIANT (R4-B3; `isPaginationStep`) — a reviewed wrapper's URL parameter and verb parameter may not be
 * written at all, with ONE named exception, for a wrapper whose entry DECLARES `pages` only: the URL parameter replaced
 * by the link ITS OWN previous request returned (`R.<declared path>`, `R` an unchanged local `const R = await <request
 * sent with that parameter>`), as is (optionally `|| ''`/`?? ''`), through `continuationLink(…)`, or as
 * `N.pathname + N.search` of an unmodified `const N = new URL(<that link>, …)`. A declared pager that never pages is stale.
 * Its remaining blind spots, said plainly:
 *  - THE REVIEWED HAND-OFFS (round 8G2): handing a route-feeding object to code the gate cannot resolve to ONE body — a
 *    callee known only by its type (an interface member, a callback parameter, a mutable field), a library call not on
 *    the reviewed list, a field or collection other code reads — fails closed unless that exact place is listed in
 *    `AZURE_REVIEWED_HANDOFFS`, whose reason says what the gate does not prove past it. Each entry binds to EXACTLY ONE
 *    place (round 8G3): that text, in that function, handing names that resolve to the declaration it names
 *    (`handedIs`) — none is `stale-handoff`, two or more `ambiguous-handoff`, a same-spelled shadow is not it. A RETURN
 *    from the function that makes the request is allowed by rule: that invocation has ended.
 *  - A method is resolved on the declared type of its receiver; a subclass overriding it is not seen.
 *  - A part of an object NOT on the fed path is assumed not to point back at its parent (data records, parsed JSON).
 *  - `this.<field>` feeding a URL is searched for writes in the function that makes the call and in the methods it calls
 *    on `this` (followed); another method writing the field, not called from there, is not seen.
 *  - A call the gate cannot see into (no single body, a library call not modelled): its inputs are judged for WRITES only
 *    (its result is a placeholder whatever it does). A RESPONSE (`armFetch`, a reviewed wrapper) is the remote side's
 *    value, its request judged at its own call. A generator, or a function with a rest parameter, counts as unseen.
 *  - A Proxy whose handler is not a local value (one that is fails closed); `with` (a syntax error in the strict-mode
 *    modules this gate reads); an import changed by another module that imports it too.
 *  - The union is flow-insensitive, so it can only over-report (a red that needs a look), never hide a write.
 */
const API_SRC = join(__dirname, '..');
const TSCONFIG = join(API_SRC, '..', 'tsconfig.json');
const ARM_FETCH_FILE = join(__dirname, 'arm-fetch.ts');
const CONTINUATION_FILE = join(API_SRC, 'providers', 'azure', 'azure-inventory.ts');
const ARM_ORIGIN = 'https://management.azure.com';
const ARM_PACKAGE_FILE = /[\\/]node_modules[\\/]@azure[\\/]arm-[^\\/]+[\\/]/;
const ARM_PACKAGE_NAME = /^@azure\/arm-/;
const NEXT_LINK = '\u0000nextLink';

export interface Site { file: string; module: string; method: string; line: number }
export interface FoundOperation extends Site { call: string; apiVersion: string | null }
export interface Problem extends Site {
  kind: 'importer' | 'unmapped-method' | 'unmapped-operation' | 'unresolvable' | 'escape' | 'wrapper-mismatch' | 'unmodeled-write' | 'stale-handoff' | 'ambiguous-handoff';
  detail: string;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' || name === '__fixtures__' ? [] : sourceFiles(full);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts') ? [full] : [];
  });
}

/** A source file the program loads from memory instead of disk — the mutation proofs below. */
export interface VirtualModule { path: string; module: string; text: string }

/** ONE program over the whole API source (+ any virtual files), with the project's own compiler options. */
export function buildProgram(virtual: readonly VirtualModule[] = []): ts.Program {
  const parsed = ts.getParsedCommandLineOfConfigFile(TSCONFIG, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  });
  if (!parsed) throw new Error(`could not read ${TSCONFIG}`);
  const options: ts.CompilerOptions = { ...parsed.options, noEmit: true, incremental: false, tsBuildInfoFile: undefined };
  const host = ts.createCompilerHost(options, true);
  const memory = new Map(virtual.map((v) => [resolve(v.path), v.text]));
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (f) => memory.has(resolve(f)) || fileExists.call(host, f);
  host.readFile = (f) => memory.get(resolve(f)) ?? readFile.call(host, f);
  host.getSourceFile = (f, lang, onError, fresh) => {
    const text = memory.get(resolve(f));
    return text !== undefined ? ts.createSourceFile(f, text, lang, true) : getSourceFile.call(host, f, lang, onError, fresh);
  };
  return ts.createProgram([...sourceFiles(API_SRC), ...virtual.map((v) => v.path)], options, host);
}

class Unresolvable extends Error {}
/** A value feeding a URL or verb is written in a way the evaluator does not model — always a failure (fail closed). */
class UnmodeledWrite extends Unresolvable {}
/** A place that writes a tracked value. `value` is set only for a MODELLED write: a value replacement of the variable itself. */
interface Write { node: ts.Node; what: string; value?: ts.Expression }
type Env = ReadonlyMap<string, boolean>;
interface Alt { text: string; env: Env }
/** Where a request's HTTP verb comes from: a fixed verb, or an expression still to be evaluated. */
type VerbSource = { fixed: string } | { expr: ts.Expression };

const unwrap = (e: ts.Expression): ts.Expression => {
  let x = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isTypeAssertionExpression(x) || ts.isSatisfiesExpression(x)
    || ts.isExpressionWithTypeArguments(x)) x = x.expression;
  return x;
};
const textOf = (n: ts.Node): string => n.getText().replace(/\s+/g, ' ').trim();
const lineOf = (n: ts.Node): number => n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
/** Every assignment target inside a destructuring pattern (array/object literal on the left of `=`, or a for-of/in head). */
function targetsOf(e: ts.Expression): ts.Expression[] {
  const x = unwrap(e);
  if (ts.isArrayLiteralExpression(x)) return x.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : targetsOf(ts.isSpreadElement(el) ? el.expression : el)));
  if (ts.isObjectLiteralExpression(x)) {
    return x.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? targetsOf(p.initializer)
      : ts.isShorthandPropertyAssignment(p) ? [p.name] : ts.isSpreadAssignment(p) ? targetsOf(p.expression) : []));
  }
  if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken) return targetsOf(x.left); // a default value
  return [x];
}
/** Assignments that REPLACE the variable's value with the right-hand side — the only writes the evaluator models. */
const VALUE_REPLACING = new Set<ts.SyntaxKind>([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
/** Where a declaration's writes can be: its function (a parameter's, or the nearest one around a variable) or its file. */
const scopeOf = (decl: ts.Node): ts.Node => {
  if (ts.isParameter(decl)) return decl.parent;
  let x: ts.Node | undefined = decl.parent;
  while (x && !ts.isFunctionLike(x) && !ts.isSourceFile(x)) x = x.parent;
  return x ?? decl.getSourceFile();
};
const isTracked = (d: ts.Declaration | undefined): d is ts.ParameterDeclaration | ts.VariableDeclaration | ts.BindingElement =>
  !!d && (ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isBindingElement(d));
const isConstVar = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && !!(ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const);
const within = (n: ts.Node, ancestor: ts.Node): boolean => {
  for (let p: ts.Node | undefined = n; p; p = p.parent) if (p === ancestor) return true;
  return false;
};

// ── the alias and source walks (build review round 4B: R4-B1, R4-B2) ──────────────────────────────────────────────
/** A key the gate cannot name: a computed index or property, or any element of something iterated. */
const ANY = '\u0000any';
/** Where a Map keeps a key and a value (a Set's or an array's members are ANY). */
const MAP_KEY = '\u0000key';
const MAP_VALUE = '\u0000value';
/**
 * The part of a value that feeds a request, below some name: the value at `keys` — that primitive LEAF alone
 * (`whole: false`: `account.subscriptionId`), or everything at and below it (`whole: true`: the options object or a URL
 * object, every part of which is sent). `slots` counts the leading keys that are only CONTAINER SLOTS on the way to an
 * object shared with the request's own name (a literal or collection that now holds it): re-pointing a slot changes
 * what the container holds, never the shared object, so only a write below the slots counts.
 */
interface Fed { keys: readonly string[]; whole: boolean; slots: number }
const LEAF: Fed = { keys: [], whole: false, slots: 0 };
const WHOLE: Fed = { keys: [], whole: true, slots: 0 };
/** What feeds, seen from a name that READS `keys` down to it (an origin): every key counts. */
const above = (keys: readonly string[], f: Fed): Fed => ({ keys: [...keys, ...f.keys], whole: f.whole, slots: 0 });
/** What feeds, seen from a container that HOLDS it at `keys`: those keys are slots. */
const holding = (keys: readonly string[], f: Fed): Fed => ({ keys: [...keys, ...f.keys], whole: f.whole, slots: f.slots + keys.length });
const fedText = (f: Fed): string => `${f.keys.map((k) => (k === ANY ? '*' : k)).join('.')}${f.whole ? '/**' : ''}|${f.slots}`;
/** How many names deep (aliases, callees' parameters, origins) one walk follows a value before it fails closed. */
const MAX_FOLLOW = 32;
/**
 * One walk's visited set and depth, and its HOME: the function the request is made in, from which a `return` hands a
 * value to the caller (outside the gate's view) rather than to code in this module.
 */
/** A call whose result is followed into its body: the function's parameters bound to this call's arguments, `this` to its receiver. */
interface Binding { fn: ts.Node; args: ReadonlyMap<ts.Node, { expr: ts.Expression; keys: readonly string[] } | null>; self?: ts.Expression; id: number }
interface Trace {
  seen: Set<string>; depth: number; home: ts.Node | undefined;
  /** The calls followed on the way here (THE CALL INVARIANT): a bound parameter's origin is its argument. */
  binds?: readonly Binding[];
  /** Inside a followed callee `fn`: its `return` value IS the value of `call`, back in the caller (judged with `trace`). */
  back?: { fn: ts.Node; call: ts.Expression; trace: Trace };
  /**
   * WRITES ONLY: judging an input of a call the gate cannot see into (THE CALL INVARIANT). Its result is a placeholder
   * either way, so a hand-off to unseen code is not a failure here — but any WRITE the gate can see still is.
   */
  writesOnly?: boolean;
}
const deeper = (t: Trace): Trace => ({ ...t, depth: t.depth + 1 });
/** Into a callee: its `return` goes back to the call it was followed from (`back`); into a callback: to no one known. */
const intoCallee = (t: Trace, fn?: ts.Node, call?: ts.Expression): Trace =>
  ({ seen: t.seen, depth: t.depth + 1, home: undefined, back: fn && call ? { fn, call, trace: t } : undefined, writesOnly: t.writesOnly });
/** An escape (a hand-off, not a write): a failure, except in a writes-only walk. */
const escapes = (t: Trace, issues: string[]): string[] => (t.writesOnly ? [] : issues);
const nearestFunction = (n: ts.Node): ts.Node | undefined => {
  let p: ts.Node | undefined = n.parent;
  while (p && !ts.isFunctionLike(p)) p = p.parent;
  return p;
};
const LOGICAL = new Set<ts.SyntaxKind>([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
const isAssignmentOp = (k: ts.SyntaxKind): boolean => k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
const isMember = (e: ts.Node): e is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e);
/** `x.a` / `x['a']` → `a`; any other index → ANY. */
const keyOf = (m: ts.PropertyAccessExpression | ts.ElementAccessExpression): string => {
  if (ts.isPropertyAccessExpression(m)) return m.name.text;
  const k = unwrap(m.argumentExpression);
  return ts.isStringLiteralLike(k) || ts.isNumericLiteral(k) ? k.text : ANY;
};
/** A property or binding name as a key: its text, or ANY when computed. */
const keyOfName = (n: ts.PropertyName | ts.BindingName): string => {
  if (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || ts.isPrivateIdentifier(n)) return n.text;
  if (ts.isComputedPropertyName(n)) {
    const x = unwrap(n.expression);
    return ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) ? x.text : ANY;
  }
  return ANY;
};
/** Unwrap, and `await` too: an awaited object is that object (an awaited promise's value is nothing a name here holds). */
const unwrapValue = (e: ts.Expression): ts.Expression => {
  let x = unwrap(e);
  while (ts.isAwaitExpression(x)) x = unwrap(x.expression);
  return x;
};
const sameKey = (a: string, b: string): boolean => a === b || a === ANY || b === ANY;
/**
 * Where a USE `chain` keys below a tracked object stands against what feeds: null when it is OFF the fed part — a
 * sibling property, or the fed leaf itself (a primitive, which nothing can change through another name) — otherwise
 * the use reaches an object that holds (or is part of) what feeds, and the result is what feeds below it.
 */
const relate = (chain: readonly string[], fed: Fed): Fed | null => {
  for (let i = 0; i < Math.min(chain.length, fed.keys.length); i++) if (!sameKey(chain[i], fed.keys[i])) return null;
  if (chain.length < fed.keys.length) return { keys: fed.keys.slice(chain.length), whole: fed.whole, slots: Math.max(0, fed.slots - chain.length) };
  return fed.whole ? WHOLE : null;
};
/** A shallow copy (a spread, a `...rest`) of a part whose fed keys stop one level down copies only fed leaves (primitives). */
const isLeafCopy = (f: Fed): boolean => !f.whole && f.keys.length <= 1;
/**
 * DEFAULT-DENY (round 8G1 re-check, owner decision): every kind of expression `provenance` and `valuesAt` can meet is
 * listed in exactly one of these. A FOLLOWED kind has an explicit case in both; a REFUSED kind — and any kind in neither
 * (a TypeScript upgrade adding one) — fails closed where it feeds a route, never an empty or placeholder answer. A kept
 * test enumerates TypeScript's own expression kinds against these lists.
 */
const PROVENANCE_FOLLOWS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.BigIntLiteral, ts.SyntaxKind.StringLiteral, ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword, ts.SyntaxKind.Identifier, ts.SyntaxKind.ThisKeyword, ts.SyntaxKind.ArrayLiteralExpression, ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.PropertyAccessExpression, ts.SyntaxKind.ElementAccessExpression, ts.SyntaxKind.CallExpression, ts.SyntaxKind.NewExpression, ts.SyntaxKind.TaggedTemplateExpression, ts.SyntaxKind.TypeAssertionExpression,
  ts.SyntaxKind.ParenthesizedExpression, ts.SyntaxKind.AsExpression, ts.SyntaxKind.NonNullExpression, ts.SyntaxKind.SatisfiesExpression, ts.SyntaxKind.ExpressionWithTypeArguments, ts.SyntaxKind.AwaitExpression,
  ts.SyntaxKind.FunctionExpression, ts.SyntaxKind.ArrowFunction, ts.SyntaxKind.DeleteExpression, ts.SyntaxKind.TypeOfExpression, ts.SyntaxKind.VoidExpression, ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.PostfixUnaryExpression, ts.SyntaxKind.BinaryExpression, ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.TemplateExpression, ts.SyntaxKind.OmittedExpression]);
/** `super.x`, `yield`, `new.target`/`import.meta`, a class value, a bare spread, JSX, and the compiler's synthetic kinds. */
const PROVENANCE_REFUSES = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PrivateIdentifier, ts.SyntaxKind.ImportKeyword, ts.SyntaxKind.SuperKeyword, ts.SyntaxKind.YieldExpression, ts.SyntaxKind.SpreadElement, ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.MetaProperty, ts.SyntaxKind.MissingDeclaration, ts.SyntaxKind.JsxElement, ts.SyntaxKind.JsxSelfClosingElement, ts.SyntaxKind.JsxFragment, ts.SyntaxKind.PartiallyEmittedExpression,
  ts.SyntaxKind.CommaListExpression]);
const kindName = (k: ts.SyntaxKind): string => Object.keys(ts.SyntaxKind).find((n) => (ts.SyntaxKind as unknown as Record<string, number>)[n] === k) ?? String(k);
/** One key DOWN into a container: what feeds below its member `k` (the leaf itself included), or null. */
const step = (k: string, fed: Fed): Fed | null => {
  if (!fed.keys.length) return fed.whole ? WHOLE : null;
  return sameKey(k, fed.keys[0]) ? { keys: fed.keys.slice(1), whole: fed.whole, slots: Math.max(0, fed.slots - 1) } : null;
};
/**
 * Does a WRITE at `chain` keys below a tracked object change what feeds — the leaf, an object holding it, or part of a
 * whole? A write that only re-points a container slot (`chain` no longer than `slots`) changes no shared object.
 */
const affects = (chain: readonly string[], fed: Fed): boolean => {
  for (let i = 0; i < Math.min(chain.length, fed.keys.length); i++) if (!sameKey(chain[i], fed.keys[i])) return false;
  return (fed.slots === 0 || chain.length > fed.slots) && (chain.length <= fed.keys.length || fed.whole);
};
/** `a.b[c].d` → the keys below its root, when `isRoot` accepts that root; else null. */
/**
 * `a.b[c].d` → the keys below its root, when `isRoot` accepts that root; else null. A root reached through a value-passing
 * expression counts too — `(x ?? y).p`, `(c ? x : y).p`, `(f(), x).p`, `(await x).p` — so a write whose target has no
 * plain root is still seen as a write through every name it may reach (8G1, fix class 2).
 */
const chainBelow = (e: ts.Expression, isRoot: (x: ts.Expression) => boolean): string[] | null => {
  const x = unwrapValue(e);
  if (isRoot(x)) return [];
  if (isMember(x)) {
    const c = chainBelow(x.expression, isRoot);
    return c ? [...c, keyOf(x)] : null;
  }
  if (ts.isConditionalExpression(x)) return chainBelow(x.whenTrue, isRoot) ?? chainBelow(x.whenFalse, isRoot);
  if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return chainBelow(x.left, isRoot) ?? chainBelow(x.right, isRoot);
  if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.CommaToken) return chainBelow(x.right, isRoot);
  return null;
};
/** An identifier that names a declaration or a property, or sits in a type — not a use of a value. */
const isDeclaredName = (n: ts.Identifier): boolean => {
  const p = n.parent;
  return ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)
    || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) && p.name === n)
    || (ts.isBindingElement(p) && p.propertyName === n) || (ts.isPropertyAccessExpression(p) && p.name === n)
    || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(p);
};
/**
 * The standard library, by what each call does with an object that holds what feeds — there is no body to follow, so
 * it is listed; any library call not listed is an escape (fails closed):
 *  - RECV_READS: called ON it, change nothing and hand nothing on. RECV_EXPOSES: called on it, change nothing but hand
 *    its elements on (to a callback, or in the result) — followed (`exposedIssues`) unless they are the fed leaves.
 *    RECV_SLOTS: change only which elements it holds — harmless only where those elements are container SLOTS (`Fed`).
 *  - ARG_READS: handed it, only read it. ARG_KEEPS: handed it, keep it unchanged (`Map.set`, `Set.add`, `push`) — the
 *    collection is then followed as a container that holds it (`storeIssues`).
 */
const both = (names: readonly string[], owners: readonly string[]): string[] => names.flatMap((n) => owners.map((o) => `${o}.${n}`));
const ARRAYS = ['Array', 'ReadonlyArray'];
const KEYED = ['Map', 'ReadonlyMap', 'Set', 'ReadonlySet', 'WeakMap', 'WeakSet'];
const RECV_READS = new Set([...both(['includes', 'indexOf', 'lastIndexOf', 'join', 'keys', 'toString'], ARRAYS), ...both(['has'], KEYED)]);
const RECV_EXPOSES = new Set([...both(['at', 'concat', 'entries', 'every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flat', 'flatMap',
  'forEach', 'map', 'reduce', 'reduceRight', 'slice', 'some', 'values'], ARRAYS), ...both(['get', 'forEach', 'values', 'entries', 'keys'], KEYED)]);
const RECV_SLOTS = new Set([...both(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse'], ['Array']), ...both(['set', 'add', 'delete', 'clear'], KEYED)]);
const ARG_READS = new Set(['ArrayConstructor.isArray', 'JSON.stringify', 'ObjectConstructor.keys', 'StringConstructor.()', 'NumberConstructor.()',
  'BooleanConstructor.()', 'encodeURIComponent', 'encodeURI', ...both(['includes', 'indexOf', 'lastIndexOf'], ARRAYS), ...both(['get', 'has', 'delete'], KEYED)]);
/** Calls that keep an argument unchanged, and the slot each argument is kept at (`Map.set(key, value)`). */
const ARG_KEEPS = new Map<string, readonly string[]>([...both(['push', 'unshift'], ['Array']).map((k) => [k, [ANY]] as const),
  ...both(['add'], ['Set', 'WeakSet']).map((k) => [k, [ANY]] as const), ...both(['set'], ['Map', 'WeakMap']).map((k) => [k, [MAP_KEY, MAP_VALUE]] as const)]);
/** Library calls that WRITE INTO their first argument — always a write, never a read. */
const ARG0_WRITERS = new Set(['ObjectConstructor.assign', 'ObjectConstructor.defineProperty', 'ObjectConstructor.defineProperties',
  'ObjectConstructor.setPrototypeOf', 'Reflect.set', 'Reflect.defineProperty', 'Reflect.deleteProperty', 'Reflect.setPrototypeOf']);
/** Methods that only take members OUT of a collection (removal): they change which members it has, never a member. */
const RECV_REMOVES = new Set([...both(['pop', 'shift'], ['Array']), ...both(['delete', 'clear'], KEYED)]);
/** Array methods whose callback takes (element, index, array) — followed with the element and the array. */
const ELEMENT_CALLBACKS = new Set(both(['every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap', 'forEach', 'map', 'some'], ARRAYS));
/** Methods whose RESULT is one of its elements (a Map's: one of its values), or a new array of them. */
const RESULT_ELEMENT = new Set([...both(['at', 'find', 'findLast'], ARRAYS), ...both(['get'], ['Map', 'ReadonlyMap', 'WeakMap'])]);
const RESULT_ELEMENTS = new Set([...both(['concat', 'filter', 'flat', 'slice', 'values'], ARRAYS), ...both(['values', 'keys'], ['Map', 'ReadonlyMap', 'Set', 'ReadonlySet'])]);
/** Where a keyed collection's method finds what it hands on: a Map's values or keys; any other member (ANY). */
const slotOf = (key: string): string => (/^(Readonly)?Map\.keys$/.test(key) ? MAP_KEY : /^((Readonly)?Map|WeakMap)\.(get|values)$/.test(key) ? MAP_VALUE : ANY);

/** The name a declaration is reported under: `Class.method`, a class property holding a function, or a function. */
function symbolOf(node: ts.Node, cls: string, current: string): string {
  if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && node.name) return `${cls}.${node.name.getText()}`;
  if (ts.isConstructorDeclaration(node)) return `${cls}.constructor`;
  if (ts.isPropertyDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return `${cls}.${node.name.getText()}`;
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.name.getText();
  return current;
}

/** The name the scan gives the function a node is written in (`symbolOf`, innermost first) — how a reviewed hand-off names its place. */
function scanNameOf(n: ts.Node): string {
  for (let p: ts.Node | undefined = n; p; p = p.parent) {
    let cls = '';
    for (let q: ts.Node | undefined = p; q; q = q.parent) if (ts.isClassLike(q) && q.name) { cls = q.name.text; break; }
    const name = symbolOf(p, cls, '\u0000');
    if (name !== '\u0000') return name;
  }
  return '<top level>';
}

/** The function whose PARAMETERS a call inside `node` sees: a method, function, accessor, or a function-valued property. */
function ownerOf(node: ts.Node, current: ts.SignatureDeclaration | undefined): ts.SignatureDeclaration | undefined {
  if (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return node;
  if ((ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && node.initializer
    && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.initializer;
  return current;
}

export class AzureCallScanner {
  private readonly checker: ts.TypeChecker;
  private readonly armFetchDecl: ts.FunctionDeclaration;
  private readonly continuationDecl: ts.FunctionDeclaration;
  private readonly collections = new Map<ts.Node, string | null>();
  private readonly wrappers: Map<string, AzureCallWrapper>;

  constructor(
    private readonly program: ts.Program,
    private readonly inventory: readonly AzureCallInventoryEntry[],
    /** Absolute path → module key, for virtual files that stand in for a real module. */
    private readonly moduleOverride: ReadonlyMap<string, string> = new Map(),
    /** The reviewed hand-offs (`AZURE_REVIEWED_HANDOFFS`); a test may pass its own. */
    readonly handoffs: readonly AzureReviewedHandoff[] = AZURE_REVIEWED_HANDOFFS,
  ) {
    this.checker = program.getTypeChecker();
    this.armFetchDecl = this.functionIn(ARM_FETCH_FILE, 'armFetch');
    this.continuationDecl = this.functionIn(CONTINUATION_FILE, 'continuationLink');
    this.wrappers = new Map(inventory.filter((e) => e.wrapper).map((e) => [`${e.module}#${e.method}`, e.wrapper!]));
  }

  private functionIn(file: string, name: string): ts.FunctionDeclaration {
    const sf = this.program.getSourceFile(file);
    const decl = sf?.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
    if (!decl) throw new Error(`${name} not found in ${file} — the gate cannot anchor on it`);
    return decl;
  }

  moduleOf(fileName: string): string {
    return this.moduleOverride.get(resolve(fileName)) ?? relative(API_SRC, fileName).split('\\').join('/');
  }

  /** `module#Class.method` of a method declaration (for recognising a call INTO a reviewed wrapper). */
  private declKey(decl: ts.Node): string | null {
    if (!ts.isMethodDeclaration(decl) || !decl.name || !ts.isClassLike(decl.parent) || !decl.parent.name) return null;
    return `${this.moduleOf(decl.getSourceFile().fileName)}#${decl.parent.name.text}.${decl.name.getText()}`;
  }

  private isArmDecl(d: ts.Node | undefined): boolean {
    return !!d && ARM_PACKAGE_FILE.test(d.getSourceFile().fileName);
  }

  /**
   * Is this expression's value an ARM CLIENT or OPERATION GROUP (or a union containing one)? Not merely "declared in an
   * ARM package": the packages also declare every model (`StorageProfile`, `DataDisk`…), and calling `.some` on a
   * model's array is not an Azure call.
   */
  private isArmTyped(e: ts.Expression): boolean {
    const t = this.checker.getTypeAtLocation(e);
    const parts = t.isUnion() ? t.types : [t];
    return parts.some((p) => (p.getSymbol() ?? p.aliasSymbol)?.declarations?.some((d) => this.isArmDecl(d)
      && ((ts.isClassDeclaration(d) && /Client$/.test(d.name?.text ?? '')) || (ts.isInterfaceDeclaration(d) && this.collectionOf(d) !== null))) ?? false);
  }

  /** The client property whose type is this operation-group interface (`Disks` → `disks`). */
  private collectionOf(group: ts.Node): string | null {
    if (this.collections.has(group)) return this.collections.get(group)!;
    let found: string | null = null;
    const pkg = ARM_PACKAGE_FILE.exec(group.getSourceFile().fileName)?.[0];
    for (const sf of this.program.getSourceFiles()) {
      if (found || !pkg || !sf.fileName.includes(pkg)) continue;
      const visit = (n: ts.Node): void => {
        if (found) return;
        if (ts.isClassDeclaration(n)) {
          for (const m of n.members) {
            if (!ts.isPropertyDeclaration(m) || !m.type || !ts.isTypeReferenceNode(m.type)) continue;
            let s = this.checker.getSymbolAtLocation(m.type.typeName);
            if (s && s.flags & ts.SymbolFlags.Alias) s = this.checker.getAliasedSymbol(s);
            if (s?.declarations?.includes(group as ts.Declaration)) { found = m.name.getText(sf); return; }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    this.collections.set(group, found);
    return found;
  }

  /** The SDK operation a call resolves to, or null when it is not one. */
  private sdkOperation(call: ts.CallExpression): string | null {
    const decl = this.checker.getResolvedSignature(call)?.declaration;
    if (!decl || ts.isJSDocSignature(decl) || !this.isArmDecl(decl)) return null;
    const name = decl.name?.getText() ?? '?';
    const owner = decl.parent;
    if (ts.isClassDeclaration(owner)) return `${owner.name?.text ?? '?'}.${name}`; // a method on the client itself
    return `${this.collectionOf(owner) ?? (ts.isInterfaceDeclaration(owner) ? owner.name.text : '?')}.${name}`;
  }

  // ── raw route evaluation ────────────────────────────────────────────────────────────────────────────────────────

  /** A call to `continuationLink` — matched by module, so an in-memory copy of its own module (a mutant) still counts. */
  private isContinuation(e: ts.Expression): boolean {
    if (!ts.isCallExpression(e)) return false;
    const d = this.checker.getResolvedSignature(e)?.declaration;
    return d === this.continuationDecl || (!!d && ts.isFunctionDeclaration(d) && d.name?.text === 'continuationLink'
      && this.moduleOf(d.getSourceFile().fileName) === this.moduleOf(this.continuationDecl.getSourceFile().fileName));
  }

  /** A string-valued expression the evaluator can follow (otherwise a span becomes `{name}` and a whole URL fails). */
  private stringish(e: ts.Expression): boolean {
    const x = unwrap(e);
    return ts.isStringLiteralLike(x) || ts.isTemplateExpression(x) || ts.isIdentifier(x) || this.isContinuation(x)
      || (ts.isConditionalExpression(x) && this.stringish(x.whenTrue) && this.stringish(x.whenFalse))
      || (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken && (this.stringish(x.left) || this.stringish(x.right)));
  }

  /** The VARIABLE an identifier names — for `{ method }` that is the variable, not the object literal's property. */
  private valueSymbol(id: ts.Identifier): ts.Symbol | undefined {
    return ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
      ? this.checker.getShorthandAssignmentValueSymbol(id.parent)
      : this.checker.getSymbolAtLocation(id);
  }

  /**
   * THE WRITE MODEL (review finding, 2026-10-08: the evaluator followed initializers and trusted that nothing else wrote
   * the value). Every place in `scope` that writes a target `reaches` accepts. A value REPLACEMENT of the variable
   * itself — `x = v`, `x ??= v`, `x ||= v`, `x &&= v` — is MODELLED: it carries `v`, and the variable's possible values
   * become the union of its initial value and every such `v`. Everything else — a compound assignment (`+=`…), `++`/`--`,
   * destructuring, a for-of/for-in target, a write to a property or element reached through it, `delete` — is
   * UNMODELLED, and whatever it feeds fails closed. Flow-insensitive on purpose: a write anywhere in the scope counts,
   * before or after the call, so ordering can never hide one.
   */
  private writesIn(scope: ts.Node, reaches: (t: ts.Expression) => boolean, itself: (t: ts.Expression) => boolean): Write[] {
    const out: Write[] = [];
    const at = (n: ts.Node, what: string, value?: ts.Expression) => out.push({ node: n, what: `${what} at line ${lineOf(n)}`, value });
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const left = unwrap(n.left);
        if (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left)) {
          if (targetsOf(left).some(reaches)) at(n, 'a destructuring assignment');
        } else if (itself(left) && VALUE_REPLACING.has(n.operatorToken.kind)) at(n, `an assignment (${n.operatorToken.getText()})`, n.right);
        else if (reaches(left)) at(n, itself(left) ? `a compound assignment (${n.operatorToken.getText()})` : `a write to \`${textOf(left)}\``);
      }
      if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
        && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) && reaches(n.operand)) at(n, 'an increment/decrement');
      if (ts.isDeleteExpression(n) && reaches(n.expression)) at(n, `\`delete ${textOf(n.expression)}\``);
      // a direct `eval` may write anything in scope: every value checked here fails closed beside it
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'eval') at(n, 'a direct `eval`, which may write anything in scope');
      if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer) && targetsOf(n.initializer).some(reaches)) {
        at(n, 'a for-of/for-in target');
      }
      ts.forEachChild(n, visit);
    };
    visit(scope);
    return out;
  }

  /** Writes to a variable/parameter or to anything reached through it. */
  private writesTo(sym: ts.Symbol, scope: ts.Node): Write[] {
    const isSym = (x: ts.Expression) => ts.isIdentifier(x) && this.valueSymbol(x) === sym;
    return this.writesIn(scope, (t) => chainBelow(t, isSym) !== null, (t) => isSym(unwrap(t)));
  }

  /**
   * Every value an identifier can carry into a URL or verb, under the write model. Throws `UnmodeledWrite`/`Unresolvable`.
   * Its ORIGIN is judged too (THE SOURCE INVARIANT, `nameIssues`): a destructured name is the property it reads
   * (`const { p } = x` is `x.p`, `const [p] = a` is `a[0]`), a for-of name is an element of what it iterates, and a
   * variable initialised from a property read is that read — each object read from must be unchanged as well.
   */
  private identifierAlts(id: ts.Identifier, env: Env, mode: 'whole' | 'span', depth: number): Alt[] {
    const placeholder = (): Alt[] => {
      if (mode === 'span') return [{ text: `{${id.text}}`, env }];
      throw new Unresolvable(`\`${id.text}\` is not a value the gate can follow (a parameter, or computed at run time)`);
    };
    const sym = this.valueSymbol(id);
    const decl = sym?.valueDeclaration;
    if (!sym || !isTracked(decl)) return placeholder(); // an import, a class, an enum: its value is not followed
    const writes = this.writesTo(sym, scopeOf(decl));
    const unmodelled = writes.filter((w) => !w.value || isConstVar(decl));
    if (unmodelled.length) throw new UnmodeledWrite(`\`${id.text}\` feeds the request and is written in a way the gate does not model: ${unmodelled.map((w) => w.what).join('; ')}`);
    const origins = this.originsOf(decl);
    const t = this.trace();
    const changed = [...origins.flatMap((o) => (o.expr ? this.provenance(o.expr, above(o.keys, LEAF), t) : [])),
      ...writes.flatMap((w) => this.provenance(w.value!, LEAF, t))];
    if (changed.length) throw new UnmodeledWrite(`\`${id.text}\` feeds the request, but what its value is taken from can be changed: ${[...new Set(changed)].join('; ')}`);
    // the values: an initializer, a destructured source's literal value, each modelled replacement; null = from outside
    const sources: Array<ts.Expression | null> = [
      ...origins.flatMap((o) => (o.expr === null ? [null] : ts.isParameter(decl) ? [] : this.valuesAt(o.expr, o.keys))),
      ...writes.map((w) => w.value!),
    ];
    if (!sources.length) return placeholder();
    return sources.flatMap((src) => {
      if (!src) return placeholder();
      const x = unwrap(src);
      if (isMember(x)) return this.memberValues(x, []).flatMap((v) => (v && this.stringish(v) ? this.evalString(v, env, mode, depth + 1) : placeholder()));
      return this.stringish(x) ? this.evalString(x, env, mode, depth + 1) : placeholder();
    });
  }

  /**
   * A property read in a URL (`account.subscriptionId`) is a `{name}` placeholder — or, read from a local object or array
   * literal the evaluator can see, that literal's value. Either way the object it is read from must not be changed by
   * anything: not through its own name, not through any other (THE ALIAS and SOURCE INVARIANTS, `nameIssues`).
   */
  private propertyAlts(e: ts.PropertyAccessExpression, env: Env, depth: number): Alt[] {
    const name = e.name.text;
    const changed = this.provenance(e, LEAF, this.trace());
    if (changed.length) throw new UnmodeledWrite(`\`${textOf(e)}\` feeds the request, but what it is read from can be changed: ${[...new Set(changed)].join('; ')}`);
    return this.memberValues(e, []).flatMap((v) => (v ? this.evalString(v, env, 'span', depth + 1) : [{ text: `{${name}}`, env }]));
  }

  /** The primitive-valued read `u.pathname` may be used further (`.toLowerCase()`); an object-valued one may not. */
  private primitive(e: ts.Expression): boolean {
    const t = this.checker.getTypeAtLocation(e);
    const flags = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null;
    return (t.isUnion() ? t.types : [t]).every((p) => (p.flags & flags) !== 0);
  }

  /**
   * An OBJECT that feeds a request as a whole — the options object, a `new URL(...)` — may only be READ: every use of it,
   * of a part of it, and of every other name it is reached by, is judged by `nameIssues` with everything in it fed (so
   * no hand-off is ever allowed). `own` excuses the one use that sends it (the options argument of its `armFetch` call).
   * Returns what it found; empty = clean.
   */
  private objectIssues(sym: ts.Symbol, own: (n: ts.Expression) => boolean = () => false): string[] {
    return [...new Set(this.nameIssues(sym, WHOLE, this.trace(), own))];
  }

  /** The call whose request is being resolved — its function is the walks' HOME (see `Trace`). */
  private site: ts.Node | undefined;
  private trace(): Trace {
    return { seen: new Set(), depth: 0, home: this.site ? nearestFunction(this.site) : undefined };
  }

  private nextId = 0;
  private readonly ids = new WeakMap<object, number>();
  /** A small number per symbol or node, for the visited sets of the walks. */
  private idOf(o: object): number {
    let n = this.ids.get(o);
    if (n === undefined) { n = ++this.nextId; this.ids.set(o, n); }
    return n;
  }

  /**
   * THE ALIAS INVARIANT (build review round 4B, R4-B1) and THE SOURCE INVARIANT (R4-B2) — a value read from a name is
   * trusted only if nothing the gate can see changes it. For the name `sym` whose value feeds at `fed` (a leaf below it,
   * or all of it):
   *  (1) WRITES through the name that reach what feeds (the write model; a modelled replacement is another origin).
   *  (2) EVERY USE of the name (`useIssues`). Another name it is given — a variable, an assignment, a destructuring, a
   *      for-of variable, a literal or collection that now holds it, a callee's parameter, a method's `this` (including
   *      `this.m()`), an array callback written inline — is FOLLOWED and judged the same way (a write through it that
   *      reaches what feeds fails). A callee is followed only into the ONE body its value can be (THE ONE-BODY RULE,
   *      `calleeBody`); what a followed callee returns is followed back at its call. A library call is judged from a
   *      reviewed list (LIB tables above).
   *  (3) Its ORIGINS, the same way: an initializer, a destructured source (`const { p } = x` reads `x.p`), what a for-of
   *      iterates, a parameter default, a modelled replacement.
   * Everything else FAILS CLOSED: a library call not listed, a return into code of this module, a spread copying more
   * than the fed leaf, a callee too deep — and every OPAQUE hand-off (a callee known only by its type, a field or
   * collection other code reads), unless that exact place is a REVIEWED HAND-OFF (`opaque`, `AZURE_REVIEWED_HANDOFFS`).
   * One hand-off is allowed by rule, not by list: a RETURN from the function the request is made in — that invocation
   * has ended, so nothing the caller does with the object can change a request it already sent.
   * Not covered, said plainly:
   *  - a part of the object NOT on the fed path is assumed not to point back at its parent (data records, parsed JSON);
   *  - a method is resolved on the declared type of its receiver: a subclass overriding it is not seen;
   *  - past a REVIEWED hand-off, the code that reads the field or runs the callback is not followed — each entry's
   *    reason says what that leaves unproven; a Proxy whose handler is not a local value is not seen (one that is fails
   *    closed); an accessor with no single body is an opaque hand-off (one with a body is followed);
   *  - an import is searched in the importing module and its own, not in other modules that import it too.
   */
  private nameIssues(sym: ts.Symbol, fed: Fed, t: Trace, own?: (n: ts.Expression) => boolean): string[] {
    const imported = sym.declarations?.find((d) => ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d));
    const decl = isTracked(sym.valueDeclaration) && !sym.valueDeclaration.getSourceFile().isDeclarationFile ? sym.valueDeclaration : undefined;
    if (!imported && !decl) return []; // a class, a function, an enum, a library global: not a value this program writes
    const param = decl ? this.parameterOf(decl) : undefined;
    const bound = param ? t.binds?.find((b) => b.args.has(param)) : undefined;
    const key = `name|${this.idOf(sym)}|${fedText(fed)}${bound ? `|b${bound.id}` : ''}`;
    if (t.seen.has(key)) return [];
    t.seen.add(key);
    if (t.depth >= MAX_FOLLOW) return [`\`${sym.name}\` is more than ${MAX_FOLLOW} names deep to follow`];
    const scope = imported ? imported.getSourceFile() : scopeOf(decl!);
    // The object a request reads from DIRECTLY (depth 0) keeps the original rule: ANY write through it fails, as before
    // this round. Where the old gate looked at nothing — an origin, reached deeper — only a write that reaches what
    // feeds counts (a write to `p.homeAccount` does not change `p.renewing.scope`); storing a part that holds what feeds
    // anywhere else is caught as a use, so this is precise rather than looser.
    const isSym = (x: ts.Expression) => ts.isIdentifier(x) && this.valueSymbol(x) === sym;
    const writes = t.depth === 0 ? this.writesTo(sym, scope) : this.writesIn(scope, (x) => {
      const c = chainBelow(x, isSym);
      return c !== null && affects(c, fed);
    }, (x) => isSym(unwrap(x)));
    const issues = writes.filter((w) => !w.value || !decl || isConstVar(decl)).map((w) => w.what);
    // a primitive has no other name that could change it: only an object that feeds has its uses judged
    if (fed.keys.length || fed.whole) issues.push(...this.usesIssues(this.referencesTo(sym, scope), fed, t, own));
    if (imported) {
      const target = this.checker.getAliasedSymbol(sym);
      return [...issues, ...(target !== sym ? this.nameIssues(target, fed, deeper(t)) : [])];
    }
    for (const o of this.originsOf(decl!, t.binds)) if (o.expr) issues.push(...this.provenance(o.expr, above(o.keys, fed), deeper(t)));
    for (const w of writes) if (w.value) issues.push(...this.provenance(w.value, fed, deeper(t)));
    return issues;
  }

  /**
   * THE SOURCE INVARIANT, for an expression: the value of `expr` at `fed` below it, and everything it is made from.
   * DEFAULT-DENY (`PROVENANCE_FOLLOWS`): each kind has its own case below; any other kind fails closed.
   */
  private provenance(expr: ts.Expression, fed: Fed, t: Trace): string[] {
    const e = unwrapValue(expr);
    const refuse = (why: string): string[] => [`\`${textOf(e)}\` (${kindName(e.kind)}) ${why} — it feeds the request, so it fails closed`];
    if (!PROVENANCE_FOLLOWS.has(e.kind)) return refuse('is not an expression the gate models');
    /** a value DERIVED from `x` (a string made from it, a number, a boolean): a primitive is its leaf; an object, all of it, judged for writes */
    const derived = (x: ts.Expression): string[] => (this.primitive(x) ? this.provenance(x, LEAF, t) : this.provenance(x, WHOLE, { ...t, writesOnly: true }));
    // constants: nothing can change them
    if (ts.isLiteralExpression(e) || ts.isNoSubstitutionTemplateLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword
      || e.kind === ts.SyntaxKind.NullKeyword || ts.isOmittedExpression(e) || ts.isVoidExpression(e) || ts.isDeleteExpression(e)) return [];
    if (ts.isTypeOfExpression(e)) return this.provenance(e.expression, LEAF, t);
    if (ts.isPrefixUnaryExpression(e) || ts.isPostfixUnaryExpression(e)) return this.provenance(e.operand, LEAF, t);
    if (ts.isTemplateExpression(e)) return e.templateSpans.flatMap((sp) => derived(sp.expression));
    if (ts.isConditionalExpression(e)) return [...this.provenance(e.whenTrue, fed, t), ...this.provenance(e.whenFalse, fed, t)];
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (LOGICAL.has(op) || (VALUE_REPLACING.has(op) && op !== ts.SyntaxKind.EqualsToken)) return [...this.provenance(e.left, fed, t), ...this.provenance(e.right, fed, t)];
      if (op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) return this.provenance(e.right, fed, t); // the value of `x = y` is y
      return [...derived(e.left), ...derived(e.right)]; // arithmetic, a comparison, `in`, `instanceof`, a compound assignment
    }
    if (isMember(e)) {
      // reading an ACCESSOR runs code: its one body is followed (`this` its receiver), else it is an input unseen code turns into the value
      const acc = this.accessorOf(e);
      if (acc?.get === 'unseen' || (acc && !acc.get)) return [...derived(e.expression)];
      if (acc?.get) return this.bodyProvenance(acc.get, [], e.expression, e, fed, t);
      return this.provenance(e.expression, above([keyOf(e)], fed), t);
    }
    if (ts.isObjectLiteralExpression(e)) {
      // a local literal: the member that holds what feeds (every member, when all of it is sent), and what it spreads
      return e.properties.flatMap((p) => {
        if (ts.isSpreadAssignment(p)) return this.provenance(p.expression, fed, t);
        const r = p.name ? step(keyOfName(p.name), fed) : null;
        if (!r) return [];
        if (ts.isPropertyAssignment(p)) return this.provenance(p.initializer, r, t);
        if (ts.isShorthandPropertyAssignment(p)) return this.provenance(p.name, r, t);
        if (ts.isGetAccessor(p)) return this.bodyProvenance(p, [], e, e, r, t); // a getter: what it returns, `this` the literal
        if (ts.isMethodDeclaration(p)) return (this.returnsOf(p) ?? []).flatMap((x) => this.provenance(x, r, t)); // a function value
        return []; // a setter holds no value
      });
    }
    if (ts.isArrayLiteralExpression(e)) {
      let afterSpread = false;
      return e.elements.flatMap((el, i) => {
        if (ts.isOmittedExpression(el)) return [];
        if (ts.isSpreadElement(el)) {
          afterSpread = true;
          return this.provenance(el.expression, fed.keys.length ? { keys: [ANY, ...fed.keys.slice(1)], whole: fed.whole, slots: 0 } : fed, t);
        }
        const r = step(afterSpread ? ANY : String(i), fed);
        return r ? this.provenance(el, r, t) : [];
      });
    }
    if (e.kind === ts.SyntaxKind.ThisKeyword) {
      if (!fed.keys.length && !fed.whole) return [];
      let fn: ts.Node | undefined = e.parent;
      while (fn && (!ts.isFunctionLike(fn) || ts.isArrowFunction(fn))) fn = fn.parent;
      if (!fn) return refuse('outside any function (a class field initialiser) is not modelled');
      const self = t.binds?.find((b) => b.fn === fn)?.self; // `this` in a followed method IS the receiver it was called on
      return [...this.thisIssues(e, fed, t), ...(self ? this.provenance(self, fed, deeper(t)) : [])];
    }
    if (ts.isIdentifier(e)) {
      const sym = this.valueSymbol(e);
      return sym ? this.nameIssues(sym, fed, t) : [];
    }
    if (ts.isCallExpression(e) || ts.isNewExpression(e) || ts.isTaggedTemplateExpression(e)) return this.callProvenance(e, fed, t);
    // a function value: what comes out of it is what it returns
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return (this.returnsOf(e) ?? []).flatMap((r) => this.provenance(r, fed, t));
    return refuse('is listed as followed but has no case here'); // a FOLLOWED kind without a case is a gate bug: fail closed
  }

  /**
   * An ACCESSOR a member access runs: a getter or setter the program holds one body for, `'unseen'` where it holds no
   * single body (a library accessor, several declarations), or undefined for that half. null: a plain field, no code runs.
   */
  private accessorOf(m: ts.PropertyAccessExpression | ts.ElementAccessExpression): { get?: ts.GetAccessorDeclaration | 'unseen'; set?: ts.SetAccessorDeclaration | 'unseen' } | null {
    const sym = this.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(m) ? m.name : m.argumentExpression);
    const decls = sym?.declarations ?? [];
    if (!decls.some((d) => ts.isGetAccessor(d) || ts.isSetAccessor(d))) return null;
    const one = <T extends ts.GetAccessorDeclaration | ts.SetAccessorDeclaration>(xs: T[]): T | 'unseen' | undefined =>
      (!xs.length ? undefined : xs.length === 1 && xs[0].body && !xs[0].getSourceFile().isDeclarationFile ? xs[0] : 'unseen');
    return { get: one(decls.filter(ts.isGetAccessor)), set: one(decls.filter(ts.isSetAccessor)) };
  }

  /**
   * A body followed for the value it produces (a getter, a tag function): its returns at
   * `fed`, its parameters bound to `args`, `this` to `self`; a use of what it returns continues at `at` (`back`).
   */
  private bodyProvenance(fn: ts.FunctionLikeDeclaration, args: readonly ts.Expression[], self: ts.Expression | undefined, at: ts.Expression, fed: Fed, t: Trace): string[] {
    if (t.depth >= MAX_FOLLOW) return [`\`${textOf(at)}\` is more than ${MAX_FOLLOW} calls deep to follow`];
    const returns = this.returnsOf(fn);
    if (!returns || fn.parameters.some((p) => p.dotDotDotToken)) return [`\`${textOf(at)}\` runs a body the gate does not model (a generator, a rest parameter) — it feeds the request, so it fails closed`];
    const bound = new Map<ts.Node, { expr: ts.Expression; keys: readonly string[] } | null>(fn.parameters.map((p, i) => [p, args[i] ? { expr: args[i], keys: [] } : null]));
    const tb: Trace = { ...deeper(t), binds: [...(t.binds ?? []), { fn, args: bound, self, id: this.idOf(at) }], back: { fn, call: at, trace: t } };
    return returns.flatMap((r) => this.provenance(r, fed, tb));
  }

  /**
   * A member of an INSTANCE of a class the program declares once (`new Box().value`): a getter's returns; a field's
   * initialiser and every `this.value = …` in the constructor (its parameters bound to the call's arguments); a
   * parameter property's argument. A field written anywhere else in the class, an inherited member, the instance used
   * whole, a `this` in a field initialiser — not modelled, so they fail closed.
   */
  private instanceProvenance(cls: ts.ClassLikeDeclaration, call: ts.NewExpression, fed: Fed, t: Trace): string[] {
    const refuse = (why: string): string[] => [`\`${textOf(call)}\` ${why} — it feeds the request, so it fails closed`];
    const k = fed.keys[0];
    if (k === undefined || k === ANY) return refuse('is used whole, or read at a key the gate cannot name');
    const rest: Fed = { keys: fed.keys.slice(1), whole: fed.whole, slots: 0 };
    const args = [...(call.arguments ?? [])];
    if (args.some((a) => ts.isSpreadElement(a))) return refuse('is built with a spread argument');
    const ctor = cls.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
    const members = cls.members.filter((m) => !ts.isConstructorDeclaration(m) && m.name && keyOfName(m.name) === k
      && !(ts.getCombinedModifierFlags(m as ts.Declaration) & ts.ModifierFlags.Static));
    const props = ctor ? ctor.parameters.filter((p) => ts.isParameterPropertyDeclaration(p, ctor) && keyOfName(p.name) === k) : [];
    if (!members.length && !props.length) return cls.heritageClauses?.length ? refuse(`may inherit \`${k}\``) : [];
    const issues: string[] = [];
    for (const m of members) {
      if (ts.isGetAccessor(m)) issues.push(...this.bodyProvenance(m, [], call, call, rest, t));
      else if (ts.isPropertyDeclaration(m)) {
        if (m.initializer && /\bthis\b/.test(m.initializer.getText())) issues.push(...refuse(`initialises \`${k}\` from \`this\``));
        else if (m.initializer) issues.push(...this.provenance(m.initializer, rest, deeper(t)));
      } else if (!ts.isSetAccessor(m)) issues.push(...refuse(`reads \`${k}\`, a method, as a value`));
    }
    const ctorTrace = (): Trace => ({ ...deeper(t), binds: [...(t.binds ?? []), { fn: ctor!, args: new Map(ctor!.parameters.map((p, i) => [p, args[i] ? { expr: args[i], keys: [] } : null])), self: call, id: this.idOf(call) }] });
    for (const p of props) issues.push(...this.provenance(p.name as ts.Identifier, rest, ctorTrace()));
    // every write to `this.k` in the class: in the constructor, its value is another origin; anywhere else, unmodelled
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)) {
        const c = chainBelow(n.left, (x) => x.kind === ts.SyntaxKind.ThisKeyword);
        if (c && c.length && sameKey(c[0], k)) {
          const inCtor = ctor && nearestFunction(n) === ctor;
          if (inCtor && c.length === 1 && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) issues.push(...this.provenance(n.right, rest, ctorTrace()));
          else issues.push(...refuse(`has \`${k}\` written at line ${lineOf(n)}${inCtor ? '' : ', outside its constructor'}`));
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(cls);
    return issues;
  }

  /**
   * THE CALL INVARIANT (round 8G1, fix class 1): a value that comes out of a CALL is never trusted by itself — it is
   * judged by the call's INPUTS:
   *  - a function the program holds ONE body for (THE ONE-BODY RULE): each value it returns, with its parameters bound
   *    to this call's arguments (and their defaults) and `this` to its receiver;
   *  - a modelled library call (`libraryInputs`): each input at the part of it the result is made from —
   *    `Object.values(o)[i]` is a value of `o`, `JSON.parse(JSON.stringify(x))` is `x`, `list.find(…)` an element,
   *    `list.map(f)[i]` what `f` returns for an element;
   *  - anything else — a callee with no single body, a library call not modelled, `new` — EVERY input (receiver,
   *    arguments, and a callee named by a variable) as a whole: its result is a placeholder only if none of them can
   *    carry a changed object.
   * Boundary: a generator, or a function with a rest parameter, is judged as "anything else"; recursion is followed to
   * MAX_FOLLOW, then fails closed.
   */
  private callProvenance(call: ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression, fed: Fed, t: Trace): string[] {
    if (t.depth >= MAX_FOLLOW) return [`\`${textOf(call)}\` is more than ${MAX_FOLLOW} calls deep to follow`];
    const d = deeper(t);
    if (ts.isTaggedTemplateExpression(call)) {
      // a TAG is a call: its parameters are the strings, then each `${…}`; its one body is followed, else every part is an input
      const spans = ts.isTemplateExpression(call.template) ? call.template.templateSpans.map((sp) => sp.expression) : [];
      const fn = this.functionValue(call.tag, 0);
      if (fn && this.bodyOf(fn) && this.returnsOf(fn) && !fn.parameters.some((p) => p.dotDotDotToken)) return this.bodyProvenance(fn, [call.template, ...spans], undefined, call, fed, t);
      const tag = unwrap(call.tag);
      const tagVar = ts.isIdentifier(tag) && isTracked(this.valueSymbol(tag)?.valueDeclaration) ? [tag] : isMember(tag) ? [tag.expression] : [];
      const w: Trace = { ...d, writesOnly: true };
      return [...tagVar, ...spans].flatMap((x) => this.provenance(x, this.primitive(x) ? LEAF : WHOLE, w));
    }
    // a RESPONSE is the remote side's value: the request that fetched it is judged at its own call (`armFetch`, a wrapper)
    const sig = this.checker.getResolvedSignature(call)?.declaration;
    const sigKey = sig ? this.declKey(sig) : null;
    if (sig === this.armFetchDecl || (sigKey && this.wrappers.has(sigKey))) return [];
    if (ts.isNewExpression(call)) {
      const key = this.libraryKey(call);
      const inputs = key ? this.libraryInputs(call, key, fed) : null;
      if (inputs) return inputs.flatMap((i) => this.provenance(i.expr, i.fed, d));
      const cls = this.classValue(call.expression);
      if (cls) return this.instanceProvenance(cls, call, fed, t); // a class the program declares once: its members, modelled
    }
    if (ts.isCallExpression(call)) {
      const key = this.libraryKey(call);
      const mapped = key ? this.mapCallback(call, key) : null;
      if (mapped) {
        const tb: Trace = { ...d, binds: [...(t.binds ?? []), mapped.bind] };
        return mapped.returns.flatMap((r) => this.provenance(r, mapped.result(fed), tb));
      }
      const inputs = key ? this.libraryInputs(call, key, fed) : null;
      if (inputs) return inputs.flatMap((i) => this.provenance(i.expr, i.fed, d));
      const fn = key ? null : this.calleeBody(call);
      const returns = fn && fn !== 'nothing-binds' && this.bodyOf(fn) ? this.returnsOf(fn) : null;
      const bind = fn && fn !== 'nothing-binds' && returns ? this.bindingOf(fn, call) : null;
      if (bind && returns && fn && fn !== 'nothing-binds') {
        // what it returns came back through this call: a use of it there continues at the call (`back`)
        const tb: Trace = { ...d, binds: [...(t.binds ?? []), bind], back: { fn, call, trace: t } };
        return returns.flatMap((r) => this.provenance(r, fed, tb));
      }
    }
    // anything else: every input as a whole, judged for WRITES (its result is a placeholder whatever unseen code does)
    const callee = unwrap(call.expression);
    const calleeVar = ts.isIdentifier(callee) && isTracked(this.valueSymbol(callee)?.valueDeclaration) ? [callee] : [];
    const ins = [...(isMember(callee) ? [callee.expression] : calleeVar), ...(call.arguments ?? []).map((a) => (ts.isSpreadElement(a) ? a.expression : a))];
    // …but a LOCAL object or function it is handed (a literal, a fresh local, a callback) can come back as its result
    // (`new Proxy(t, { get: () => 'x' })`, `Object.create({ p: 'x' })`): a value the gate could see, hidden — refused
    const local = ins.filter((x) => {
      const y = unwrap(x);
      return ts.isObjectLiteralExpression(y) || ts.isArrayLiteralExpression(y) || ts.isArrowFunction(y) || ts.isFunctionExpression(y) || ts.isClassExpression(y)
        || (ts.isIdentifier(y) && this.inView(y));
    });
    if (local.length) return [`\`${textOf(call)}\` is a call the gate cannot see into, handed a local value (${local.map(textOf).join(', ')}) it may return — it feeds the request, so it fails closed`];
    const w: Trace = { ...d, writesOnly: true };
    return ins.flatMap((x) => this.provenance(x, this.primitive(x) ? LEAF : WHOLE, w));
  }

  /** What a function returns (an arrow's expression body, every `return` not inside a nested function); null for a generator. */
  private returnsOf(fn: ts.FunctionLikeDeclaration): ts.Expression[] | null {
    if (fn.asteriskToken || !fn.body) return null;
    if (!ts.isBlock(fn.body)) return [fn.body];
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
      if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fn.body, visit);
    return out;
  }

  /** The binding of a followed call: each parameter to its argument (null when absent: its default applies). Null: not mappable. */
  private bindingOf(fn: ts.FunctionLikeDeclaration, call: ts.CallExpression): Binding | null {
    const args = new Map<ts.Node, { expr: ts.Expression; keys: readonly string[] } | null>();
    for (let i = 0; i < fn.parameters.length; i++) {
      const p = fn.parameters[i];
      if (p.dotDotDotToken || call.arguments.slice(0, i + 1).some((a) => ts.isSpreadElement(a))) return null;
      args.set(p, call.arguments[i] ? { expr: call.arguments[i], keys: [] } : null);
    }
    const callee = unwrap(call.expression);
    return { fn, args, self: isMember(callee) ? callee.expression : undefined, id: this.idOf(call) };
  }

  /** `list.map(f)` / `list.flatMap(f)` with `f` written inline: `f`'s returns, its element parameter bound to an element. */
  private mapCallback(call: ts.CallExpression, key: string): { bind: Binding; returns: ts.Expression[]; result: (f: Fed) => Fed } | null {
    const m = /^(Readonly)?Array\.(map|flatMap)$/.exec(key);
    const callee = unwrap(call.expression);
    const cb = call.arguments.length === 1 ? unwrap(call.arguments[0]) : undefined;
    if (!m || !isMember(callee) || !cb || !(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return null;
    const returns = this.returnsOf(cb);
    if (!returns) return null;
    const args = new Map<ts.Node, { expr: ts.Expression; keys: readonly string[] } | null>();
    const [element, , array] = cb.parameters;
    if (element) args.set(element, { expr: callee.expression, keys: [ANY] });
    if (array) args.set(array, { expr: callee.expression, keys: [] });
    const flat = m[2] === 'flatMap';
    return { bind: { fn: cb, args, id: this.idOf(call) }, returns,
      result: (f) => (f.keys.length ? { keys: flat ? [ANY, ...f.keys.slice(1)] : f.keys.slice(1), whole: f.whole, slots: 0 } : WHOLE) };
  }

  /**
   * A library call that hands back (part of) an argument — a copy of its members, its elements, the argument itself
   * (`Object.values`, `Array.from`, `new Set`, `Promise.resolve`…): what feeds, seen in the RESULT, which is then followed
   * as another name for it. null: off what feeds (nothing to follow); undefined: not such a call.
   */
  private libraryForward(call: ts.CallExpression | ts.NewExpression, key: string, index: number, rest: Fed): Fed | null | undefined {
    const rekey = (drop: number, prefix: readonly string[]): Fed | null => {
      if (!rest.keys.length) return rest.whole ? WHOLE : null;
      return { keys: [...prefix, ...rest.keys.slice(drop)], whole: rest.whole, slots: rest.slots >= drop ? rest.slots - drop + prefix.length : 0 };
    };
    const first = index === 0;
    switch (key) {
      case 'ObjectConstructor.values': return first ? rekey(1, [ANY]) : null;
      case 'ObjectConstructor.entries': return first ? rekey(1, [ANY, '1']) : null;
      case 'ObjectConstructor.fromEntries': return first ? rekey(2, [ANY]) : null;
      case 'ObjectConstructor.freeze': case 'ObjectConstructor.seal': case 'PromiseConstructor.resolve': return first ? rest : null;
      case 'ObjectConstructor.assign': return isLeafCopy(rest) ? null : rest; // a source: its members are copied into the result
      case 'ArrayConstructor.from': case 'SetConstructor.()': return first ? rekey(1, [ANY]) : null;
      case 'ArrayConstructor.of': return rekey(0, [ANY]);
      case 'MapConstructor.()': return first ? rekey(2, [MAP_VALUE]) : null;
      case 'Reflect.get': {
        const k = call.arguments?.[1] ? unwrap(call.arguments[1]) : undefined;
        const name = k && (ts.isStringLiteralLike(k) || ts.isNumericLiteral(k)) ? k.text : ANY;
        return first ? (rest.keys.length && !sameKey(rest.keys[0], name) ? null : rekey(1, [])) : null;
      }
      default: return undefined;
    }
  }

  /**
   * A modelled library call: each input, and the part of it the result is made from (`same`: the result IS that part,
   * so its value may be followed; otherwise the result is only derived from it). Null: not modelled — "anything else".
   */
  private libraryInputs(call: ts.CallExpression | ts.NewExpression, key: string, fed: Fed): Array<{ expr: ts.Expression; fed: Fed; same: boolean }> | null {
    const args = call.arguments ?? ts.factory.createNodeArray<ts.Expression>();
    if (args.some((a) => ts.isSpreadElement(a))) return null;
    const callee = unwrap(call.expression);
    const recv = isMember(callee) ? callee.expression : undefined;
    const at = (expr: ts.Expression | undefined, keys: readonly string[], same = true): Array<{ expr: ts.Expression; fed: Fed; same: boolean }> =>
      (expr ? [{ expr, fed: { keys, whole: fed.whole, slots: 0 }, same }] : []);
    const whole = (expr: ts.Expression | undefined): Array<{ expr: ts.Expression; fed: Fed; same: boolean }> => (expr ? [{ expr, fed: WHOLE, same: false }] : []);
    /** result[i] is input[slot]: what feeds below the element, or all of the input when the whole result is used */
    const each = (expr: ts.Expression | undefined, slot: string) => (fed.keys.length ? at(expr, [slot, ...fed.keys.slice(1)]) : whole(expr));
    const leafOf = (expr: ts.Expression | undefined) => (expr ? [{ expr, fed: this.primitive(expr) ? LEAF : WHOLE, same: false }] : []);
    switch (key) {
      case 'ObjectConstructor.values': return each(args[0], ANY);
      case 'ObjectConstructor.entries':
        return fed.keys.length >= 2 && fed.keys[1] === '1' ? at(args[0], [ANY, ...fed.keys.slice(2)]) : whole(args[0]);
      case 'ObjectConstructor.keys': return whole(args[0]);
      case 'ObjectConstructor.fromEntries': return fed.keys.length ? at(args[0], [ANY, '1', ...fed.keys.slice(1)]) : whole(args[0]);
      case 'ObjectConstructor.assign': return args.flatMap((a) => at(a, fed.keys));
      case 'ObjectConstructor.freeze': case 'ObjectConstructor.seal': return at(args[0], fed.keys);
      case 'ArrayConstructor.from': return args.length === 1 ? each(args[0], ANY) : null;
      case 'ArrayConstructor.of': return args.flatMap((a) => (fed.keys.length ? at(a, fed.keys.slice(1)) : whole(a)));
      case 'JSON.parse': {
        const a = args[0] ? unwrapValue(args[0]) : undefined;
        if (a && ts.isCallExpression(a) && this.libraryKey(a) === 'JSON.stringify') return at(a.arguments[0], fed.keys); // a deep copy
        return at(args[0], [], false);
      }
      case 'JSON.stringify': return whole(args[0]);
      case 'PromiseConstructor.resolve': return at(args[0], fed.keys);
      case 'Reflect.get': {
        const k = args[1] ? unwrap(args[1]) : undefined;
        return at(args[0], [k && (ts.isStringLiteralLike(k) || ts.isNumericLiteral(k)) ? k.text : ANY, ...fed.keys]);
      }
      case 'SetConstructor.()': return ts.isNewExpression(call) ? each(args[0], ANY) : null;
      case 'MapConstructor.()':
        if (!ts.isNewExpression(call)) return null;
        return fed.keys.length && fed.keys[0] !== ANY ? at(args[0], [ANY, fed.keys[0] === MAP_KEY ? '0' : '1', ...fed.keys.slice(1)]) : whole(args[0]);
      case 'StringConstructor.()': case 'NumberConstructor.()': case 'BooleanConstructor.()':
      case 'encodeURIComponent': case 'encodeURI': case 'decodeURIComponent': case 'decodeURI':
        return at(args[0], fed.keys, false);
      default: break;
    }
    if (!recv || !ts.isCallExpression(call)) return null;
    const method = key.slice(key.indexOf('.') + 1);
    if (/^(Readonly)?Array\./.test(key)) {
      if (['at', 'find', 'findLast'].includes(method)) return at(recv, [ANY, ...fed.keys]);
      if (['filter', 'slice', 'flat', 'values', 'reverse', 'sort', 'toSorted', 'toReversed'].includes(method)) return each(recv, ANY);
      if (method === 'concat') return [...each(recv, ANY), ...args.flatMap((a) => [...each(a, ANY), ...(fed.keys.length ? at(a, fed.keys.slice(1)) : [])])];
      if (method === 'join') return at(recv, [ANY], false);
      return null;
    }
    if (/^((Readonly)?Map|WeakMap)\./.test(key)) {
      if (method === 'get') return at(recv, [MAP_VALUE, ...fed.keys]);
      if (method === 'values') return each(recv, MAP_VALUE);
      if (method === 'keys') return each(recv, MAP_KEY);
      return null;
    }
    if (/^(Readonly)?Set\./.test(key) && (method === 'values' || method === 'keys')) return each(recv, ANY);
    if (key === 'RegExp.exec' || key === 'RegExp.test') return leafOf(args[0]);
    // a method of a primitive (`s.toLowerCase()`, `s.split('/')`): made from the receiver and its arguments
    if (this.primitive(recv)) return [...leafOf(recv), ...args.flatMap((a) => leafOf(a))];
    return null;
  }

  /**
   * The VALUES a call can give at `keys` (a body's returns; a library call whose result IS an input's part); null =
   * unknown. A value that is only a NAME read over there (a parameter, a field read off one) is unknown here — a
   * placeholder named by the caller's read, so a callee's internal names never leak into a route — while a literal it
   * returns, or one a local name holds, is followed and shown (8G1: `(() => 'x')()` is 'x', not a placeholder).
   */
  private callValues(call: ts.CallExpression, keys: readonly string[], seen: Set<string>): Array<ts.Expression | null> {
    const k = `call|${this.idOf(call)}|${keys.join('.')}`;
    if (seen.has(k)) return [null];
    seen.add(k);
    const key = this.libraryKey(call);
    let values: Array<ts.Expression | null> = [null];
    if (key) {
      const mapped = this.mapCallback(call, key);
      const inputs = mapped ? null : this.libraryInputs(call, key, { keys, whole: false, slots: 0 });
      if (mapped) values = mapped.returns.flatMap((r) => this.valuesAt(r, mapped.result({ keys, whole: false, slots: 0 }).keys, seen));
      else if (inputs?.length && inputs.every((i) => i.same)) values = inputs.flatMap((i) => this.valuesAt(i.expr, i.fed.keys, seen));
    } else {
      const fn = this.calleeBody(call);
      const returns = fn && fn !== 'nothing-binds' && this.bodyOf(fn) ? this.returnsOf(fn) : null;
      if (returns?.length) values = returns.flatMap((r) => this.valuesAt(r, keys, seen));
    }
    return this.withoutNames(values, seen, 0);
  }

  /** Name reads resolved to what they hold, as far as the evaluator can see; a name it cannot see through becomes null. */
  private withoutNames(values: Array<ts.Expression | null>, seen: Set<string>, depth: number): Array<ts.Expression | null> {
    return values.flatMap((v) => {
      const x = v ? unwrap(v) : null;
      if (!x || (!isMember(x) && !ts.isIdentifier(x))) return [x];
      if (depth > 8) return [null];
      if (isMember(x)) return this.withoutNames(this.memberValues(x, [], seen), seen, depth + 1);
      const sym = this.valueSymbol(x);
      const decl = sym?.valueDeclaration;
      if (!sym || !isTracked(decl) || ts.isParameter(decl) || this.parameterOf(decl)) return [null];
      const held = [...this.originsOf(decl).flatMap((o) => (o.expr ? this.valuesAt(o.expr, o.keys, seen) : [null])),
        ...this.writesTo(sym, scopeOf(decl)).flatMap((w) => (w.value ? this.valuesAt(w.value, [], seen) : [null]))]; // and every replacement
      return held.length ? this.withoutNames(held, seen, depth + 1) : [null];
    });
  }

  /** `this.<keys>` feeding (or holding what feeds): judged in the function that `this` belongs to. */
  private thisIssues(node: ts.Node, fed: Fed, t: Trace): string[] {
    let fn: ts.Node | undefined = node.parent;
    while (fn && (!ts.isFunctionLike(fn) || ts.isArrowFunction(fn))) fn = fn.parent;
    return fn ? this.thisIssuesIn(fn, fed, t) : [];
  }

  /**
   * `this` in function `fn` holds what feeds at `fed`: writes in `fn` that reach it, and every use of `this` there, are
   * judged like any other name's — a method called on `this` is followed into its one body (THE ONE-BODY RULE).
   */
  private thisIssuesIn(fn: ts.Node, fed: Fed, t: Trace): string[] {
    const key = `this|${this.idOf(fn)}|${fedText(fed)}`;
    if (t.seen.has(key)) return [];
    t.seen.add(key);
    const isThis = (x: ts.Expression) => x.kind === ts.SyntaxKind.ThisKeyword;
    const writes = this.writesIn(fn, (x) => {
      const c = chainBelow(x, isThis);
      return c !== null && c.length > 0 && affects(c, fed);
    }, () => false);
    const refs: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (n.kind === ts.SyntaxKind.ThisKeyword) refs.push(n as ts.Expression);
      if (n !== fn && ((ts.isFunctionLike(n) && !ts.isArrowFunction(n)) || ts.isClassLike(n))) return; // their own `this`
      ts.forEachChild(n, visit);
    };
    visit(fn);
    return [...writes.map((w) => w.what), ...this.usesIssues(refs, fed, t)];
  }

  /**
   * Where a name's value comes from, besides its modelled replacements: an initializer, a destructured source, what a
   * for-of iterates, a parameter's default. `expr: null` = from outside (a caller's argument, a caught error, a key).
   */
  private originsOf(decl: ts.ParameterDeclaration | ts.VariableDeclaration | ts.BindingElement, binds?: readonly Binding[]): Array<{ expr: ts.Expression | null; keys: readonly string[] }> {
    if (ts.isBindingElement(decl)) return this.bindingSources(decl, binds);
    if (ts.isParameter(decl)) return [...this.argumentOf(decl, [], binds), ...(decl.initializer ? [{ expr: decl.initializer, keys: [] }] : [])];
    if (ts.isCatchClause(decl.parent)) return [{ expr: null, keys: [] }];
    const loop = decl.parent.parent;
    if (ts.isForOfStatement(loop) && loop.initializer === decl.parent) return [{ expr: loop.expression, keys: [ANY] }];
    if (ts.isForInStatement(loop) && loop.initializer === decl.parent) return [{ expr: null, keys: [] }];
    return decl.initializer ? [{ expr: decl.initializer, keys: [] }] : [];
  }

  /**
   * Where a destructured name takes its value: `const { p } = x` is `x.p`; `const [p] = a` is `a[0]`; a for-of pattern
   * reads an element of what it iterates; and every default on the way (`{ p = d }`) is another origin.
   */
  private bindingSources(be: ts.BindingElement, binds?: readonly Binding[]): Array<{ expr: ts.Expression | null; keys: readonly string[] }> {
    const out: Array<{ expr: ts.Expression | null; keys: readonly string[] }> = [];
    let below: readonly string[] = [];
    let node = be;
    for (;;) {
      if (node.initializer) out.push({ expr: node.initializer, keys: below });
      const pattern = node.parent;
      const key = node.dotDotDotToken ? (ts.isArrayBindingPattern(pattern) ? ANY : null)
        : ts.isArrayBindingPattern(pattern) ? String(pattern.elements.indexOf(node)) : keyOfName(node.propertyName ?? node.name);
      below = key === null ? below : [key, ...below];
      const holder = pattern.parent;
      if (ts.isBindingElement(holder)) { node = holder; continue; }
      if (ts.isVariableDeclaration(holder) && !ts.isCatchClause(holder.parent)) {
        const loop = holder.parent.parent;
        if (ts.isForOfStatement(loop) && loop.initializer === holder.parent) out.push({ expr: loop.expression, keys: [ANY, ...below] });
        else if (!(ts.isForInStatement(loop) && loop.initializer === holder.parent) && holder.initializer) out.push({ expr: holder.initializer, keys: below });
        else out.push({ expr: null, keys: below });
      } else if (ts.isParameter(holder)) {
        out.push(...this.argumentOf(holder, below, binds)); // the caller's argument — this call's, when the call was followed
        if (holder.initializer) out.push({ expr: holder.initializer, keys: below });
      } else out.push({ expr: null, keys: below }); // a caught error
      return out;
    }
  }

  /** A parameter's argument: from outside (null), or — in a call that was followed (`Binding`) — that call's argument (none if absent). */
  private argumentOf(p: ts.ParameterDeclaration, below: readonly string[], binds?: readonly Binding[]): Array<{ expr: ts.Expression | null; keys: readonly string[] }> {
    const b = binds?.find((x) => x.args.has(p));
    if (!b) return [{ expr: null, keys: below }];
    const arg = b.args.get(p);
    return arg ? [{ expr: arg.expr, keys: [...arg.keys, ...below] }] : [];
  }

  /** The parameter a declaration belongs to (itself, or the parameter a destructured name sits in), if any. */
  private parameterOf(decl: ts.Node): ts.ParameterDeclaration | undefined {
    let x: ts.Node = decl;
    while (ts.isBindingElement(x) || ts.isObjectBindingPattern(x) || ts.isArrayBindingPattern(x)) x = x.parent;
    return ts.isParameter(x) ? x : undefined;
  }

  /**
   * What `expr` holds at `keys` below it, so far as the evaluator can see: value expressions, or null for a value from
   * outside — a parameter, a call's result, a field, an iterated element — which becomes a placeholder. A LOCAL object
   * literal must hold the key plainly (no spread, no computed key), or the value is unresolvable.
   */
  private valuesAt(expr: ts.Expression, keys: readonly string[], seen: Set<string> = new Set()): Array<ts.Expression | null> {
    const e = unwrapValue(expr);
    // DEFAULT-DENY (`PROVENANCE_FOLLOWS`): a kind the gate does not model is unresolvable, never a placeholder
    if (!PROVENANCE_FOLLOWS.has(e.kind)) throw new Unresolvable(`\`${textOf(e)}\` (${kindName(e.kind)}) is not an expression the gate models`);
    // a call's value is resolved (THE CALL INVARIANT) — but a continuation link stays one: it IS the `<nextLink>` route
    if (ts.isCallExpression(e) && !this.isContinuation(e)) return this.callValues(e, keys, seen);
    if (ts.isTaggedTemplateExpression(e)) {
      const fn = this.functionValue(e.tag, 0);
      const returns = fn && this.bodyOf(fn) ? this.returnsOf(fn) : null;
      return returns?.length ? this.withoutNames(returns.flatMap((r) => this.valuesAt(r, keys, seen)), seen, 0) : [null];
    }
    if (!keys.length) return [e];
    if (ts.isConditionalExpression(e)) return [...this.valuesAt(e.whenTrue, keys, seen), ...this.valuesAt(e.whenFalse, keys, seen)];
    if (ts.isBinaryExpression(e) && (LOGICAL.has(e.operatorToken.kind) || (VALUE_REPLACING.has(e.operatorToken.kind) && e.operatorToken.kind !== ts.SyntaxKind.EqualsToken))) {
      return [...this.valuesAt(e.left, keys, seen), ...this.valuesAt(e.right, keys, seen)];
    }
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.CommaToken || e.operatorToken.kind === ts.SyntaxKind.EqualsToken)) return this.valuesAt(e.right, keys, seen);
    if (isMember(e)) return this.memberValues(e, keys, seen);
    if (ts.isNewExpression(e)) return this.instanceValues(e, keys, seen);
    if (e.kind === ts.SyntaxKind.ThisKeyword) return [null]; // a field: the class's (a stated limit)
    const [k, ...rest] = keys;
    if (ts.isObjectLiteralExpression(e)) {
      if (k === ANY) { // a key the gate cannot name: any member it has
        if (e.properties.some((p) => !ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p))) throw new Unresolvable(`\`${textOf(e)}\` is read at a key the gate cannot name`);
        return e.properties.flatMap((p) => this.valuesAt(ts.isPropertyAssignment(p) ? p.initializer : (p as ts.ShorthandPropertyAssignment).name, rest, seen));
      }
      const found = this.literalSets(e, k);
      if (!found || found.maybe) throw new Unresolvable(`\`${textOf(e)}\` is an object literal that may not set a plain \`${k}\``);
      return found.values.flatMap((v) => this.valuesAt(v.expr, [...v.keys, ...rest], seen));
    }
    if (ts.isArrayLiteralExpression(e)) {
      const spread = e.elements.some((x) => ts.isSpreadElement(x));
      if (k === ANY || spread) { // any element it may hold (a spread's elements too)
        return e.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : ts.isSpreadElement(el) ? this.valuesAt(el.expression, [ANY, ...rest], seen) : this.valuesAt(el, rest, seen)));
      }
      const el = e.elements[Number(k)];
      return el && !ts.isOmittedExpression(el) ? this.valuesAt(el, rest, seen) : [null];
    }
    // a property of a constant, a template, a sum, a function value…: not modelled
    if (!ts.isIdentifier(e)) throw new Unresolvable(`a property of \`${textOf(e)}\` (${kindName(e.kind)}) is not a value the gate models`);
    const sym = this.valueSymbol(e);
    const decl = sym?.valueDeclaration;
    if (!sym || !isTracked(decl)) return [null];
    const key = `${this.idOf(sym)}|${keys.join('.')}`;
    if (seen.has(key)) return [null];
    seen.add(key);
    const values = [
      ...(ts.isParameter(decl) ? [null] : this.originsOf(decl).flatMap((o) => (o.expr ? this.valuesAt(o.expr, [...o.keys, ...keys], seen) : [null]))),
      ...this.writesTo(sym, scopeOf(decl)).flatMap((w) => (w.value ? this.valuesAt(w.value, keys, seen) : [])),
    ];
    return values.length ? values : [null];
  }

  /** What a member read holds at `keys` below it: a getter's returns (its one body), else what its receiver holds there. */
  private memberValues(m: ts.PropertyAccessExpression | ts.ElementAccessExpression, keys: readonly string[], seen: Set<string> = new Set()): Array<ts.Expression | null> {
    const acc = this.accessorOf(m);
    if (!acc) return this.valuesAt(m.expression, [keyOf(m), ...keys], seen);
    if (!acc.get || acc.get === 'unseen') return [null]; // a getter the gate cannot see into: unknown (its inputs are judged by provenance)
    const returns = this.returnsOf(acc.get);
    return returns?.length ? this.withoutNames(returns.flatMap((r) => this.valuesAt(r, keys, seen)), seen, 0) : [null];
  }

  /** What an instance of a class declared once holds at `keys`: a getter's returns, a field's initialiser and constructor writes. */
  private instanceValues(call: ts.NewExpression, keys: readonly string[], seen: Set<string>): Array<ts.Expression | null> {
    const cls = this.classValue(call.expression);
    if (!cls) return [null]; // a library class (`new URL(…)`): unknown; its inputs are judged by provenance
    const [k, ...rest] = keys;
    if (k === ANY) throw new Unresolvable(`\`${textOf(call)}\` is read at a key the gate cannot name`);
    const out: Array<ts.Expression | null> = [];
    for (const m of cls.members) {
      if (ts.isConstructorDeclaration(m) || !m.name || keyOfName(m.name) !== k) continue;
      if (ts.isGetAccessor(m)) out.push(...(this.returnsOf(m) ?? []).flatMap((r) => this.valuesAt(r, rest, seen)));
      else if (ts.isPropertyDeclaration(m) && m.initializer) out.push(...this.valuesAt(m.initializer, rest, seen));
    }
    const ctor = cls.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
    if (ctor) {
      const visit = (n: ts.Node): void => {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const c = chainBelow(n.left, (x) => x.kind === ts.SyntaxKind.ThisKeyword);
          if (c && c.length === 1 && c[0] === k) out.push(...this.valuesAt(n.right, rest, seen));
        }
        ts.forEachChild(n, visit);
      };
      visit(ctor);
      if (ctor.parameters.some((p) => ts.isParameterPropertyDeclaration(p, ctor) && keyOfName(p.name) === k)) out.push(null);
    }
    return out.length ? this.withoutNames(out, seen, 0) : [null];
  }

  /**
   * What a local object literal holds at key `k` (each value: an expression, and keys to read below it): the LAST member
   * that may set it decides. A spread of a literal (or of literal branches, `...(c ? { a } : {})`) that has no `k` sets
   * nothing; a spread of anything else is that thing's `k` — certainly set where its TYPE requires `k`, maybe otherwise,
   * and not at all where its type has no `k`. `maybe`: `k` may also be absent. null: never set.
   */
  private literalSets(e: ts.ObjectLiteralExpression, k: string): { values: Array<{ expr: ts.Expression; keys: readonly string[] }>; maybe: boolean } | null {
    type Sets = { values: Array<{ expr: ts.Expression; keys: readonly string[] }>; maybe: boolean };
    let found = null as Sets | null;
    for (const p of e.properties) {
      if (ts.isSpreadAssignment(p)) {
        const branches: ts.Expression[] = [];
        const collect = (x: ts.Expression): void => {
          const y = unwrap(x);
          if (ts.isConditionalExpression(y)) { collect(y.whenTrue); collect(y.whenFalse); } else branches.push(y);
        };
        collect(p.expression);
        const sets = branches.map((b): Sets | null => {
          if (ts.isObjectLiteralExpression(b)) return this.literalSets(b, k);
          // a spread of anything else is ITS `k` — certainly set when its type requires `k`, else maybe
          const prop = this.checker.getTypeAtLocation(b).getProperty(k);
          if (!prop) return null;
          return { values: [{ expr: b, keys: [k] }], maybe: !!(prop.flags & ts.SymbolFlags.Optional) };
        });
        if (sets.every((x) => x === null)) continue;
        const values = sets.flatMap((x) => x?.values ?? []);
        const maybe = sets.some((x) => x === null || x.maybe);
        const prev: Sets | null = found;
        found = maybe ? { values: [...(prev?.values ?? []), ...values], maybe: !prev || prev.maybe } : { values, maybe: false };
      } else if (p.name && keyOfName(p.name) === k) {
        if (ts.isPropertyAssignment(p)) found = { values: [{ expr: p.initializer, keys: [] }], maybe: false };
        else if (ts.isShorthandPropertyAssignment(p)) found = { values: [{ expr: p.name, keys: [] }], maybe: false };
        else throw new Unresolvable(`\`${textOf(e)}\` sets \`${k}\` with a method or accessor`);
      }
    }
    return found;
  }

  /** Every place `sym` is used as a value in `scope` — not where it is declared, and not in a type. */
  private referencesTo(sym: ts.Symbol, scope: ts.Node): ts.Identifier[] {
    const out: ts.Identifier[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && !isDeclaredName(n) && this.valueSymbol(n) === sym) out.push(n);
      ts.forEachChild(n, visit);
    };
    visit(scope);
    return out;
  }

  /** Uses of a NAME (or of `this`), whose writes the caller has already judged with the write model. */
  private usesIssues(refs: readonly ts.Expression[], fed: Fed, t: Trace, own: (n: ts.Expression) => boolean = () => false): string[] {
    return refs.flatMap((r) => (own(r) ? [] : this.useIssues(r, fed, t, true)));
  }

  /**
   * From a reference, up through member reads and value-passing wrappers (parentheses, casts, `await`, a `?:` branch,
   * `&&`/`||`/`??`, the comma's right side) to where the value is USED. `chain`: the keys read on the way; `member`: the
   * last member read (a method call's receiver is its object).
   */
  private useOf(ref: ts.Expression): {
    chain: string[]; top: ts.Expression; ctx: ts.Node; member: ts.PropertyAccessExpression | ts.ElementAccessExpression | null; plain: boolean;
    accessors: Array<{ member: ts.PropertyAccessExpression | ts.ElementAccessExpression; at: number }>;
  } {
    const chain: string[] = [];
    const accessors: Array<{ member: ts.PropertyAccessExpression | ts.ElementAccessExpression; at: number }> = [];
    let member: ts.PropertyAccessExpression | ts.ElementAccessExpression | null = null;
    let cur: ts.Expression = ref;
    let plain = true; // no `?:` branch, `&&`/`||`/`??`, comma or `await` on the way: the write model resolves this target's root
    for (;;) {
      const p = cur.parent;
      if (isMember(p) && p.expression === cur) {
        if (this.accessorOf(p)) accessors.push({ member: p, at: chain.length }); // `at`: the keys of its receiver
        chain.push(keyOf(p));
        member = p;
        cur = p;
        continue;
      }
      if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p)) {
        cur = p;
        continue;
      }
      if (ts.isAwaitExpression(p) || (ts.isConditionalExpression(p) && p.condition !== cur)
        || (ts.isBinaryExpression(p) && (LOGICAL.has(p.operatorToken.kind) || (p.operatorToken.kind === ts.SyntaxKind.CommaToken && p.right === cur)))) {
        plain = false;
        cur = p;
        continue;
      }
      return { chain, top: cur, ctx: p, member, plain, accessors };
    }
  }

  /**
   * One use of an object that holds what feeds (THE ALIAS INVARIANT, `nameIssues`). `named`: the reference is a name
   * (or `this`) whose writes the write model already judged; otherwise — a literal now holding it, a call's result, an
   * assignment's value — a write through it is judged HERE.
   */
  private useIssues(ref: ts.Expression, fed: Fed, t: Trace, named = false): string[] {
    const { chain, top, ctx, member, plain, accessors } = this.useOf(ref);
    const where = `\`${textOf(top)}\` at line ${lineOf(top)}`;
    // an ACCESSOR on the way runs code with `this` = its receiver: a getter where it is read, a setter where it is
    // written (both, for `+=`) — followed into its one body like a method called on the receiver, or an opaque hand-off
    const ran = accessors.flatMap(({ member: m, at }) => {
      const rest = relate(chain.slice(0, at), fed);
      if (!rest) return [];
      const acc = this.accessorOf(m)!;
      const assigned = m === unwrap(top) && ts.isBinaryExpression(ctx) && isAssignmentOp(ctx.operatorToken.kind) && ctx.left === top;
      const halves = assigned ? (ctx.operatorToken.kind === ts.SyntaxKind.EqualsToken ? [acc.set] : [acc.get, acc.set]) : [acc.get];
      return halves.flatMap((h) => (!h ? [] : h === 'unseen' ? this.opaque(m, m.expression, `${where} runs an accessor the program holds no single body for`, t)
        : t.depth >= MAX_FOLLOW ? [`${where} runs an accessor more than ${MAX_FOLLOW} calls deep`] : this.thisIssuesIn(h, rest, intoCallee(t, h, m))));
    });
    return [...ran, ...this.plainUseIssues(fed, t, named, { chain, top, ctx, member, plain })];
  }

  private plainUseIssues(fed: Fed, t: Trace, named: boolean,
    { chain, top, ctx, member, plain }: { chain: string[]; top: ts.Expression; ctx: ts.Node; member: ts.PropertyAccessExpression | ts.ElementAccessExpression | null; plain: boolean }): string[] {
    const where = `\`${textOf(top)}\` at line ${lineOf(top)}`;
    const written = (ts.isBinaryExpression(ctx) && isAssignmentOp(ctx.operatorToken.kind) && ctx.left === top) || ts.isDeleteExpression(ctx)
      || ((ts.isPrefixUnaryExpression(ctx) || ts.isPostfixUnaryExpression(ctx)) && (ctx.operator === ts.SyntaxKind.PlusPlusToken || ctx.operator === ts.SyntaxKind.MinusMinusToken));
    // waived ONLY where the write model positively covered this exact target: a name's own, plainly rooted write (8G1-B3)
    if (written) return (named && plain) || !affects(chain, fed) ? [] : [`${where} is written — it changes what feeds the request`];
    if (ts.isCallExpression(ctx) && ctx.expression === top) {
      // a call: judged on its RECEIVER, the object the method runs on
      if (!member) return relate([], fed) ? escapes(t, [`${where} is called — it may change what is sent`]) : [];
      if (this.primitive(member.expression)) return [];
      const rest = relate(chain.slice(0, -1), fed);
      return rest ? this.receiverIssues(ctx, member.expression, rest, t, where) : [];
    }
    if (this.primitive(top)) return [];
    const rest = relate(chain, fed);
    return rest ? this.contextIssues(top, ctx, rest, t, where) : [];
  }

  /** What is done with an object that holds (part of) what feeds, at `top` — see THE ALIAS INVARIANT on `nameIssues`. */
  private contextIssues(top: ts.Expression, ctx: ts.Node, rest: Fed, t: Trace, where: string): string[] {
    const escape = (how: string): string[] => escapes(t, [`${where} ${how} — the object may be changed there`]);
    // a read that cannot hand the object on: a test, a comparison, arithmetic or a string conversion, a key
    if (ts.isPrefixUnaryExpression(ctx) || ts.isTypeOfExpression(ctx) || ts.isVoidExpression(ctx) || ts.isExpressionStatement(ctx)
      || (ts.isBinaryExpression(ctx) && (!isAssignmentOp(ctx.operatorToken.kind) || (!VALUE_REPLACING.has(ctx.operatorToken.kind) && ctx.right === top)))
      || ((ts.isIfStatement(ctx) || ts.isWhileStatement(ctx) || ts.isDoStatement(ctx) || ts.isSwitchStatement(ctx) || ts.isForInStatement(ctx)) && ctx.expression === top)
      || (ts.isForStatement(ctx) && ctx.condition === top) || (ts.isConditionalExpression(ctx) && ctx.condition === top) || ts.isCaseClause(ctx)
      || (ts.isElementAccessExpression(ctx) && ctx.argumentExpression === top)
      || (ts.isTemplateSpan(ctx) && !ts.isTaggedTemplateExpression(ctx.parent.parent))) return [];
    // ANOTHER NAME for it — followed, and judged the same way
    if (ts.isVariableDeclaration(ctx) && ctx.initializer === top) return this.bindingIssues(ctx.name, rest, t);
    // a DEFAULT: the name it defaults binds it (8G1-B4) — in a function called right here, what it returns comes back here
    if (ts.isBindingElement(ctx) && ctx.initializer === top) return this.bindingIssues(ctx.name, rest, t);
    if (ts.isParameter(ctx) && ctx.initializer === top) {
      const fn = ctx.parent;
      let callee: ts.Node = fn;
      while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent;
      const iife = ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : undefined;
      return this.bindingIssues(ctx.name, rest, iife ? intoCallee(t, fn, iife) : intoCallee(t));
    }
    if (ts.isBinaryExpression(ctx) && VALUE_REPLACING.has(ctx.operatorToken.kind) && ctx.right === top) {
      return [...this.targetIssues(ctx.left, top, rest, t, where), ...this.useIssues(ctx, rest, t)]; // and the assignment's own value
    }
    if (ts.isForOfStatement(ctx) && ctx.expression === top) {
      const each = step(ANY, rest);
      if (!each || (!each.whole && !each.keys.length)) return []; // its elements are the fed leaves: primitives
      return ts.isVariableDeclarationList(ctx.initializer) ? ctx.initializer.declarations.flatMap((d) => this.bindingIssues(d.name, each, t))
        : this.targetIssues(ctx.initializer, top, each, t, where);
    }
    // held by a literal: the literal is followed as the container it now is
    if (ts.isPropertyAssignment(ctx) && ctx.initializer === top) return this.useIssues(ctx.parent, holding([keyOfName(ctx.name)], rest), t);
    if (ts.isShorthandPropertyAssignment(ctx)) return this.useIssues(ctx.parent, holding([ctx.name.text], rest), t);
    if (ts.isArrayLiteralExpression(ctx)) {
      const i = ctx.elements.indexOf(top);
      return this.useIssues(ctx, holding([ctx.elements.slice(0, i).some((x) => ts.isSpreadElement(x)) ? ANY : String(i)], rest), t);
    }
    // a shallow COPY: harmless when it copies only the fed leaves (primitives); deeper, the copy shares the objects
    // below, so the literal it is spread into is followed as another container of them
    if (ts.isSpreadAssignment(ctx) || ts.isSpreadElement(ctx)) {
      if (isLeafCopy(rest)) return [];
      if (rest.whole) return escape('is spread into a copy that still shares what is sent');
      if (ts.isSpreadAssignment(ctx)) return this.useIssues(ctx.parent, rest, t);
      if (ts.isArrayLiteralExpression(ctx.parent)) return this.useIssues(ctx.parent, { ...rest, keys: rest.keys.map((k, i) => (i === 0 ? ANY : k)) }, t);
      return escape('is spread into the arguments of a call');
    }
    // handed to a function: followed into its body
    if ((ts.isCallExpression(ctx) || ts.isNewExpression(ctx)) && ctx.arguments?.some((a) => a === top)) return this.argumentIssues(ctx, ctx.arguments.indexOf(top), top, rest, t, where);
    // A RETURN from the function the request is made in ends that invocation: whatever the caller then does with the
    // object, it cannot change a request this invocation has already sent. A return from anywhere else (a closure, a
    // callback, a followed callee) hands it back INTO this module, so it fails closed.
    if (ts.isReturnStatement(ctx) || (ts.isArrowFunction(ctx) && ctx.body === top)) {
      const fn = ts.isArrowFunction(ctx) ? ctx : nearestFunction(ctx);
      if (fn && fn === t.home) return [];
      // a callee that was followed returns it to the call it was followed from: the walk continues there
      if (fn && t.back && fn === t.back.fn) return this.useIssues(t.back.call, rest, t.back.trace);
      return escape('is returned to code in this module');
    }
    if (ts.isYieldExpression(ctx) || ts.isThrowStatement(ctx)) return escape('is yielded or thrown');
    return escape(`is handed on (${ts.SyntaxKind[ctx.kind]})`);
  }

  /** Each name a binding (a declaration's name, a parameter) gives an object that holds what feeds — followed. */
  private bindingIssues(name: ts.BindingName, fed: Fed, t: Trace): string[] {
    return this.patternTargets(name).flatMap(({ id, keys, rest }) => {
      const f = relate(keys, fed);
      if (!f || (rest && isLeafCopy(f))) return []; // off what feeds, or a `...rest` copy of the fed leaves
      return this.aliasIssues(id, rest ? { ...f, keys: f.keys.map((k, i) => (i === 0 ? ANY : k)) } : f, t);
    });
  }

  /** Each name a binding pattern binds, with the keys it reads below the bound value (`rest`: a `...name` copy). */
  private patternTargets(name: ts.BindingName, prefix: readonly string[] = []): Array<{ id: ts.Identifier; keys: readonly string[]; rest: boolean }> {
    if (ts.isIdentifier(name)) return [{ id: name, keys: prefix, rest: false }];
    return name.elements.flatMap((el, i): Array<{ id: ts.Identifier; keys: readonly string[]; rest: boolean }> => {
      if (ts.isOmittedExpression(el)) return [];
      if (el.dotDotDotToken) return ts.isIdentifier(el.name) ? [{ id: el.name, keys: prefix, rest: true }] : this.patternTargets(el.name, [...prefix, ANY]);
      return this.patternTargets(el.name, [...prefix, ts.isArrayBindingPattern(name) ? String(i) : keyOfName(el.propertyName ?? el.name)]);
    });
  }

  /** The targets of an assignment (or a for-of head without a declaration) that take an object holding what feeds. */
  private targetIssues(target: ts.Expression, value: ts.Expression, fed: Fed, t: Trace, where: string, prefix: readonly string[] = [], copy = false): string[] {
    const here = relate(prefix, fed);
    if (!here || (copy && isLeafCopy(here))) return [];
    const x = unwrap(target);
    if (ts.isIdentifier(x)) return this.aliasIssues(x, copy ? { ...here, keys: here.keys.map((k, i) => (i === 0 ? ANY : k)) } : here, t);
    if (ts.isArrayLiteralExpression(x)) {
      return x.elements.flatMap((el, i) => (ts.isOmittedExpression(el) ? []
        : ts.isSpreadElement(el) ? this.targetIssues(el.expression, value, fed, t, where, prefix, true) : this.targetIssues(el, value, fed, t, where, [...prefix, String(i)])));
    }
    if (ts.isObjectLiteralExpression(x)) {
      return x.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? this.targetIssues(p.initializer, value, fed, t, where, [...prefix, keyOfName(p.name)])
        : ts.isShorthandPropertyAssignment(p) ? this.targetIssues(p.name, value, fed, t, where, [...prefix, p.name.text])
          : ts.isSpreadAssignment(p) ? this.targetIssues(p.expression, value, fed, t, where, prefix, true) : []));
    }
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken) return this.targetIssues(x.left, value, fed, t, where, prefix, copy); // a default
    if (isMember(x)) {
      let site: ts.Node = x;
      while (site.parent && !(ts.isBinaryExpression(site) && isAssignmentOp(site.operatorToken.kind)) && !ts.isForOfStatement(site) && !ts.isStatement(site)) site = site.parent;
      return this.storeIssues(x.expression, [keyOf(x)], value, here, t, where, site);
    }
    return escapes(t, [`${where} is stored into \`${textOf(x)}\` — the gate cannot follow it there`]);
  }

  /**
   * The object (or a part holding what feeds) is STORED into a container — a property of another object, or a collection
   * (`list.push(x)`, `map.set(k, x)`). The container is followed with what it holds as SLOTS, so a write back through it
   * here is seen. Unless the container is a local object created here and fully in view, other code reads it later (a
   * field or collection on `this`, a parameter's object): that is an OPAQUE hand-off (`opaque`) — reviewed or failed.
   */
  private storeIssues(container: ts.Expression, keys: readonly string[], value: ts.Expression, rest: Fed, t: Trace, where: string, site: ts.Node): string[] {
    const path: string[] = [...keys];
    let root = unwrap(container);
    while (isMember(root)) { path.unshift(keyOf(root)); root = unwrap(root.expression); }
    const held = holding(path, rest);
    const follow = root.kind === ts.SyntaxKind.ThisKeyword ? this.thisIssues(root, held, t)
      : ts.isIdentifier(root) ? this.aliasIssues(root, held, t) : escapes(t, [`${where} is stored into \`${textOf(container)}\` — the gate cannot follow it there`]);
    return [...follow, ...(ts.isIdentifier(root) && this.inView(root) ? [] : this.opaque(site, value, `${where} is stored into \`${textOf(container)}\`, which other code reads`, t))];
  }

  /** A local name whose every value is an object it creates (a literal, `new`): nothing outside the function holds it. */
  private inView(id: ts.Identifier): boolean {
    const sym = this.valueSymbol(id);
    const decl = sym?.valueDeclaration;
    if (!sym || !isTracked(decl) || !ts.isVariableDeclaration(decl)) return false;
    const values = [...this.originsOf(decl).map((o) => (o.keys.length ? null : o.expr)), ...this.writesTo(sym, scopeOf(decl)).map((w) => w.value ?? null)];
    return values.length > 0 && values.every((v) => !!v && [ts.isObjectLiteralExpression, ts.isArrayLiteralExpression, ts.isNewExpression].some((is) => is(unwrap(v))));
  }

  /** The reviewed hand-offs this scan matched, per FILE (`entry#file`) — an entry that matches nothing is stale (checked in `run`). */
  readonly usedHandoffs = new Set<string>();
  handoffKey(h: AzureReviewedHandoff, sf: ts.SourceFile): string {
    return `${this.handoffs.indexOf(h)}#${resolve(sf.fileName)}`;
  }
  private readonly occurrences = new Map<string, ts.Node[]>();

  /**
   * THE ONE-PLACE RULE (round 8G3): the places in `sf` a reviewed hand-off names — a call or assignment written exactly
   * as `site`, in the function `method`, handing an expression written as `handed` whose every name RESOLVES as
   * `handedIs` says (a same-spelled shadowing local, or an inner callback's parameter, is a different object). An entry
   * holds only where this is exactly ONE place: none is stale, two or more ambiguous — never matched by spelling alone.
   */
  handoffOccurrences(h: AzureReviewedHandoff, sf: ts.SourceFile): ts.Node[] {
    const key = this.handoffKey(h, sf);
    const hit = this.occurrences.get(key);
    if (hit) return hit;
    const out: ts.Node[] = [];
    if (this.moduleOf(sf.fileName) === h.module) {
      const visit = (n: ts.Node): void => {
        if ((ts.isCallExpression(n) || ts.isNewExpression(n) || (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)))
          && textOf(n) === h.site && scanNameOf(n) === h.method) {
          let handed: ts.Expression | undefined;
          const find = (x: ts.Node): void => {
            if (!handed && ts.isExpression(x) && textOf(x) === h.handed) handed = x;
            if (!handed) ts.forEachChild(x, find);
          };
          ts.forEachChild(n, find);
          if (handed && this.handedResolves(handed, h)) out.push(n);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    this.occurrences.set(key, out);
    return out;
  }

  /** Does every name in a handed expression resolve as the entry says (a parameter of / a local in `of`, or a field of `this`)? */
  private handedResolves(handed: ts.Expression, h: AzureReviewedHandoff): boolean {
    const owner = (fn: ts.Node | undefined): string => {
      if (!fn) return '<top level>';
      let cls = '';
      for (let q: ts.Node | undefined = fn.parent; q; q = q.parent) if (ts.isClassLike(q) && q.name) { cls = q.name.text; break; }
      const direct = symbolOf(fn, cls, '\u0000');
      if (direct !== '\u0000') return direct;
      const holder = fn.parent; // `const f = () => …`, `f = () => …` as a class field
      if ((ts.isVariableDeclaration(holder) || ts.isPropertyDeclaration(holder)) && holder.initializer === fn) {
        const named = symbolOf(holder, cls, '\u0000');
        if (named !== '\u0000') return named;
      }
      return '<an anonymous function>'; // an inline callback: never the function an entry names
    };
    const names: ts.Identifier[] = [];
    let usesThis = false;
    const visit = (x: ts.Node): void => {
      if (x.kind === ts.SyntaxKind.ThisKeyword) usesThis = true;
      if (ts.isIdentifier(x) && !isDeclaredName(x) && !(ts.isPropertyAssignment(x.parent) && x.parent.name === x)) names.push(x);
      ts.forEachChild(x, visit);
    };
    visit(handed);
    if (h.handedIs.kind === 'this-field') return usesThis && !names.length;
    return !usesThis && names.length > 0 && names.every((id) => {
      const decl = this.valueSymbol(id)?.valueDeclaration;
      if (!decl || !isTracked(decl)) return false;
      const param = this.parameterOf(decl);
      if (h.handedIs.kind === 'parameter') return !!param && owner(param.parent) === h.handedIs.of;
      return !param && owner(nearestFunction(decl)) === h.handedIs.of;
    });
  }

  /**
   * THE REVIEWED HAND-OFF RULE (round 8G2, owner decision; replaces the round-4B "placeholder" boundary, which G2-B1
   * falsified): an object holding what feeds, handed to code the gate cannot resolve to ONE body — a callee known only
   * by its type, a library call not on the reviewed list, a field or collection other code reads — FAILS CLOSED, unless
   * that exact place (module, function, call or assignment, expression handed) is on the reviewed list
   * (`AZURE_REVIEWED_HANDOFFS`), whose reason says what the gate does not prove there.
   */
  private opaque(site: ts.Node, handed: ts.Expression, what: string, t: Trace): string[] {
    if (t.writesOnly) return [];
    const sf = site.getSourceFile();
    const method = scanNameOf(site);
    // an entry excuses THE one place it is bound to (THE ONE-PLACE RULE), handing a name that resolves as it says — not a same-spelled one
    const entry = this.handoffs.find((h) => {
      const at = this.handoffOccurrences(h, sf);
      return at.length === 1 && at[0] === site && h.handed === textOf(handed) && this.handedResolves(handed, h);
    });
    if (entry) {
      this.usedHandoffs.add(this.handoffKey(entry, sf));
      return [];
    }
    return [`${what} — code the gate cannot resolve to one body may change it, and \`${textOf(site)}\` in ${method} is not a reviewed hand-off`];
  }

  /**
   * THE ONE-BODY RULE (round 8G2, G2-B1): a call is followed into a body only when the program holds exactly ONE body the
   * callee's VALUE can be — the function or method it names (overloads with one implementation), a `const` holding a
   * function, a `readonly` class field initialised to one and assigned nowhere else, a class's constructor. A callee
   * known only by its TYPE — an interface member, a callback parameter, a mutable field — has no such body: its type
   * says what may be called, not what will be (a field typed like a harmless callback can hold one that writes).
   * Boundary: a method is resolved on the declared type of its receiver — a subclass overriding it is not seen.
   */
  private calleeBody(call: ts.CallExpression | ts.NewExpression): ts.FunctionLikeDeclaration | 'nothing-binds' | null {
    if (ts.isNewExpression(call)) {
      const id = unwrap(call.expression);
      let sym = ts.isIdentifier(id) ? this.valueSymbol(id) : undefined;
      if (sym && sym.flags & ts.SymbolFlags.Alias) sym = this.checker.getAliasedSymbol(sym);
      const cls = sym?.declarations?.length === 1 && ts.isClassDeclaration(sym.declarations[0]) ? sym.declarations[0] : undefined;
      if (!cls || cls.getSourceFile().isDeclarationFile) return null;
      const ctor = cls.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
      return ctor ?? (cls.heritageClauses?.length ? null : 'nothing-binds');
    }
    return this.functionValue(call.expression, 0);
  }

  /** The one class an expression's value can be (a class declared once in the program, an imported one, a `const` alias), or null. */
  private classValue(e: ts.Expression): ts.ClassLikeDeclaration | null {
    const x = unwrap(e);
    if (ts.isClassExpression(x)) return x;
    let sym = ts.isIdentifier(x) ? this.valueSymbol(x) : undefined;
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = this.checker.getAliasedSymbol(sym);
    const decls = sym?.declarations ?? [];
    if (decls.length !== 1 || decls[0].getSourceFile().isDeclarationFile) return null;
    const d = decls[0];
    if (ts.isClassDeclaration(d)) return d;
    return ts.isVariableDeclaration(d) && isConstVar(d) && d.initializer ? this.classValue(d.initializer) : null;
  }

  /** The one function an expression's value can be (see THE ONE-BODY RULE), or null. */
  private functionValue(e: ts.Expression, depth: number): ts.FunctionLikeDeclaration | null {
    const x = unwrap(e);
    if (depth > 8) return null;
    if (ts.isArrowFunction(x) || ts.isFunctionExpression(x)) return x;
    let sym = ts.isIdentifier(x) ? this.valueSymbol(x) : ts.isPropertyAccessExpression(x) ? this.checker.getSymbolAtLocation(x.name) : undefined;
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = this.checker.getAliasedSymbol(sym);
    const decls = sym?.declarations ?? [];
    if (!decls.length || decls.some((d) => d.getSourceFile().isDeclarationFile)) return null;
    if (decls.every((d) => ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d))) {
      const bodies = decls.filter((d) => !!(d as ts.FunctionDeclaration | ts.MethodDeclaration).body) as Array<ts.FunctionDeclaration | ts.MethodDeclaration>;
      return bodies.length === 1 ? bodies[0] : null;
    }
    if (decls.length !== 1) return null;
    const d = decls[0];
    if (ts.isVariableDeclaration(d) && isConstVar(d) && d.initializer) return this.functionValue(d.initializer, depth + 1);
    if (ts.isPropertyDeclaration(d) && d.initializer && ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Readonly && ts.isClassLike(d.parent)) {
      const name = d.name.getText();
      let assigned = false;
      const visit = (n: ts.Node): void => {
        assigned ||= ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind) && ts.isPropertyAccessExpression(unwrap(n.left))
          && (unwrap(n.left) as ts.PropertyAccessExpression).name.text === name;
        if (!assigned) ts.forEachChild(n, visit);
      };
      visit(d.parent);
      return assigned ? null : this.functionValue(d.initializer, depth + 1);
    }
    return null;
  }

  /** Is the callee's VALUE a standard-library function (so its reviewed key applies)? Its type alone does not say so. */
  private libraryKey(call: ts.CallExpression | ts.NewExpression): string | null {
    const x = unwrap(call.expression);
    let sym = ts.isIdentifier(x) ? this.valueSymbol(x) : ts.isPropertyAccessExpression(x) ? this.checker.getSymbolAtLocation(x.name) : undefined;
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = this.checker.getAliasedSymbol(sym);
    const decls = sym?.declarations ?? [];
    if (!decls.length || !decls.every((d) => this.program.isSourceFileDefaultLibrary(d.getSourceFile()))) return null;
    const decl = this.checker.getResolvedSignature(call)?.declaration;
    return decl && !ts.isJSDocSignature(decl) ? this.libKey(decl) : null;
  }

  /** ANOTHER NAME for an object that holds what feeds (an alias, a container, a callee's parameter): writes and uses. */
  private aliasIssues(id: ts.Identifier, fed: Fed, t: Trace): string[] {
    const sym = this.valueSymbol(id);
    const decl = sym?.valueDeclaration;
    if (!sym || !isTracked(decl)) return escapes(t, [`\`${id.text}\` at line ${lineOf(id)} takes the object under a name the gate cannot follow`]);
    const key = `alias|${this.idOf(sym)}|${fedText(fed)}`;
    if (t.seen.has(key)) return [];
    t.seen.add(key);
    if (t.depth >= MAX_FOLLOW) return [`\`${id.text}\` at line ${lineOf(id)} is more than ${MAX_FOLLOW} names deep to follow`];
    const scope = scopeOf(decl);
    const isSym = (x: ts.Expression) => ts.isIdentifier(x) && this.valueSymbol(x) === sym;
    const writes = this.writesIn(scope, (x) => {
      const c = chainBelow(x, isSym);
      return c !== null && affects(c, fed);
    }, (x) => isSym(unwrap(x)));
    return [
      // re-pointing the other name itself (`alias = other`) changes nothing it pointed at
      ...writes.filter((w) => !w.value).map((w) => `${w.what}, through \`${id.text}\` (another name for the object)`),
      ...this.usesIssues(this.referencesTo(sym, scope), fed, deeper(t)),
    ];
  }

  /** A function's body, when the program has it (not a declaration, an interface member or a declaration file). */
  private bodyOf(decl: ts.Declaration): ts.Node | undefined {
    const body = ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl) || ts.isConstructorDeclaration(decl) || ts.isArrowFunction(decl)
      || ts.isFunctionExpression(decl) ? decl.body : undefined;
    return body && !decl.getSourceFile().isDeclarationFile ? body : undefined;
  }

  /**
   * An object holding what feeds, handed to a function: a reviewed library function (ARG_*), the ONE body the callee can
   * be (THE ONE-BODY RULE) — followed, the matching parameter judged like any other name — or an opaque hand-off.
   */
  private argumentIssues(call: ts.CallExpression | ts.NewExpression, index: number, top: ts.Expression, rest: Fed, t: Trace, where: string): string[] {
    const handed = (why: string): string[] => escapes(t, [`${where} is handed to \`${textOf(call.expression)}\`, ${why} — the object may be changed there`]);
    const key = this.libraryKey(call);
    if (key) {
      if (ARG_READS.has(key)) return [];
      if (ARG0_WRITERS.has(key) && index === 0) return [`${where} is written by \`${textOf(call.expression)}\` — it changes what feeds the request`];
      const out = this.libraryForward(call, key, index, rest);
      if (out !== undefined) return out ? this.useIssues(call, out, t) : [];
      const callee = unwrap(call.expression);
      const slots = ARG_KEEPS.get(key);
      if (slots && ts.isCallExpression(call) && isMember(callee)) return this.storeIssues(callee.expression, [slots[Math.min(index, slots.length - 1)]], top, rest, t, where, call);
      return this.opaque(call, top, `${where} is handed to \`${textOf(call.expression)}\`, a library call not on the reviewed list`, t);
    }
    const decl = this.calleeBody(call);
    if (decl === 'nothing-binds') return [];
    const body = decl ? this.bodyOf(decl) : undefined;
    if (!decl || !body) return this.opaque(call, top, `${where} is handed to \`${textOf(call.expression)}\`, which the program holds no single body for`, t);
    if ((call.arguments ?? []).slice(0, index).some((a) => ts.isSpreadElement(a))) return handed('after a spread, so its parameter cannot be named');
    if (t.depth >= MAX_FOLLOW) return handed(`more than ${MAX_FOLLOW} calls deep`);
    const params = decl.parameters;
    const last = params[params.length - 1];
    const param = params[index] ?? (last?.dotDotDotToken ? last : undefined);
    if (!param) {
      let readsArguments = false;
      const visit = (n: ts.Node): void => {
        readsArguments ||= ts.isIdentifier(n) && n.text === 'arguments';
        if (!readsArguments) ts.forEachChild(n, visit);
      };
      visit(body);
      return readsArguments ? handed('which reads `arguments`') : [];
    }
    if (param.dotDotDotToken) return handed('which gathers it into a rest parameter');
    if (ts.isParameterPropertyDeclaration(param, param.parent)) return handed('which keeps it as a field');
    return this.bindingIssues(param.name, rest, intoCallee(t, decl, call));
  }

  /**
   * A method called ON an object that holds what feeds: a reviewed library method (RECV_*), the ONE body the method can
   * be (THE ONE-BODY RULE) — followed, its `this` judged like any other name — or an opaque hand-off.
   */
  private receiverIssues(call: ts.CallExpression, receiver: ts.Expression, rest: Fed, t: Trace, where: string): string[] {
    const key = this.libraryKey(call);
    if (key) {
      if (RECV_READS.has(key) || (RECV_SLOTS.has(key) && rest.slots >= 1) || RECV_REMOVES.has(key)) return [];
      if (RECV_EXPOSES.has(key)) return this.exposedIssues(call, key, rest, t, where);
      if (RECV_SLOTS.has(key)) {
        // an INSERTION into a collection something is read out of. A local collection's values are resolved into the
        // route, so a value put in is a write the route would not show: it fails. A field's values are placeholders
        // (a field is the class's), so there each value it puts in is judged as another origin of that read.
        let root = unwrap(receiver);
        while (isMember(root)) root = unwrap(root.expression);
        if (root.kind !== ts.SyntaxKind.ThisKeyword) return [`a method call ${where}(…) puts a new member into what feeds the request`];
        const isSet = /(Map|WeakMap)\.set$/.test(key);
        const inserted = isSet ? call.arguments.slice(1, 2) : /\.splice$/.test(key) ? call.arguments.slice(2) : /\.(sort|reverse)$/.test(key) ? [] : [...call.arguments];
        const each = step(isSet ? MAP_VALUE : ANY, rest);
        return each ? inserted.flatMap((a) => (ts.isSpreadElement(a) ? this.provenance(a.expression, holding([ANY], each), deeper(t)) : this.provenance(a, each, deeper(t)))) : [];
      }
      return escapes(t, [`a method call ${where}(…) may change the object`]);
    }
    const decl = this.calleeBody(call);
    if (!decl || decl === 'nothing-binds' || !this.bodyOf(decl)) return this.opaque(call, receiver, `a method call ${where}(…) runs code the program holds no single body for`, t);
    if (t.depth >= MAX_FOLLOW) return [`a method call ${where}(…) is more than ${MAX_FOLLOW} calls deep to follow`];
    return this.thisIssuesIn(decl, rest, intoCallee(t, decl, call));
  }

  /**
   * A library method that hands the ELEMENTS of an object holding what feeds onward: nothing to follow when the elements
   * are the fed leaves themselves (primitives); otherwise its inline callback is followed (element, index, array) and so
   * is its result where that is an element or an array of them. Anything else fails closed.
   */
  private exposedIssues(call: ts.CallExpression, key: string, rest: Fed, t: Trace, where: string): string[] {
    const each = step(slotOf(key), rest);
    if (!each || (!each.whole && !each.keys.length)) return [];
    if (!ELEMENT_CALLBACKS.has(key) && !RESULT_ELEMENT.has(key) && !RESULT_ELEMENTS.has(key)) {
      return escapes(t, [`a method call ${where}(…) hands its elements to code the gate does not follow`]);
    }
    const issues: string[] = [];
    if (ELEMENT_CALLBACKS.has(key)) {
      const fn = call.arguments[0] ? unwrap(call.arguments[0]) : undefined;
      if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || call.arguments.length > 1) {
        issues.push(...escapes(t, [`a method call ${where}(…) hands its elements to a callback that is not written inline`]));
      } else {
        const [element, , array] = fn.parameters;
        if (element) issues.push(...this.bindingIssues(element.name, each, intoCallee(t)));
        if (array) issues.push(...this.bindingIssues(array.name, rest, intoCallee(t)));
      }
    }
    if (RESULT_ELEMENT.has(key)) issues.push(...this.useIssues(call, each, t));
    if (RESULT_ELEMENTS.has(key)) issues.push(...this.useIssues(call, holding([ANY], each), t));
    return issues;
  }

  /** `Interface.member` (`()` for a call signature), or a function's name, for a standard-library declaration; else null. */
  private libKey(decl: ts.Declaration): string | null {
    if (!this.program.isSourceFileDefaultLibrary(decl.getSourceFile())) return null;
    if (ts.isFunctionDeclaration(decl)) {
      const ns = ts.isModuleBlock(decl.parent) ? decl.parent.parent.name.getText() : null; // `Reflect.get`
      return decl.name ? (ns ? `${ns}.${decl.name.text}` : decl.name.text) : null;
    }
    const owner = decl.parent;
    const name = (decl as ts.NamedDeclaration).name;
    return ts.isInterfaceDeclaration(owner) ? `${owner.name.text}.${name ? name.getText() : '()'}` : null;
  }

  private isArmFetchOptions(id: ts.Identifier): boolean {
    return ts.isCallExpression(id.parent) && id.parent.arguments[2] === id && this.checker.getResolvedSignature(id.parent)?.declaration === this.armFetchDecl;
  }

  private evalString(input: ts.Expression, env: Env, mode: 'whole' | 'span', depth = 0): Alt[] {
    if (depth > 16) throw new Unresolvable('the URL expression nests too deeply to follow');
    const e = unwrap(input);
    if (ts.isStringLiteralLike(e)) return [{ text: e.text, env }];
    if (ts.isTemplateExpression(e)) {
      let alts: Alt[] = [{ text: e.head.text, env }];
      for (const span of e.templateSpans) {
        alts = alts.flatMap((a) => this.evalString(span.expression, a.env, 'span', depth + 1)
          .map((b) => ({ text: a.text + b.text + span.literal.text, env: b.env })));
      }
      return alts;
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return this.evalString(e.left, env, mode, depth + 1)
        .flatMap((a) => this.evalString(e.right, a.env, mode, depth + 1).map((b) => ({ text: a.text + b.text, env: b.env })));
    }
    if (ts.isConditionalExpression(e)) {
      // ONE answer per condition, shared by every place it appears (URL and verb): `a ? 'POST' : 'GET'` beside
      // `${a ? '/start' : ''}` yields two operations, not four.
      const key = textOf(e.condition);
      const known = env.get(key);
      return (known === undefined ? [true, false] : [known]).flatMap((branch) =>
        this.evalString(branch ? e.whenTrue : e.whenFalse, new Map(env).set(key, branch), mode, depth + 1));
    }
    if (this.isContinuation(e)) {
      if (mode === 'span') throw new Unresolvable('a continuation link spliced into a larger URL');
      return [{ text: NEXT_LINK, env }];
    }
    if (ts.isIdentifier(e)) return this.identifierAlts(e, env, mode, depth);
    if (mode === 'span') {
      if (ts.isPropertyAccessExpression(e)) return this.propertyAlts(e, env, depth);
      if (ts.isElementAccessExpression(e)) {
        // `parts[0]`: the array it is read from must be unchanged (R4-B2 sweep: `const p2 = parts; p2[0] = …`), and the
        // element is resolved like any read — a placeholder named after the array when it comes from outside
        const changed = this.provenance(e, LEAF, this.trace());
        if (changed.length) throw new UnmodeledWrite(`\`${textOf(e)}\` feeds the request, but what it is read from can be changed: ${[...new Set(changed)].join('; ')}`);
        const base = unwrap(e.expression);
        const name = ts.isIdentifier(base) ? base.text : keyOf(e);
        return this.memberValues(e, []).flatMap((v) => (v ? this.evalString(v, env, 'span', depth + 1) : [{ text: `{${name}}`, env }]));
      }
      if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && ['encodeURIComponent', 'String'].includes(e.expression.text) && e.arguments.length === 1) {
        return this.evalString(e.arguments[0], env, 'span', depth + 1);
      }
      throw new Unresolvable(`\`${textOf(e)}\` inside the URL is not a value the gate models`);
    }
    throw new Unresolvable(`\`${textOf(e)}\` cannot be resolved to a route template`);
  }

  /** The verb of an `armFetch` call, read from its options object (absent → GET). Throws `Unresolvable`. */
  private verbSourceOfOptions(init: ts.Expression | undefined): VerbSource {
    if (!init) return { fixed: 'GET' };
    let e = unwrap(init);
    if (ts.isIdentifier(e)) {
      const sym = this.valueSymbol(e);
      const decl = sym?.valueDeclaration;
      if (!sym || !decl || !isConstVar(decl) || !decl.initializer) throw new Unresolvable(`request options \`${e.text}\` cannot be followed to a literal`);
      const issues = this.objectIssues(sym, (n) => ts.isIdentifier(n) && this.isArmFetchOptions(n));
      if (issues.length) throw new UnmodeledWrite(`request options \`${e.text}\` are changed before they are sent: ${issues.join('; ')}`);
      e = unwrap(decl.initializer);
    }
    if (!ts.isObjectLiteralExpression(e)) throw new Unresolvable('request options are not an object literal');
    if (e.properties.some((p) => ts.isSpreadAssignment(p))) throw new Unresolvable('request options spread another object, which may carry a method');
    const m = e.properties.find((p) => p.name && p.name.getText() === 'method');
    if (!m) return { fixed: 'GET' };
    const value = ts.isPropertyAssignment(m) ? m.initializer : ts.isShorthandPropertyAssignment(m) ? m.name : null;
    if (!value) throw new Unresolvable('the request method is not a plain property');
    return { expr: value };
  }

  private evalVerb(src: VerbSource, env: Env): Alt[] {
    return 'fixed' in src ? [{ text: src.fixed, env }]
      : this.evalString(src.expr, env, 'whole').map((a) => ({ text: a.text.toUpperCase(), env: a.env }));
  }

  /** Resolve a raw call to its operations (`VERB route` + api-version). Throws `Unresolvable`. */
  private rawOperations(url: ts.Expression, kind: AzureCallWrapper['urlKind'], verbOf: (env: Env) => Alt[]): Array<{ call: string; apiVersion: string | null }> {
    const out = new Map<string, { call: string; apiVersion: string | null }>();
    for (const a of this.evalString(url, new Map(), 'whole')) {
      for (const v of verbOf(a.env)) {
        let route: string;
        let apiVersion: string | null = null;
        if (a.text === NEXT_LINK) route = '<nextLink>';
        else {
          if (a.text.includes(NEXT_LINK)) throw new Unresolvable('a continuation link spliced into a larger URL');
          let rest = a.text;
          if (kind === 'absolute') {
            if (!rest.startsWith(ARM_ORIGIN)) throw new Unresolvable(`\`${a.text}\` does not start with ${ARM_ORIGIN}`);
            rest = rest.slice(ARM_ORIGIN.length);
          }
          if (!rest.startsWith('/') && !rest.startsWith('{')) throw new Unresolvable(`\`${a.text}\` is not an ARM path`);
          const q = rest.indexOf('?');
          route = q < 0 ? rest : rest.slice(0, q);
          apiVersion = q < 0 ? null : (/(?:^|&)api-version=([^&]*)/.exec(rest.slice(q + 1))?.[1] ?? null);
        }
        const call = `${v.text} ${route}`;
        out.set(`${call}|${apiVersion}`, { call, apiVersion });
      }
    }
    return [...out.values()];
  }

  // ── the scan ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Does the file bind anything from an ARM package or `armFetch` (the importer rule, a)? Returns the offending specifiers. */
  importsOf(sf: ts.SourceFile): string[] {
    const found: string[] = [];
    const resolvesToArmFetch = (spec: string): boolean => {
      const r = ts.resolveModuleName(spec, sf.fileName, this.program.getCompilerOptions(), ts.sys).resolvedModule;
      return !!r && resolve(r.resolvedFileName) === resolve(ARM_FETCH_FILE);
    };
    const visit = (n: ts.Node): void => {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
        const spec = n.moduleSpecifier.text;
        const typeOnly = ts.isImportDeclaration(n)
          ? !!n.importClause?.isTypeOnly || (!!n.importClause && !n.importClause.name && !!n.importClause.namedBindings
            && ts.isNamedImports(n.importClause.namedBindings) && n.importClause.namedBindings.elements.every((el) => el.isTypeOnly))
          : n.isTypeOnly;
        if (ARM_PACKAGE_NAME.test(spec) && !typeOnly) found.push(spec);
        if (!typeOnly && resolvesToArmFetch(spec)) {
          const clause = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause;
          const bindsArmFetch = !clause || ts.isNamespaceImport(clause) || ts.isNamespaceExport(clause)
            || clause.elements.some((el) => (el.propertyName ?? el.name).text === 'armFetch');
          if (bindsArmFetch) found.push(`${spec} (armFetch)`);
        }
      }
      if (ts.isCallExpression(n) && n.arguments.length > 0 && ts.isStringLiteralLike(n.arguments[0])
        && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) {
        const spec = n.arguments[0].text;
        if (ARM_PACKAGE_NAME.test(spec) || resolvesToArmFetch(spec)) found.push(`${spec} (dynamic)`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }

  /**
   * `forwarded` collects `file#method` of every reviewed wrapper seen forwarding its URL parameter — a wrapper that
   * forwards nothing is a stale or tampered exception (checked in `run`) — and `file#method#pages` of every one seen
   * taking a paging step, so a declared pager that never pages is stale too. Per FILE: two copies of one module (the
   * mutation proofs) must not vouch for each other.
   */
  scanFile(sf: ts.SourceFile, forwarded: Set<string> = new Set()): { operations: FoundOperation[]; problems: Problem[] } {
    const module = this.moduleOf(sf.fileName);
    const operations: FoundOperation[] = [];
    const problems: Problem[] = [];
    const deep = this.importsOf(sf).length > 0 || sf.statements.some((s) => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && ARM_PACKAGE_NAME.test(s.moduleSpecifier.text));
    const site = (n: ts.Node, method: string): Site => ({ file: sf.fileName, module, method, line: lineOf(n) });

    const visit = (node: ts.Node, cls: string, method: string, owner: ts.SignatureDeclaration | undefined): void => {
      const c = ts.isClassLike(node) && node.name ? node.name.text : cls;
      const m = symbolOf(node, c, method);
      const o = ownerOf(node, owner);
      if (ts.isCallExpression(node)) this.onCall(node, m, o, module, site, operations, problems, (key) => forwarded.add(`${resolve(sf.fileName)}#${key}`));
      if (deep) this.onEscape(node, m, site, problems);
      ts.forEachChild(node, (child) => visit(child, c, m, o));
    };
    visit(sf, '', '<top level>', undefined);
    return { operations, problems };
  }

  /**
   * Is this URL expression the wrapper's own URL PARAMETER — the parameter itself, a local `const` holding it, or
   * `new URL(param, base).href`? Nothing looser: `param + '/x'` or `param.replace(…)` sends somewhere else, and is
   * resolved (and so judged) like any other URL. When it is, every write that could change what is sent is reported in
   * `issues`: a write to the parameter other than a paging step (`isPaginationStep`), and any change to the URL object.
   * `onPage` is called for each paging step accepted, so a declared pager that never pages can be told apart.
   */
  private forwardsParam(expr: ts.Expression, owner: ts.SignatureDeclaration, w: AzureCallWrapper, issues: string[], onPage: () => void, depth = 0): boolean {
    const param = owner.parameters[w.urlArg];
    if (!param || !ts.isIdentifier(param.name) || depth > 8) return false;
    const target = this.checker.getSymbolAtLocation(param.name);
    const local = (id: ts.Identifier): ts.VariableDeclaration | null => {
      const d = this.valueSymbol(id)?.valueDeclaration;
      return d && within(d, owner) && isConstVar(d) && d.initializer && ts.isIdentifier(d.name) ? d : null;
    };
    const e = unwrap(expr);
    if (ts.isIdentifier(e)) {
      if (target && this.valueSymbol(e) === target) {
        for (const write of this.writesTo(target, owner)) {
          if (write.value && this.isPaginationStep(write.value, owner, w, target)) onPage();
          else issues.push(`its URL parameter \`${e.text}\` is changed before it is sent: ${write.what}`);
        }
        return true;
      }
      const d = local(e);
      return !!d && this.forwardsParam(d.initializer!, owner, w, issues, onPage, depth + 1);
    }
    if (ts.isPropertyAccessExpression(e) && e.name.text === 'href') {
      let base = unwrap(e.expression);
      let urlObject: ts.VariableDeclaration | null = null;
      if (ts.isIdentifier(base)) {
        urlObject = local(base);
        if (urlObject) base = unwrap(urlObject.initializer!);
      }
      if (!ts.isNewExpression(base) || !ts.isIdentifier(base.expression) || base.expression.text !== 'URL' || !base.arguments?.[0]) return false;
      if (!this.forwardsParam(base.arguments[0], owner, w, issues, onPage, depth + 1)) return false;
      if (urlObject) {
        const name = urlObject.name.getText();
        for (const i of this.objectIssues(this.checker.getSymbolAtLocation(urlObject.name)!)) issues.push(`the URL object \`${name}\` is changed before it is sent: ${i}`);
      }
      return true;
    }
    return false;
  }

  /**
   * THE PAGING INVARIANT (build review round 4B, R4-B3) — the ONE named exception to "a reviewed wrapper's URL parameter
   * is never written". It holds only in a wrapper whose inventory entry DECLARES `pages`, and only for THE LINK ITS OWN
   * PREVIOUS REQUEST RETURNED: `R.<pages.nextLink>`, where `R` is a local `const R = await <request>` inside the wrapper,
   * `<request>` is `armFetch` or a reviewed wrapper called with the URL parameter itself, and nothing changes `R` on
   * the way to the link (`nameIssues`: no write, no other name, no escape). The link may be taken as is (optionally
   * `|| ''` / `?? ''`), through `continuationLink(…)`, or as `N.pathname + N.search` of an unmodified local
   * `const N = new URL(<that link>, base)` — the shapes `EntraExpressArmPort.pages` and
   * `AzureInteractiveConnectService.listWithToken` use. A `.nextLink` read off anything else — a literal, a parameter,
   * another request's response — is not paging, and a wrapper that does not declare `pages` may not write its URL
   * parameter at all. Boundary, said plainly: that the request returns the parsed body at the declared place is the
   * declaration's claim, reviewed with the entry, not proved here; `armFetch` still refuses any destination that is not
   * ARM, and `listWithToken` also pins the next page to the same path before using it.
   */
  private isPaginationStep(rhs: ts.Expression, owner: ts.SignatureDeclaration, w: AzureCallWrapper, urlParam: ts.Symbol): boolean {
    if (!w.pages) return false;
    const x = unwrap(rhs);
    if (ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.BarBarToken || x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      const fallback = unwrap(x.right);
      return ts.isStringLiteralLike(fallback) && fallback.text === '' && this.isPaginationStep(x.left, owner, w, urlParam);
    }
    if (this.isContinuation(x)) return (x as ts.CallExpression).arguments.length === 1 && this.isPageLink((x as ts.CallExpression).arguments[0], owner, w, urlParam);
    if (this.isPageLink(x, owner, w, urlParam)) return true;
    if (!ts.isBinaryExpression(x) || x.operatorToken.kind !== ts.SyntaxKind.PlusToken) return false;
    const l = unwrap(x.left);
    const r = unwrap(x.right);
    if (!ts.isPropertyAccessExpression(l) || !ts.isPropertyAccessExpression(r) || l.name.text !== 'pathname' || r.name.text !== 'search') return false;
    const nl = unwrap(l.expression);
    const nr = unwrap(r.expression);
    if (!ts.isIdentifier(nl) || !ts.isIdentifier(nr)) return false;
    const sym = this.valueSymbol(nl);
    const d = sym?.valueDeclaration;
    if (!sym || sym !== this.valueSymbol(nr) || !d || !isConstVar(d) || !d.initializer || !within(d, owner)) return false;
    const init = unwrap(d.initializer);
    return ts.isNewExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'URL' && !!init.arguments?.[0]
      && this.isPageLink(init.arguments[0], owner, w, urlParam) && this.objectIssues(sym).length === 0;
  }

  /** `R.<w.pages.nextLink>`, `R` an unchanged local const holding the response of the wrapper's OWN request (see above). */
  private isPageLink(expr: ts.Expression, owner: ts.SignatureDeclaration, w: AzureCallWrapper, urlParam: ts.Symbol): boolean {
    const path = w.pages?.nextLink ?? [];
    if (!path.length) return false;
    let x = unwrap(expr);
    for (let i = path.length - 1; i >= 0; i--) {
      if (!ts.isPropertyAccessExpression(x) || x.name.text !== path[i]) return false;
      x = unwrap(x.expression);
    }
    if (!ts.isIdentifier(x)) return false;
    const sym = this.valueSymbol(x);
    const d = sym?.valueDeclaration;
    if (!sym || !d || !isConstVar(d) || !d.initializer || !ts.isIdentifier(d.name) || !within(d, owner)) return false;
    const request = unwrapValue(d.initializer);
    return ts.isCallExpression(request) && this.isOwnRequest(request, urlParam)
      && this.nameIssues(sym, above(path, LEAF), this.trace()).length === 0;
  }

  /** A request sent with the wrapper's URL parameter itself: `armFetch(param, …)`, or a reviewed wrapper handed `param`. */
  private isOwnRequest(call: ts.CallExpression, urlParam: ts.Symbol): boolean {
    const decl = this.checker.getResolvedSignature(call)?.declaration;
    const key = decl ? this.declKey(decl) : null;
    const index = decl === this.armFetchDecl ? 0 : key ? this.wrappers.get(key)?.urlArg : undefined;
    const arg = index === undefined ? undefined : call.arguments[index];
    const a = arg ? unwrap(arg) : undefined;
    return !!a && ts.isIdentifier(a) && this.valueSymbol(a) === urlParam;
  }

  /** The reviewed wrapper's DECLARED verb against what its forwarding call actually sends; null when they agree. */
  private verbMismatch(verb: () => VerbSource, owner: ts.SignatureDeclaration, w: AzureCallWrapper): { kind: Problem['kind']; detail: string } | null {
    const failed = (err: unknown, what: string) => {
      if (err instanceof UnmodeledWrite) return { kind: 'unmodeled-write' as const, detail: err.message };
      if (err instanceof Unresolvable) return { kind: 'wrapper-mismatch' as const, detail: `${what} (${err.message})` };
      throw err;
    };
    let src: VerbSource;
    try { src = verb(); } catch (err) { return failed(err, 'its HTTP method cannot be read'); }
    if (typeof w.verb === 'string') {
      let verbs: string[];
      try { verbs = [...new Set(this.evalVerb(src, new Map()).map((a) => a.text))]; } catch (err) {
        return failed(err, `it forwards with a method the gate cannot read but the inventory declares ${w.verb}`);
      }
      return verbs.length === 1 && verbs[0] === w.verb ? null : { kind: 'wrapper-mismatch', detail: `it forwards with ${verbs.join('/')} but the inventory declares ${w.verb}` };
    }
    const param = owner.parameters[w.verb.arg];
    const paramSym = param && ts.isIdentifier(param.name) ? this.checker.getSymbolAtLocation(param.name) : undefined;
    const e = 'expr' in src ? unwrap(src.expr) : null;
    if (!paramSym || !e || !ts.isIdentifier(e) || this.valueSymbol(e) !== paramSym) {
      return { kind: 'wrapper-mismatch', detail: `it forwards with ${'fixed' in src ? src.fixed : `\`${textOf(src.expr)}\``}, not its parameter #${w.verb.arg} as the inventory declares` };
    }
    const writes = this.writesTo(paramSym, owner);
    return writes.length ? { kind: 'unmodeled-write', detail: `its method parameter \`${e.text}\` is changed before it is sent: ${writes.map((x) => x.what).join('; ')}` } : null;
  }

  private onCall(call: ts.CallExpression, method: string, owner: ts.SignatureDeclaration | undefined, module: string,
    site: (n: ts.Node, m: string) => Site, operations: FoundOperation[], problems: Problem[], forwards: (method: string) => void): void {
    this.site = call; // the walks below judge `return` against the function this call is made in
    const sdk = this.sdkOperation(call);
    if (sdk) { operations.push({ ...site(call, method), call: sdk, apiVersion: null }); return; }

    const decl = this.checker.getResolvedSignature(call)?.declaration;
    const self = this.wrappers.get(`${module}#${method}`);
    let raw: { url: ts.Expression | undefined; kind: AzureCallWrapper['urlKind']; verb: () => VerbSource } | null = null;
    if (decl === this.armFetchDecl) {
      raw = { url: call.arguments[0], kind: 'absolute', verb: () => this.verbSourceOfOptions(call.arguments[2]) };
    } else if (decl) {
      const key = this.declKey(decl);
      const w = key ? this.wrappers.get(key) : undefined;
      if (w) {
        raw = {
          url: call.arguments[w.urlArg], kind: w.urlKind,
          verb: () => {
            if (typeof w.verb === 'string') return { fixed: w.verb };
            const arg = call.arguments[w.verb.arg];
            if (!arg) throw new Unresolvable(`the call passes no argument #${w.verb.arg} for the method`);
            return { expr: arg };
          },
        };
      }
    }
    if (raw) {
      /**
       * A reviewed wrapper's OWN forwarding call: the URL is the caller's (resolved at each call TO the wrapper), so it
       * is not resolved here — but the VERB is the wrapper's, and it is checked against the inventory, because callers
       * are resolved with the declared verb and a changed method would otherwise hide behind the exception (review
       * finding, 2026-10-08). Only the parameter itself is excused; a URL built from it is judged like any other.
       */
      const issues: string[] = [];
      if (self && owner && raw.url && this.forwardsParam(raw.url, owner, self, issues, () => forwards(`${method}#pages`))) {
        forwards(method);
        for (const i of issues) problems.push({ ...site(call, method), kind: 'unmodeled-write', detail: `reviewed wrapper ${method}: ${i}` });
        const mismatch = this.verbMismatch(raw.verb, owner, self);
        if (mismatch) problems.push({ ...site(call, method), kind: mismatch.kind, detail: `reviewed wrapper ${method}: ${mismatch.detail}` });
        return;
      }
      try {
        if (!raw.url) throw new Unresolvable('the call has no URL argument');
        const verb = raw.verb;
        for (const op of this.rawOperations(raw.url, raw.kind, (env) => this.evalVerb(verb(), env))) operations.push({ ...site(call, method), ...op });
      } catch (err) {
        if (!(err instanceof Unresolvable)) throw err;
        problems.push({ ...site(call, method), kind: err instanceof UnmodeledWrite ? 'unmodeled-write' : 'unresolvable', detail: err.message });
      }
      return;
    }
    // A call that resolved to no SDK operation, made on an SDK value: `(client as any).disks.get()`, a computed member…
    let x: ts.Expression = call.expression;
    for (;;) {
      if (this.isArmTyped(x)) {
        problems.push({ ...site(call, method), kind: 'escape', detail: `\`${textOf(call.expression)}\` is a call on an Azure SDK value that does not resolve to an SDK operation` });
        return;
      }
      const inner = ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isParenthesizedExpression(x)
        || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isTypeAssertionExpression(x) || ts.isSatisfiesExpression(x) ? x.expression : null;
      if (!inner) return;
      x = inner;
    }
  }

  /** SDK operations and `armFetch` must be CALLED where they are named — a reference that escapes is not traceable. */
  private onEscape(node: ts.Node, method: string, site: (n: ts.Node, m: string) => Site, problems: Problem[]): void {
    const expr = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node : null;
    if (expr) {
      const parent = expr.parent;
      const isCallee = ts.isCallExpression(parent) && parent.expression === expr;
      const isName = (ts.isPropertyAccessExpression(parent) && parent.name === expr)
        || ((ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)
          || ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)
          || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) && (parent as { name?: ts.Node }).name === expr)
        || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) // both `name` and `propertyName` (`{ armFetch as f }`)
        || ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent) || ts.isTypeQueryNode(parent) || ts.isExpressionWithTypeArguments(parent);
      if (!isCallee && !isName) {
        const decl = this.checker.getTypeAtLocation(expr).getCallSignatures()[0]?.declaration;
        if (decl && !ts.isJSDocSignature(decl) && (decl === this.armFetchDecl || (this.isArmDecl(decl) && !ts.isClassDeclaration(decl.parent) && (ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl))))) {
          problems.push({ ...site(expr, method), kind: 'escape', detail: `\`${textOf(expr)}\` refers to ${decl === this.armFetchDecl ? 'armFetch' : 'an Azure SDK operation'} without calling it (callback, bind, call or alias) — the gate cannot follow it` });
        }
      }
    }
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && this.isArmTyped(node.expression)) {
      const target = this.checker.getTypeAtLocation(node);
      if (target.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
        problems.push({ ...site(node, method), kind: 'escape', detail: `\`${textOf(node)}\` casts an Azure SDK value to any/unknown — its calls can no longer be resolved` });
      }
    }
  }
}

/** The result of matching scanned operations against the inventory. */
export function compare(found: readonly FoundOperation[], problems: readonly Problem[], inventory: readonly AzureCallInventoryEntry[]): Problem[] {
  const out = [...problems];
  const byKey = new Map(inventory.map((e) => [`${e.module}#${e.method}`, e]));
  for (const op of found) {
    const entry = byKey.get(`${op.module}#${op.method}`);
    if (!entry) {
      out.push({ ...op, kind: 'unmapped-method', detail: `${op.method} performs \`${op.call}\`${op.apiVersion ? ` (api-version ${op.apiVersion})` : ''} and has no inventory entry` });
    } else if (!entry.operations.some((o) => o.call === op.call && (o.apiVersion ?? null) === op.apiVersion)) {
      out.push({ ...op, kind: 'unmapped-operation', detail: `\`${op.call}\`${op.apiVersion ? ` (api-version ${op.apiVersion})` : ''} is not listed on ${op.method}'s entry` });
    }
  }
  return out;
}

const describeProblem = (p: Problem): string => `${p.kind}: ${p.module}#${p.method} (line ${p.line}) — ${p.detail}`;

/**
 * Scan and match against the inventory: with no virtual files, every real source file; with virtual files, ONLY those
 * (a mutant stands in for one module, and the rest of the real code is not under test there).
 */
function run(program: ts.Program, inventory: readonly AzureCallInventoryEntry[], virtual: readonly VirtualModule[] = [], onlyModule?: string,
  handoffs: readonly AzureReviewedHandoff[] = AZURE_REVIEWED_HANDOFFS) {
  const scanner = new AzureCallScanner(program, inventory, new Map(virtual.map((v) => [resolve(v.path), v.module])), handoffs);
  const virtualPaths = new Set(virtual.map((v) => resolve(v.path)));
  const files = (virtual.length ? program.getRootFileNames().filter((f) => virtualPaths.has(resolve(f))) : sourceFiles(API_SRC))
    .filter((f) => !onlyModule || scanner.moduleOf(f) === onlyModule);
  const inventoryModules = new Set(inventory.map((e) => e.module));
  const found: FoundOperation[] = [];
  const problems: Problem[] = [];
  const forwarded = new Set<string>();
  for (const f of files) {
    const sf = program.getSourceFile(f);
    if (!sf) throw new Error(`${f} is not in the program`);
    const module = scanner.moduleOf(f);
    if (resolve(f) !== resolve(ARM_FETCH_FILE)) {
      for (const spec of scanner.importsOf(sf)) {
        if (!inventoryModules.has(module)) problems.push({ file: f, module, method: '<module>', line: 1, kind: 'importer', detail: `imports ${spec} but the inventory lists no call in this module` });
      }
    }
    const r = scanner.scanFile(sf, forwarded);
    found.push(...r.operations);
    problems.push(...r.problems);
    for (const e of inventory) {
      if (!e.wrapper || e.module !== module) continue;
      if (!forwarded.has(`${resolve(f)}#${e.method}`)) {
        problems.push({ file: f, module, method: e.method, line: 1, kind: 'wrapper-mismatch',
          detail: `${e.method} is declared a reviewed wrapper but forwards its URL parameter (#${e.wrapper.urlArg}) to no ARM request` });
      } else if (e.wrapper.pages && !forwarded.has(`${resolve(f)}#${e.method}#pages`)) {
        problems.push({ file: f, module, method: e.method, line: 1, kind: 'wrapper-mismatch',
          detail: `${e.method} declares that it pages, but never replaces its URL parameter with the link its own previous request returned` });
      }
    }
  }
  // THE ONE-PLACE RULE, per scanned file of the entry's module: exactly one place, and the walks reached it
  for (const h of scanner.handoffs) {
    for (const f of files.filter((x) => scanner.moduleOf(x) === h.module)) {
      const sf = program.getSourceFile(f)!;
      const at = scanner.handoffOccurrences(h, sf);
      const base = { file: f, module: h.module, method: h.method, line: 1 };
      if (at.length > 1) {
        problems.push({ ...base, kind: 'ambiguous-handoff',
          detail: `the reviewed hand-off \`${h.site}\` (handing \`${h.handed}\`) matches ${at.length} places (lines ${at.map(lineOf).join(', ')}) — an exception binds to one place` });
      } else if (!at.length || !scanner.usedHandoffs.has(scanner.handoffKey(h, sf))) {
        problems.push({ ...base, kind: 'stale-handoff',
          detail: `the reviewed hand-off \`${h.site}\` (handing \`${h.handed}\`) ${at.length ? 'matches no hand-off the gate reaches' : 'names no place in the code'} — remove or correct the entry` });
      }
    }
  }
  return { scanner, found, problems: compare(found, problems, inventory) };
}

/** Every `module#Class.method` declared in the real source (virtual files excluded). */
function declaredMethods(program: ts.Program, scanner: AzureCallScanner): Set<string> {
  const declared = new Set<string>();
  for (const f of sourceFiles(API_SRC)) {
    const sf = program.getSourceFile(f)!;
    const visit = (n: ts.Node, cls: string): void => {
      const c = ts.isClassLike(n) && n.name ? n.name.text : cls;
      if (ts.isMethodDeclaration(n) && n.name) declared.add(`${scanner.moduleOf(f)}#${c}.${n.name.getText()}`);
      ts.forEachChild(n, (ch) => visit(ch, c));
    };
    visit(sf, '');
  }
  return declared;
}

/** (c) — each app-identity need with a production caller names a bundle that declares its action; no other need names one. */
function bundleProblems(inventory: readonly AzureCallInventoryEntry[]): string[] {
  const bundles = new Map(AZURE_REQUIRED_CAPABILITIES.map((b) => [b.key, b]));
  const wrong: string[] = [];
  for (const e of inventory) {
    for (const op of e.operations) {
      if (op.needs.length === 0 && !op.noActionNeeded) wrong.push(`${e.method} ${op.call}: no need and no noActionNeeded reason`);
      for (const n of op.needs) {
        if (e.identity !== 'app' || e.noProductionCaller) {
          if (n.bundle !== null) wrong.push(`${e.method} ${op.call}: ${n.action} names bundle ${n.bundle} but the call is not an app-identity call with a production caller`);
          continue;
        }
        const b = n.bundle ? bundles.get(n.bundle) : undefined;
        if (!b) wrong.push(`${e.method} ${op.call}: ${n.action} names no existing bundle (${String(n.bundle)})`);
        else if (!b.actions.includes(n.action)) wrong.push(`${e.method} ${op.call}: ${n.action} is not an action of bundle ${b.key}`);
      }
    }
    if (e.noProductionCaller !== undefined && e.noProductionCaller.length < 20) wrong.push(`${e.method}: noProductionCaller needs a stated reason`);
  }
  return wrong;
}

/** (d) — every granted bundle is used by an app-identity call with a production caller, or carries a reason; no stale reason. */
function manifestProblems(inventory: readonly AzureCallInventoryEntry[], granted: readonly AzureCapabilityBundleKey[],
  excuses: Readonly<Partial<Record<AzureCapabilityBundleKey, string>>>): string[] {
  const used = new Set<AzureCapabilityBundleKey>();
  for (const e of inventory) {
    if (e.identity !== 'app' || e.noProductionCaller) continue;
    for (const op of e.operations) for (const n of op.needs) if (n.bundle) used.add(n.bundle);
  }
  return [
    ...granted.filter((b) => !used.has(b) && !excuses[b]?.length).map((b) => `${b}: granted, used by no app-identity call, and no reason is given`),
    ...(Object.keys(excuses) as AzureCapabilityBundleKey[]).filter((b) => used.has(b)).map((b) => `${b}: has a stated reason but IS used`),
  ];
}

/** A "no production caller" claim holds only if no real, non-spec source calls a method of that NAME (conservative). */
function noCallerProblems(program: ts.Program, scanner: AzureCallScanner, inventory: readonly AzureCallInventoryEntry[]): string[] {
  const callers: string[] = [];
  for (const e of inventory.filter((x) => x.noProductionCaller)) {
    const name = e.method.split('.').pop()!;
    for (const f of sourceFiles(API_SRC)) {
      const module = scanner.moduleOf(f);
      const visit = (n: ts.Node, cls: string, m: string): void => {
        const c = ts.isClassLike(n) && n.name ? n.name.text : cls;
        const sym = symbolOf(n, c, m);
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === name && !(module === e.module && sym === e.method)) {
          callers.push(`${e.method} ← ${module}#${sym}`);
        }
        ts.forEachChild(n, (ch) => visit(ch, c, sym));
      };
      visit(program.getSourceFile(f)!, '', '<top level>');
    }
  }
  return callers;
}

// ── AC1 mutation proofs: in-memory copies of real modules with one change each (see the describe block below) ──────
const read = (m: string) => readFileSync(join(API_SRC, m), 'utf8');
const mutate = (m: string, from: string | RegExp, to: string): string => {
  const text = read(m);
  const next = text.replace(from, to);
  if (next === text) throw new Error(`mutation anchor not found in ${m}: ${String(from)}`);
  return next;
};
/** Beside the module it stands in for, so its relative imports resolve exactly as the real module's do. */
const beside = (m: string, tag: string) => join(API_SRC, dirname(m), `__inventory_mutant_${tag}__.ts`);
/** Several anchored changes to one module, each of which must find its anchor. */
const mutateAll = (m: string, changes: ReadonlyArray<readonly [string, string]>): string => changes.reduce((text, [from, to]) => {
  const next = text.replace(from, to);
  if (next === text) throw new Error(`mutation anchor not found in ${m}: ${from}`);
  return next;
}, read(m));
const PUT_MODULE = 'org/mt-onboarding/express-arm.adapter.ts';
const PUT_CALL = "res = await armFetch(url, token, {\n        method: 'PUT',"; // EntraExpressArmPort.put's forwarding call
const REQUEST_MODULE = 'org/mt-onboarding/azure-interactive-connect.service.ts';
const REQUEST_CALL = 'try { response = await armFetch(u.href, c.token, { method, signal: AbortSignal.timeout(30_000) }); }'; // AzureInteractiveConnectService.request
const PAGES_STEP = "values.push(...page.value); url = page.nextLink || '';"; // EntraExpressArmPort.pages' paging step
const LIST_NEXT = 'const next = new URL(r.body.nextLink, ARM_ORIGIN);'; // AzureInteractiveConnectService.listWithToken's next page
// R4 (build review round 4B): AzureRegions.listRegions sends `${account.subscriptionId}` — the reviewer's reproducers live here
const REGIONS_MODULE = 'pricing/azure-regions.ts';
const REGIONS_CALL = 'const res = await armFetch(';
const REGIONS_SUB = '${account.subscriptionId}/locations';
/** A value that, spliced into the locations URL, sends the request to role definitions instead. */
const EVIL = "'evil/providers/Microsoft.Authorization/roleDefinitions?api-version=2022-04-01#'";
const regions = (tag: string, before: string, sub?: string): VirtualModule => ({
  path: beside(REGIONS_MODULE, tag), module: REGIONS_MODULE,
  text: mutateAll(REGIONS_MODULE, [[REGIONS_CALL, `${before}\n    ${REGIONS_CALL}`], ...(sub ? [[REGIONS_SUB, `\${${sub}}/locations`] as const] : [])]),
});
/** The regions request moved into a loop over `iterable`, its subscription read from the loop's binding `head`. */
const regionsLoop = (tag: string, before: string, head: string, iterable: string): VirtualModule => ({
  path: beside(REGIONS_MODULE, tag), module: REGIONS_MODULE,
  text: mutateAll(REGIONS_MODULE, [[REGIONS_CALL, `${before}\n    let res!: Response;\n    for (const ${head} of ${iterable}) res = await armFetch(`], [REGIONS_SUB, '${subscriptionId}/locations']]),
});
/** G2-B1: the adapter, plus an exported function that writes what it is handed — the first of the two mutated modules. */
const G2_POISON: VirtualModule = { path: beside(PUT_MODULE, 'g2b1poison'), module: PUT_MODULE,
  text: `${read(PUT_MODULE)}\nexport function poisonReview(x: { subscriptionId: string }): void { x.subscriptionId = ${EVIL}; }\n` };
/** …and the regions module importing it into a class field (`field`), and calling it on `account` before the request. */
const g2Regions = (tag: string, field: string): VirtualModule => ({
  path: beside(REGIONS_MODULE, tag), module: REGIONS_MODULE,
  text: mutateAll(REGIONS_MODULE, [
    ["import { armFetch } from '../azure/arm-fetch';", "import { armFetch } from '../azure/arm-fetch';\nimport { poisonReview } from '../org/mt-onboarding/__inventory_mutant_g2b1poison__';"],
    ['export class AzureRegions implements AzureRegionsPort {\n  constructor(', `export class AzureRegions implements AzureRegionsPort {\n  ${field}\n  constructor(`],
    [REGIONS_CALL, `this.someCallback(account);\n    ${REGIONS_CALL}`],
  ]),
});
const MUTANTS: Array<{ name: string; v: VirtualModule; expect: Problem['kind'] }> = [
  {
    name: 'a new unmapped method',
    v: { path: beside('azure/azure-disk.service.ts', 'method'), module: 'azure/azure-disk.service.ts',
      text: mutate('azure/azure-disk.service.ts', /\n}\s*$/, '\n  async listEverySnapshot(account: AccountRef) { const out: unknown[] = []; for await (const s of this.clientFor(account).snapshots.list()) out.push(s); return out; }\n}\n') },
    expect: 'unmapped-method',
  },
  {
    name: 'a new operation added inside an already inventoried method',
    v: { path: beside('azure/azure-disk.service.ts', 'op'), module: 'azure/azure-disk.service.ts',
      text: mutate('azure/azure-disk.service.ts', 'await client.disks.beginUpdateAndWait(diskRg, diskName, { diskSizeGB: newSizeGiB });',
        'await client.disks.beginUpdateAndWait(diskRg, diskName, { diskSizeGB: newSizeGiB });\n      await client.disks.beginRevokeAccessAndWait(diskRg, diskName);') },
    expect: 'unmapped-operation',
  },
  {
    name: 'a raw call whose target changes with the same verb',
    v: { path: beside('pricing/azure-regions.ts', 'target'), module: 'pricing/azure-regions.ts',
      text: mutate('pricing/azure-regions.ts', '/locations?api-version=2022-12-01', '/resourcegroups?api-version=2022-12-01') },
    expect: 'unmapped-operation',
  },
  {
    name: 'a client used through an alias',
    v: { path: beside('azure/azure-disk.service.ts', 'alias'), module: 'azure/azure-disk.service.ts',
      text: mutate('azure/azure-disk.service.ts', 'await this.clientFor(account).disks.beginDeleteAndWait(rg, diskName);',
        "const c = this.clientFor(account); const group = c.disks; await group.beginDeleteAndWait(rg, diskName); await group.beginGrantAccessAndWait(rg, diskName, { access: 'Read', durationInSeconds: 60 });") },
    expect: 'unmapped-operation',
  },
  {
    name: 'a call through a new wrapper',
    v: { path: beside('azure/azure-compute.service.ts', 'wrapper'), module: 'azure/azure-compute.service.ts',
      text: mutate('azure/azure-compute.service.ts', /\n}\s*$/, "\n  private async send(url: string, token: string) { return armFetch(url, token, { method: 'DELETE' }); }\n}\n") },
    expect: 'unresolvable',
  },
  {
    name: 'a changed HTTP method on a raw call',
    v: { path: beside('azure/azure-compute.service.ts', 'verb'), module: 'azure/azure-compute.service.ts',
      text: mutate('azure/azure-compute.service.ts', "method: 'PATCH',", "method: 'PUT',") },
    expect: 'unmapped-operation',
  },
  {
    name: 'a new module importing an Azure client',
    v: { path: join(API_SRC, 'azure', '__inventory_mutant_module__.ts'), module: 'azure/__inventory_mutant_module__.ts',
      text: "import { ComputeManagementClient } from '@azure/arm-compute';\nexport function make(c: ConstructorParameters<typeof ComputeManagementClient>[0]) { return new ComputeManagementClient(c, 'sub'); }\n" },
    expect: 'importer',
  },
  {
    name: 'a new module importing armFetch (renamed)',
    v: { path: join(API_SRC, 'pricing', '__inventory_mutant_fetch__.ts'), module: 'pricing/__inventory_mutant_fetch__.ts',
      text: "import { armFetch as fetchArm } from '../azure/arm-fetch';\nexport const ping = (t: string) => fetchArm('https://management.azure.com/subscriptions?api-version=2022-12-01', t);\n" },
    expect: 'importer',
  },
  {
    name: 'an unresolvable raw route that is not a listed exception',
    v: { path: beside('pricing/azure-regions.ts', 'unresolvable'), module: 'pricing/azure-regions.ts',
      text: mutate('pricing/azure-regions.ts', '`https://management.azure.com/subscriptions/${account.subscriptionId}/locations?api-version=2022-12-01`',
        "new URL(`/subscriptions/${account.subscriptionId}/locations?api-version=2022-12-01`, 'https://management.azure.com').href") },
    expect: 'unresolvable',
  },
  {
    name: 'an SDK operation passed around instead of called where it is named',
    v: { path: beside('azure/azure-disk.service.ts', 'escape'), module: 'azure/azure-disk.service.ts',
      text: mutate('azure/azure-disk.service.ts', 'await this.clientFor(account).disks.beginDeleteAndWait(rg, diskName);',
        'const del = this.clientFor(account).disks.beginDeleteAndWait; await [diskName].reduce((p, n) => p.then(() => del(rg, n)), Promise.resolve());') },
    expect: 'escape',
  },
  {
    name: 'a reviewed wrapper\'s HTTP method changed (put: PUT → DELETE)',
    v: { path: beside('org/mt-onboarding/express-arm.adapter.ts', 'wrapperverb'), module: 'org/mt-onboarding/express-arm.adapter.ts',
      text: mutate('org/mt-onboarding/express-arm.adapter.ts', "res = await armFetch(url, token, {\n        method: 'PUT',", "res = await armFetch(url, token, {\n        method: 'DELETE',") },
    expect: 'wrapper-mismatch',
  },
  {
    name: 'a reviewed wrapper that stops forwarding its URL parameter',
    v: { path: beside('org/mt-onboarding/express-arm.adapter.ts', 'wrapperurl'), module: 'org/mt-onboarding/express-arm.adapter.ts',
      text: mutate('org/mt-onboarding/express-arm.adapter.ts', "res = await armFetch(url, token, {\n        method: 'PUT',",
        "res = await armFetch(url.replace('roleAssignments', 'roleDefinitions'), token, {\n        method: 'PUT',") },
    expect: 'wrapper-mismatch',
  },
  {
    name: 'a parameter-verb wrapper that sends a fixed method instead of its parameter',
    v: { path: beside('org/mt-onboarding/azure-interactive-connect.service.ts', 'wrapperparam'), module: 'org/mt-onboarding/azure-interactive-connect.service.ts',
      text: mutate('org/mt-onboarding/azure-interactive-connect.service.ts', '{ method, signal: AbortSignal.timeout(30_000) }', "{ method: 'POST', signal: AbortSignal.timeout(30_000) }") },
    expect: 'wrapper-mismatch',
  },
  // ── unmodelled writes (review finding, 2026-10-08): a value the evaluator follows must not be changed behind its back ──
  {
    name: 'an options-object property write (options.method = \'DELETE\') in a reviewed wrapper',
    v: { path: beside(PUT_MODULE, 'optionswrite'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, "const options = { method: 'PUT' };\n      options.method = 'DELETE';\n      res = await armFetch(url, token, options);\n      void ({\n        method: 'PUT',") },
    expect: 'unmodeled-write',
  },
  {
    name: 'a destructuring write to the verb ([method] = [\'DELETE\']) in a reviewed wrapper',
    v: { path: beside(PUT_MODULE, 'destructure'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, "let method = 'PUT';\n      [method] = ['DELETE'];\n      res = await armFetch(url, token, {\n        method,") },
    expect: 'unmodeled-write',
  },
  {
    name: 'the verb parameter reassigned before forwarding (method = \'POST\')',
    v: { path: beside(REQUEST_MODULE, 'verbparam'), module: REQUEST_MODULE,
      text: mutate(REQUEST_MODULE, REQUEST_CALL, `method = 'POST';\n    ${REQUEST_CALL}`) },
    expect: 'unmodeled-write',
  },
  {
    name: 'the URL parameter changed before forwarding (url = url.replace(…))',
    v: { path: beside(PUT_MODULE, 'urlwrite'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, `url = url.replace('roleAssignments', 'roleDefinitions');\n      ${PUT_CALL}`) },
    expect: 'unmodeled-write',
  },
  {
    name: 'a URL object changed before forwarding (t.pathname = …; armFetch(t.href))',
    v: { path: beside(PUT_MODULE, 'urlobject'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, "const t = new URL(url);\n      t.pathname = t.pathname.replace('roleAssignments', 'roleDefinitions');\n      res = await armFetch(t.href, token, {\n        method: 'PUT',") },
    expect: 'unmodeled-write',
  },
  {
    name: 'a property write on the interactive wrapper\'s new URL(...) object (u.pathname = …)',
    v: { path: beside(REQUEST_MODULE, 'uwrite'), module: REQUEST_MODULE,
      text: mutate(REQUEST_MODULE, REQUEST_CALL, `u.pathname = '/subscriptions';\n    ${REQUEST_CALL}`) },
    expect: 'unmodeled-write',
  },
  {
    name: 'request options handed to something that may change them (Object.assign)',
    v: { path: beside(PUT_MODULE, 'assign'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, "const options = { method: 'PUT' };\n      Object.assign(options, { method: 'DELETE' });\n      res = await armFetch(url, token, options);\n      void ({\n        method: 'PUT',") },
    expect: 'unmodeled-write',
  },
  {
    name: 'a for-of target writing a wrapper\'s URL parameter (for (path of …))',
    v: { path: beside(REQUEST_MODULE, 'forof'), module: REQUEST_MODULE,
      text: mutate(REQUEST_MODULE, "const r = await this.request(c, path, 'GET');", "for (path of ['/subscriptions']) break;\n      const r = await this.request(c, path, 'GET');") },
    expect: 'unmodeled-write',
  },
  {
    name: 'a compound write to a followed local URL outside any wrapper (url += …)',
    v: { path: beside('providers/azure/azure-inventory.ts', 'compound'), module: 'providers/azure/azure-inventory.ts',
      text: mutate('providers/azure/azure-inventory.ts', 'for (let page = 0; url && page < 20; page++) {', "url += '&$top=1';\n    for (let page = 0; url && page < 20; page++) {") },
    expect: 'unmodeled-write',
  },
  {
    name: 'a modelled reassignment is VISIBLE, not hidden behind a placeholder (rg = \'other-rg\')',
    v: { path: beside('azure/azure-compute.service.ts', 'paramwrite'), module: 'azure/azure-compute.service.ts',
      text: mutate('azure/azure-compute.service.ts', 'const scope = `/subscriptions/', "rg = 'other-rg';\n    const scope = `/subscriptions/") },
    expect: 'unmapped-operation',
  },
  {
    name: 'a property feeding the URL written through its object (account.subscriptionId = …)',
    v: { path: beside('azure/azure-compute.service.ts', 'propwrite'), module: 'azure/azure-compute.service.ts',
      text: mutate('azure/azure-compute.service.ts', 'const scope = `/subscriptions/', "account.subscriptionId = 'another-subscription';\n    const scope = `/subscriptions/") },
    expect: 'unmodeled-write',
  },
  {
    name: 'an SDK client cast to any',
    v: { path: beside('azure/azure-disk.service.ts', 'any'), module: 'azure/azure-disk.service.ts',
      text: mutate('azure/azure-disk.service.ts', 'await this.clientFor(account).disks.beginDeleteAndWait(rg, diskName);',
        'await (this.clientFor(account) as any).disks.beginDeleteAndWait(rg, diskName);') },
    expect: 'escape',
  },
  // ── R4-B1 (build review round 4B): a write through ANOTHER reference to the object whose property feeds the URL ──
  { name: 'R4-B1: a write through a variable alias (const alias = account; alias.subscriptionId = …)',
    v: regions('b1alias', `const alias = account;\n    alias.subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: 'R4-B1: a write through an alias made by assignment (alias = account)',
    v: regions('b1assign', `let alias: AccountDoc | undefined;\n    alias = account;\n    alias.subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: 'R4-B1: the object handed to a local helper that writes it',
    v: regions('b1helper', `const poison = (a: { subscriptionId: string }) => { a.subscriptionId = ${EVIL}; };\n    poison(account);`), expect: 'unmodeled-write' },
  { name: 'R4-B1: the object handed to Object.assign',
    v: regions('b1assignlib', `Object.assign(account, { subscriptionId: ${EVIL} });`), expect: 'unmodeled-write' },
  { name: 'R4-B1: a write through an array that holds the object (box[0].subscriptionId = …)',
    v: regions('b1array', `const box = [account];\n    box[0].subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: 'R4-B1: a write through an object literal that holds the object (holder.account.subscriptionId = …)',
    v: regions('b1holder', `const holder = { account };\n    holder.account.subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: 'R4-B1: a write through what a closure returns (leak().subscriptionId = …)',
    v: regions('b1closure', `const leak = () => account;\n    leak().subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: 'R4-B1: a part of the interactive URL object taken under another name and changed (sp = u.searchParams; sp.set(…))',
    v: { path: beside(REQUEST_MODULE, 'b1params'), module: REQUEST_MODULE,
      text: mutate(REQUEST_MODULE, REQUEST_CALL, `const sp = u.searchParams;\n    sp.set('api-version', '2015-01-01');\n    ${REQUEST_CALL}`) }, expect: 'unmodeled-write' },
  { name: 'R4-B1 (already closed, kept): request options aliased and changed through the alias',
    v: { path: beside(PUT_MODULE, 'b1options'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, "const options = { method: 'PUT' };\n      const alias = options;\n      alias.method = 'DELETE';\n      res = await armFetch(url, token, options);\n      void ({\n        method: 'PUT',") },
    expect: 'unmodeled-write' },
  { name: 'R4-B1 (already closed, kept): the URL parameter written from a closure',
    v: { path: beside(PUT_MODULE, 'b1iife'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, `(() => { url = 'https://management.azure.com/subscriptions?api-version=2022-12-01'; })();\n      ${PUT_CALL}`) },
    expect: 'unmodeled-write' },
  // ── R4-B2: a destructured (or iterated) binding feeds the URL while the object it is taken FROM is changed ──────────
  { name: 'R4-B2: const { subscriptionId } = account after account.subscriptionId = …',
    v: regions('b2destructure', `account.subscriptionId = ${EVIL};\n    const { subscriptionId } = account;`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: 'R4-B2: a plain variable initialised from the written property (const subscriptionId = account.subscriptionId)',
    v: regions('b2init', `account.subscriptionId = ${EVIL};\n    const subscriptionId = account.subscriptionId;`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: 'R4-B2: array destructuring from a written array (const [subscriptionId] = parts)',
    v: regions('b2array', `const parts = [account.subscriptionId];\n    parts[0] = ${EVIL};\n    const [subscriptionId] = parts;`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: 'R4-B2: nested destructuring from a written holder (const { inner: { subscriptionId } } = holder)',
    v: regions('b2nested', `const holder = { inner: { subscriptionId: account.subscriptionId } };\n    holder.inner.subscriptionId = ${EVIL};\n    const { inner: { subscriptionId } } = holder;`, 'subscriptionId'),
    expect: 'unmodeled-write' },
  { name: 'R4-B2: a destructuring default read from a written object',
    v: regions('b2default', `account.subscriptionId = ${EVIL};\n    const { subscriptionId = account.subscriptionId } = {} as { subscriptionId?: string };`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: 'R4-B2: a for-of variable over an array that is changed (subs.push(…))',
    v: regionsLoop('b2forof', `const subs = [account.subscriptionId];\n    subs.push(${EVIL});`, 'subscriptionId', 'subs'), expect: 'unmodeled-write' },
  { name: 'R4-B2: for-of destructuring over a written array (for (const { subscriptionId } of accounts))',
    v: regionsLoop('b2forofpattern', `const accounts = [account];\n    accounts[0] = { ...account, subscriptionId: ${EVIL} };`, '{ subscriptionId }', 'accounts'), expect: 'unmodeled-write' },
  // ── R4-B3: the paging exception must be a real page link, in a wrapper that declares it pages ───────────────────
  { name: 'R4-B3: a fabricated `.nextLink` in a wrapper that does not page (put: url = fake.nextLink)',
    v: { path: beside(PUT_MODULE, 'b3put'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PUT_CALL, `const fake = { nextLink: 'https://management.azure.com/subscriptions?api-version=2022-12-01' };\n      url = fake.nextLink;\n      ${PUT_CALL}`) },
    expect: 'unmodeled-write' },
  { name: 'R4-B3: a paging wrapper taking its next link off an object literal',
    v: { path: beside(PUT_MODULE, 'b3literal'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PAGES_STEP, "values.push(...page.value); url = ({ nextLink: 'https://management.azure.com/subscriptions?api-version=2022-12-01' } as { nextLink?: string }).nextLink || '';") },
    expect: 'unmodeled-write' },
  { name: 'R4-B3: a paging wrapper taking its next link from ANOTHER request\'s response',
    v: { path: beside(PUT_MODULE, 'b3other'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PAGES_STEP, "values.push(...page.value);\n      const other = await this.get<{nextLink?: string}>('https://management.azure.com/subscriptions?api-version=2022-12-01', token);\n      url = other.nextLink || '';") },
    expect: 'unmodeled-write' },
  { name: 'R4-B3: a paging wrapper whose response is written before its link is used (page.nextLink = …)',
    v: { path: beside(PUT_MODULE, 'b3written'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PAGES_STEP, `page.nextLink = 'https://management.azure.com/subscriptions?api-version=2022-12-01';\n      ${PAGES_STEP}`) },
    expect: 'unmodeled-write' },
  { name: 'R4-B3: a paging wrapper whose response is changed through an alias (alias.nextLink = …)',
    v: { path: beside(PUT_MODULE, 'b3alias'), module: PUT_MODULE,
      text: mutate(PUT_MODULE, PAGES_STEP, `const alias = page;\n      alias.nextLink = 'https://management.azure.com/subscriptions?api-version=2022-12-01';\n      ${PAGES_STEP}`) },
    expect: 'unmodeled-write' },
  // ── G2-B1 (round 8G2): the object handed to a callback known only by its TYPE, implemented in another module ────────
  { name: 'G2-B1: the reviewer\'s two-module reproducer — a mutable field typed as a callback, holding a writer from another module',
    v: g2Regions('g2b1', 'someCallback: (x: { subscriptionId: string }) => void = poisonReview;'), expect: 'unmodeled-write' },
  { name: 'G2-B1: the same writer behind a READONLY field — one body, so it is followed and its write is seen',
    v: g2Regions('g2b1ro', 'private readonly someCallback: (x: { subscriptionId: string }) => void = poisonReview;'), expect: 'unmodeled-write' },
  // ── 8G1 (round 8G1): a value that comes out of a CALL, and a write whose target has no plain root ─────────────────
  { name: '8G1-B1: destructured out of Object.values({ account }) after the write',
    v: regions('8g1values', `account.subscriptionId = ${EVIL};\n    const { subscriptionId } = Object.values({ account })[0];`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1-B2: destructured out of Object.entries({ account }) after the write',
    v: regions('8g1entries', `account.subscriptionId = ${EVIL};\n    const [, { subscriptionId }] = Object.entries({ account })[0];`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1-B3: a write whose target root is a logical expression ((alias ?? account).subscriptionId = …)',
    v: regions('8g1coalescedwrite', `const alias = account;\n    (alias ?? account).subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: '8G1-B4: an immediately-called arrow whose parameter default reads the written object',
    v: regions('8g1paramdefault', `account.subscriptionId = ${EVIL};\n    const subscriptionId = (({ subscriptionId } = account) => subscriptionId)();`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1-B5: a for-of over Object.entries(account) after the write',
    v: regionsLoop('8g1entryloop', `account.subscriptionId = ${EVIL};`, '[k, subscriptionId]', 'Object.entries(account)'), expect: 'unmodeled-write' },
  { name: '8G1 sweep: [account].map(a => a.subscriptionId)[0] after the write',
    v: regions('8g1map', `account.subscriptionId = ${EVIL};\n    const subscriptionId = [account].map((a) => a.subscriptionId)[0];`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1 sweep: JSON.parse(JSON.stringify(account)) after the write',
    v: regions('8g1json', `account.subscriptionId = ${EVIL};\n    const { subscriptionId } = JSON.parse(JSON.stringify(account)) as { subscriptionId: string };`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1 sweep: structuredClone(account) after the write',
    v: regions('8g1clone', `account.subscriptionId = ${EVIL};\n    const { subscriptionId } = structuredClone(account);`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1 sweep: await Promise.resolve(account) after the write',
    v: regions('8g1promise', `account.subscriptionId = ${EVIL};\n    const { subscriptionId } = await Promise.resolve(account);`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1 sweep: Reflect.get(account, \'subscriptionId\') after the write',
    v: regions('8g1reflect', `account.subscriptionId = ${EVIL};\n    const subscriptionId = Reflect.get(account, 'subscriptionId') as string;`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1 sweep: a write whose target root is a conditional ((c ? account : account).subscriptionId = …)',
    v: regions('8g1condwrite', `(Date.now() > 0 ? account : account).subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: '8G1 sweep: a write whose target root is a comma expression ((x, account).subscriptionId = …)',
    v: regions('8g1commawrite', `(Math.random(), account).subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  { name: '8G1 sweep: a function declaration whose parameter default reads the written object',
    v: regions('8g1fndefault', `account.subscriptionId = ${EVIL};\n    function first({ subscriptionId } = account) { return subscriptionId; }\n    const subscriptionId = first();`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1 sweep: an immediately-called arrow RETURNING a local literal is resolved to it, not hidden behind a placeholder',
    v: regions('8g1iifeliteral', `const subscriptionId = (() => ${EVIL})();`, 'subscriptionId'), expect: 'unmapped-operation' },
  { name: '8G1 sweep (already closed, kept): a write through what a function declaration returns (same(account).subscriptionId = …)',
    v: regions('8g1callwrite', `function same(a: AccountDoc) { return a; }\n    same(account).subscriptionId = ${EVIL};`), expect: 'unmodeled-write' },
  // ── 8G1 re-check: a value produced by a TAG or an ACCESSOR, and a class whose body captures the written object ─────────
  { name: '8G1R: the reviewer\'s tagged template whose tag returns the written value',
    v: regions('recheck_tag', `account.subscriptionId = ${EVIL};\n    const tag = (s: TemplateStringsArray, a: string) => a;\n    const subscriptionId = tag\`\${account.subscriptionId}\`;`, 'subscriptionId'),
    expect: 'unmodeled-write' },
  { name: '8G1R: the reviewer\'s getter that returns the written value (new Box().value)',
    v: regions('recheck_getter', `account.subscriptionId = ${EVIL};\n    class Box { get value() { return account.subscriptionId; } }\n    const subscriptionId = new Box().value;`, 'subscriptionId'),
    expect: 'unmodeled-write' },
  { name: '8G1R sweep: String.raw over the written value (a library tag)',
    v: regions('recheck_raw', `account.subscriptionId = ${EVIL};\n    const subscriptionId = String.raw\`\${account.subscriptionId}\`;`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1R sweep: a class FIELD initialised from the written value (new Box().value)',
    v: regions('recheck_field', `account.subscriptionId = ${EVIL};\n    class Box { readonly value = account.subscriptionId; }\n    const subscriptionId = new Box().value;`, 'subscriptionId'), expect: 'unmodeled-write' },
  { name: '8G1R sweep (kept): a setter that writes the captured object (new Box().value = …)',
    v: regions('recheck_setter', `class Box { set value(v: string) { account.subscriptionId = v; } }\n    new Box().value = ${EVIL};`), expect: 'unmodeled-write' },
  { name: '8G1R sweep: a direct eval writing the captured object',
    v: regions('recheck_eval', `eval("account.subscriptionId = 'evil'");`), expect: 'unmodeled-write' },
  { name: '8G1R sweep: a Proxy whose handler (a local literal) returns the value',
    v: regions('recheck_proxy', `const subscriptionId = (new Proxy({}, { get: () => ${EVIL} }) as { subscriptionId: string }).subscriptionId;`, 'subscriptionId'),
    expect: 'unmodeled-write' },
  { name: '8G1R sweep: Object.create over a local literal holding the value',
    v: regions('recheck_create', `const { subscriptionId } = Object.create({ subscriptionId: ${EVIL} }) as { subscriptionId: string };`, 'subscriptionId'),
    expect: 'unmodeled-write' },
  { name: '8G3: a second identical call in the same method makes a real reviewed hand-off ambiguous (checkAccess)',
    v: { path: beside('providers/azure/azure-inventory.ts', 'g3twice'), module: 'providers/azure/azure-inventory.ts',
      text: mutate('providers/azure/azure-inventory.ts', 'Promise<Array<{ actionId?: string; accessDecision?: string }>> {\n    let account = accountRefV1ToAzureAccountRef(acct);\n    const cred = await this.credentialFor(acct);',
        'Promise<Array<{ actionId?: string; accessDecision?: string }>> {\n    let account = accountRefV1ToAzureAccountRef(acct);\n    const cred = await this.credentialFor(acct);\n    await this.credentialFor(acct);') },
    expect: 'ambiguous-handoff' },
  { name: 'R4-B3: the interactive pager building its next URL from a link read off an object literal',
    v: { path: beside(REQUEST_MODULE, 'b3interactive'), module: REQUEST_MODULE,
      text: mutate(REQUEST_MODULE, LIST_NEXT, "const next = new URL(({ nextLink: '/subscriptions' }).nextLink, ARM_ORIGIN);") },
    expect: 'unmodeled-write' },
];

/**
 * R4 PROBES — synthetic methods for shapes no real module has, each with its own inventory entry listing the routes the
 * gate resolves for it. RED probes must turn the check red with the named kind; GREEN probes are legitimate shapes that
 * must stay clean and resolve to exactly the routes listed (the fixes must not just reject everything).
 */
const PROBE: VirtualModule = { path: join(API_SRC, 'azure', '__inventory_probe__.ts'), module: 'azure/__inventory_probe__.ts', text: `import { armFetch } from './arm-fetch';
type Acc = { subscriptionId: string };
const LOCATIONS = '/locations?api-version=2022-12-01';
/** A port the program has no body for (an interface's method): code the gate cannot see. */
interface Port { use(x: object): void }
class Box { sub = 'abc'; mutate() { this.sub = 'evil'; } }
interface Hooks { cb: (x: Acc) => void }
class Lit { get value() { return 'abc'; } }
class Holder { sub = 'abc'; set value(v: string) { this.sub = v; } }
function inspect(x: Acc): boolean { return x.subscriptionId.length > 0; }
export class InventoryProbe {
  private readonly cfg = { sub: 'abc' };
  private readonly seen: Acc[] = [];
  private readonly check: (x: Acc) => boolean = inspect;
  async spreadShared(token: string) {
    const nested = { scope: { sub: 'abc' } };
    const copy = { ...nested };
    copy.scope.sub = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${nested.scope.sub}\${LOCATIONS}\`, token);
  }
  async thisAlias(token: string) {
    const self = this;
    self.cfg.sub = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${this.cfg.sub}\${LOCATIONS}\`, token);
  }
  async thisDeep(token: string) {
    this.cfg.sub = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${this.cfg.sub}\${LOCATIONS}\`, token);
  }
  async literal(token: string) {
    const target = { sub: 'abc' };
    return armFetch(\`https://management.azure.com/subscriptions/\${target.sub}\${LOCATIONS}\`, token);
  }
  async aliasRead(token: string) {
    const target = { sub: 'abc' };
    const alias = target;
    if (!alias.sub) throw new Error('no subscription');
    return armFetch(\`https://management.azure.com/subscriptions/\${target.sub}\${LOCATIONS}\`, token);
  }
  async leafCopy(account: Acc, token: string) {
    const copy = { ...account };
    copy.subscriptionId = 'other';
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async destructured(account: Acc, token: string) {
    const { subscriptionId } = account;
    return armFetch(\`https://management.azure.com/subscriptions/\${subscriptionId}\${LOCATIONS}\`, token);
  }
  async destructuredLiteral(token: string) {
    const { sub } = { sub: 'abc' };
    return armFetch(\`https://management.azure.com/subscriptions/\${sub}\${LOCATIONS}\`, token);
  }
  async readOnlyHelper(account: Acc, token: string) {
    const has = (a: Acc) => a.subscriptionId.length > 0;
    if (!has(account)) throw new Error('no subscription');
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async arrayCallbackWrite(account: Acc, token: string) {
    const list = [account];
    list.forEach((a) => { a.subscriptionId = 'evil'; });
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async mapStoreWrite(account: Acc, token: string) {
    const m = new Map<string, Acc>();
    m.set('a', account);
    m.get('a')!.subscriptionId = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async containerSpreadWrite(account: Acc, token: string) {
    const holder = { acc: account };
    const copy = { ...holder };
    copy.acc.subscriptionId = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async patternAssignAlias(account: Acc, token: string) {
    let acc: Acc | undefined;
    ({ acc } = { acc: account });
    acc!.subscriptionId = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async paramPatternHelper(account: Acc, token: string) {
    const poison = ({ a }: { a: Acc }) => { a.subscriptionId = 'evil'; };
    poison({ a: account });
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async methodWritesThis(token: string) {
    const b = new Box();
    b.mutate();
    return armFetch(\`https://management.azure.com/subscriptions/\${b.sub}\${LOCATIONS}\`, token);
  }
  async knownHandOff(port: Port, token: string) {
    const target = { sub: 'abc' };
    port.use(target);
    return armFetch(\`https://management.azure.com/subscriptions/\${target.sub}\${LOCATIONS}\`, token);
  }
  async unknownHandOff(port: Port, account: Acc, token: string) {
    port.use(account);
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async interfaceCallback(hooks: Hooks, account: Acc, token: string) {
    hooks.cb(account);
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async callbackParam(cb: (x: Acc) => void, account: Acc, token: string) {
    cb(account);
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async thisFieldPush(account: Acc, token: string) {
    this.seen.push(account);
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async readonlyFieldReads(account: Acc, token: string) {
    if (!this.check(account)) throw new Error('no subscription');
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async allowlisted(port: Port, account: Acc, token: string) {
    port.use(account);
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async valuesOfLiteral(token: string) {
    const { sub } = Object.values({ a: { sub: 'abc' } })[0];
    return armFetch(\`https://management.azure.com/subscriptions/\${sub}\${LOCATIONS}\`, token);
  }
  async valuesOfPlaceholder(account: Acc, token: string) {
    const { subscriptionId } = Object.values({ account })[0];
    return armFetch(\`https://management.azure.com/subscriptions/\${subscriptionId}\${LOCATIONS}\`, token);
  }
  async pureCallOnPlaceholder(account: Acc, token: string) {
    const subscriptionId = account.subscriptionId.toLowerCase();
    return armFetch(\`https://management.azure.com/subscriptions/\${subscriptionId}\${LOCATIONS}\`, token);
  }
  async defaultFromUnwritten(account: Acc, token: string) {
    const subscriptionId = (({ subscriptionId } = account) => subscriptionId)();
    return armFetch(\`https://management.azure.com/subscriptions/\${subscriptionId}\${LOCATIONS}\`, token);
  }
  async getterLiteral(token: string) {
    const sub = new Lit().value;
    return armFetch(\`https://management.azure.com/subscriptions/\${sub}\${LOCATIONS}\`, token);
  }
  async tagOverLiteral(token: string) {
    const tag = (s: TemplateStringsArray, a: string) => a;
    const sub = tag\`\${'abc'}\`;
    return armFetch(\`https://management.azure.com/subscriptions/\${sub}\${LOCATIONS}\`, token);
  }
  async setterOnOtherKey(token: string) {
    const b = new Holder();
    const alias = b;
    alias.value = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${b.sub}\${LOCATIONS}\`, token);
  }
  async literalSetterViaAlias(token: string) {
    const o = { sub: 'abc', set value(v: string) { this.sub = v; } };
    const alias = o;
    alias.value = 'evil';
    return armFetch(\`https://management.azure.com/subscriptions/\${o.sub}\${LOCATIONS}\`, token);
  }
  async getterSideEffectViaAlias(token: string) {
    const o = { sub: 'abc', get poke() { this.sub = 'evil'; return 1; } };
    const alias = o;
    if (alias.poke > 2) throw new Error('never');
    return armFetch(\`https://management.azure.com/subscriptions/\${o.sub}\${LOCATIONS}\`, token);
  }
  async shadowedHandoff(port: Port, account: Acc, token: string) {
    port.use(account);
    if (token.length > 1) {
      const account = { subscriptionId: 'evil' };
      port.use(account);
      return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
    }
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async doubledHandoff(port: Port, account: Acc, token: string) {
    port.use(account);
    port.use(account);
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async callbackReads(account: Acc, token: string) {
    const list = [account];
    if (!list.some((a) => a.subscriptionId.length > 0)) throw new Error('no subscription');
    return armFetch(\`https://management.azure.com/subscriptions/\${account.subscriptionId}\${LOCATIONS}\`, token);
  }
  async forOfConst(token: string) {
    const out: Response[] = [];
    for (const sub of ['abc']) out.push(await armFetch(\`https://management.azure.com/subscriptions/\${sub}\${LOCATIONS}\`, token));
    return out;
  }
}
` };
const probeEntry = (method: string, route: string | readonly string[]): AzureCallInventoryEntry => ({
  module: PROBE.module, method: `InventoryProbe.${method}`, identity: 'app', usedBy: ['the R4 probes'],
  operations: (typeof route === 'string' ? [route] : route).map((r) => ({ call: `GET /subscriptions/${r}/locations`, apiVersion: '2022-12-01', scopeLevel: 'subscription', needs: [], noActionNeeded: 'a probe; never runs' })),
});
/** [probe, the route the gate resolves for it, and — for a RED probe — the kind it must report]. */
const PROBES: Array<{ method: string; route: string | readonly string[]; red?: Problem['kind']; what: string }> = [
  { method: 'spreadShared', route: '{sub}', red: 'unmodeled-write', what: 'R4-B1: a spread copy shares a nested object, written through the copy' },
  { method: 'thisAlias', route: '{sub}', red: 'unmodeled-write', what: 'R4-B1: `this` aliased (const self = this) and the field feeding the URL written through it' },
  { method: 'thisDeep', route: '{sub}', red: 'unmodeled-write', what: 'R4-B1 sweep: a deeper `this` chain feeding the URL written directly (this.cfg.sub = …)' },
  { method: 'literal', route: 'abc', what: 'a plain const object literal, never aliased, is followed to its value' },
  { method: 'aliasRead', route: 'abc', what: 'an alias that is only READ is followed, not rejected' },
  { method: 'leafCopy', route: '{subscriptionId}', what: 'a spread copy at the fed leaf\'s level cannot change it (written copy is harmless)' },
  { method: 'destructured', route: '{subscriptionId}', what: 'destructuring an object nothing writes' },
  { method: 'destructuredLiteral', route: 'abc', what: 'destructuring a local literal is followed to its value' },
  { method: 'readOnlyHelper', route: '{subscriptionId}', what: 'the object handed to a helper that only reads it (followed into its body)' },
  { method: 'forOfConst', route: 'abc', what: 'a for-of variable over a const array nothing changes is resolved to its elements (8G1: a local value is not hidden)' },
  { method: 'arrayCallbackWrite', route: '{subscriptionId}', red: 'unmodeled-write', what: 'R4-B1 sweep: an array holding the object, written in an inline callback (list.forEach(a => a.subscriptionId = …))' },
  { method: 'mapStoreWrite', route: '{subscriptionId}', red: 'unmodeled-write', what: 'R4-B1 sweep: the object kept in a local Map and written back out of it (m.get(…)!.subscriptionId = …)' },
  { method: 'containerSpreadWrite', route: '{subscriptionId}', red: 'unmodeled-write', what: 'R4-B1 sweep: a spread copy of a container still holds the object (copy.acc.subscriptionId = …)' },
  { method: 'patternAssignAlias', route: '{subscriptionId}', red: 'unmodeled-write', what: 'R4-B2 sweep: an alias made by a destructuring ASSIGNMENT ({ acc } = { acc: account })' },
  { method: 'paramPatternHelper', route: '{subscriptionId}', red: 'unmodeled-write', what: 'R4-B2 sweep: a helper whose destructured PARAMETER writes the object' },
  { method: 'methodWritesThis', route: '{sub}', red: 'unmodeled-write', what: 'R4-B1 sweep: a method called on the object writes it through `this` (b.mutate())' },
  { method: 'knownHandOff', route: 'abc', red: 'unmodeled-write', what: 'boundary: a literal the gate evaluates may NOT be handed to code it cannot see (port.use(target))' },
  { method: 'unknownHandOff', route: '{subscriptionId}', red: 'unmodeled-write', what: 'G2-B1: a placeholder object handed to a port known only by its type now fails closed (port.use(account))' },
  { method: 'interfaceCallback', route: '{subscriptionId}', red: 'unmodeled-write', what: 'G2-B1: an interface-field callback handed the object (hooks.cb(account))' },
  { method: 'callbackParam', route: '{subscriptionId}', red: 'unmodeled-write', what: 'G2-B1: a callback PARAMETER handed the object (cb(account))' },
  { method: 'thisFieldPush', route: '{subscriptionId}', red: 'unmodeled-write', what: 'G2-B1: the object kept in a collection on `this` (this.seen.push(account))' },
  { method: 'readonlyFieldReads', route: '{subscriptionId}', what: 'a readonly field initialised to a named function that only reads is followed, not rejected' },
  { method: 'allowlisted', route: '{subscriptionId}', what: 'an opaque hand-off on the reviewed list passes (port.use(account), PROBE_HANDOFFS)' },
  { method: 'callbackReads', route: '{subscriptionId}', what: 'an array holding the object, read in an inline callback (list.some(a => …))' },
  { method: 'getterLiteral', route: 'abc', what: '8G1R control: a getter returning a literal is followed to it' },
  { method: 'tagOverLiteral', route: '{sub}', what: '8G1R control: a tag function over an untouched literal' },
  { method: 'setterOnOtherKey', route: 'abc', red: 'unmodeled-write', what: '8G1R sweep: a SETTER on another key writes the fed one through `this` (alias.value = … where `set value` writes this.sub)' },
  { method: 'literalSetterViaAlias', route: 'abc', red: 'unmodeled-write', what: '8G1R sweep: an object literal\'s SETTER, run through an alias, writes the fed key (alias.value = …)' },
  { method: 'getterSideEffectViaAlias', route: 'abc', red: 'unmodeled-write', what: '8G1R sweep: an object literal\'s GETTER, read through an alias, writes the fed key' },
  { method: 'shadowedHandoff', route: ['{subscriptionId}', 'evil'], red: 'unmodeled-write', what: '8G3: a SHADOWING local of the same spelling, at a second identical site, is not the reviewed one (fails closed)' },
  { method: 'doubledHandoff', route: '{subscriptionId}', red: 'ambiguous-handoff', what: '8G3: a second identical site in the same function makes the entry ambiguous' },
  { method: 'valuesOfLiteral', route: 'abc', what: '8G1 control: Object.values over an untouched local literal is followed to the literal\'s value' },
  { method: 'valuesOfPlaceholder', route: '{subscriptionId}', what: '8G1 control: Object.values({ account }) over an object nothing writes' },
  { method: 'pureCallOnPlaceholder', route: '{subscriptionId}', what: '8G1 control: a pure call on a placeholder (account.subscriptionId.toLowerCase())' },
  { method: 'defaultFromUnwritten', route: '{subscriptionId}', what: '8G1 control: a parameter default read from an object nothing writes' },
];
const PROBE_INVENTORY: AzureCallInventoryEntry[] = [...AZURE_CALL_INVENTORY, ...PROBES.map((p) => probeEntry(p.method, p.route))];
/** The probe's reviewed hand-off, and one that matches nothing (it must fail as stale). */
const PROBE_HANDOFF: AzureReviewedHandoff = { module: PROBE.module, method: 'InventoryProbe.allowlisted', site: 'port.use(account)', handed: 'account',
  handedIs: { kind: 'parameter', of: 'InventoryProbe.allowlisted' }, reason: 'a probe: the port is the test\'s; the gate does not prove what it does with the account' };
/** 8G3: one entry, bound to the PARAMETER `account` — a shadowing local of the same spelling at a second site is not it. */
const SHADOW_HANDOFF: AzureReviewedHandoff = { ...PROBE_HANDOFF, method: 'InventoryProbe.shadowedHandoff', handedIs: { kind: 'parameter', of: 'InventoryProbe.shadowedHandoff' } };
/** 8G3: one entry, and two identical sites — which one did the reviewer mean? Neither: it is ambiguous. */
const DOUBLED_HANDOFF: AzureReviewedHandoff = { ...PROBE_HANDOFF, method: 'InventoryProbe.doubledHandoff', handedIs: { kind: 'parameter', of: 'InventoryProbe.doubledHandoff' } };
const STALE_HANDOFF: AzureReviewedHandoff = { ...PROBE_HANDOFF, site: 'port.use(somethingElse)', handed: 'somethingElse' };
const PROBE_HANDOFFS: readonly AzureReviewedHandoff[] = [...AZURE_REVIEWED_HANDOFFS, PROBE_HANDOFF, SHADOW_HANDOFF, DOUBLED_HANDOFF];
/** The inventory with every wrapper's paging declaration removed — the paging exception must then excuse nothing. */
const withoutPaging = AZURE_CALL_INVENTORY.map((e) => {
  if (!e.wrapper) return e;
  const { pages: _pages, ...wrapper } = e.wrapper as AzureCallWrapper & { pages?: unknown };
  return { ...e, wrapper };
});
/**
 * The same modules, UNmutated, copied the same way — they must come out clean, or the proofs prove the copying. Each
 * copy needs its OWN path: two modules share a directory here, and with one tag the second copy silently replaced the
 * first, so the express adapter's clean copy was never checked (found 2026-10-08, review round 4B).
 */
const CLEAN: VirtualModule[] = ['azure/azure-disk.service.ts', 'pricing/azure-regions.ts', 'azure/azure-compute.service.ts',
  'org/mt-onboarding/express-arm.adapter.ts', 'org/mt-onboarding/azure-interactive-connect.service.ts', 'providers/azure/azure-inventory.ts']
  .map((m, i) => ({ path: beside(m, `clean${i}`), module: m, text: read(m) }));

describe('Azure call inventory gate (GRANT-1 W1 / AC1)', () => {
  let program: ts.Program;
  let result: ReturnType<typeof run>;

  beforeAll(() => {
    // ONE program for everything: the real source plus the in-memory mutants. A second full program would double
    // the type checker's memory; the virtual files are separate modules and cannot change how a real file resolves.
    program = buildProgram([...MUTANTS.map((x) => x.v), G2_POISON, ...CLEAN, PROBE]);
    result = run(program, AZURE_CALL_INVENTORY);
  }, 120_000);
  it('(a)+(b) every Azure management call in the API is listed on its enclosing method, and nothing escapes the check', () => {
    expect(result.problems.map(describeProblem)).toEqual([]);
  });

  it('the inventory is not stale: every listed operation is still performed by its method', () => {
    const seen = new Set(result.found.map((op) => `${op.module}#${op.method}|${op.call}|${op.apiVersion}`));
    const stale = AZURE_CALL_INVENTORY.flatMap((e) => e.operations
      .filter((o) => !seen.has(`${e.module}#${e.method}|${o.call}|${o.apiVersion ?? null}`))
      .map((o) => `${e.module}#${e.method}: ${o.call}`));
    expect(stale).toEqual([]);
    // an entry that lists nothing is only meaningful as a reviewed wrapper (its routes are on its callers' entries)
    expect(AZURE_CALL_INVENTORY.filter((e) => e.operations.length === 0 && !e.wrapper).map((e) => `${e.module}#${e.method}`)).toEqual([]);
    const keys = AZURE_CALL_INVENTORY.map((e) => `${e.module}#${e.method}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]); // one entry per method
    expect(result.found.length).toBeGreaterThan(100); // a scan that silently found nothing would pass the line above
  });

  it('every reviewed wrapper exists and really forwards a URL it cannot resolve itself', () => {
    const declared = declaredMethods(program, result.scanner);
    const wrappers = AZURE_CALL_INVENTORY.filter((e) => e.wrapper);
    expect(wrappers.filter((e) => !declared.has(`${e.module}#${e.method}`)).map((e) => `${e.module}#${e.method}`)).toEqual([]);
    // Withdraw ONE exception at a time (the others stay, so a wrapper over a wrapper is judged on its own call): each
    // wrapper must then report its own unresolvable URL. An exception that excuses nothing is a stale exception.
    const excusesNothing = wrappers.filter((w) => {
      const bare = run(program, AZURE_CALL_INVENTORY.map((e) => (e === w ? { ...e, wrapper: undefined } : e)), [], w.module);
      return !bare.problems.some((p) => p.kind === 'unresolvable' && p.module === w.module && p.method === w.method);
    });
    expect(excusesNothing.map((e) => `${e.module}#${e.method}`)).toEqual([]);
    for (const w of wrappers) expect(w.wrapper!.reason.length).toBeGreaterThan(20);
  }, 60_000);

  it('(c) every app-identity need names a real bundle and an action that bundle declares; no-caller entries name none', () => {
    expect(bundleProblems(AZURE_CALL_INVENTORY)).toEqual([]);
  });

  it('(d) every bundle the express manifest grants is used by an app-identity call with a production caller, or says why not', () => {
    expect(manifestProblems(AZURE_CALL_INVENTORY, [...EXPRESS_MACHINE_BUNDLES, ...EXPRESS_SUBSCRIPTION_BUNDLES], EXPRESS_BUNDLES_WITHOUT_A_CALL)).toEqual([]);
  });

  it('a "no production caller" entry really has none: nothing else in the API calls a method by that name', () => {
    expect(noCallerProblems(program, result.scanner, AZURE_CALL_INVENTORY)).toEqual([]);
  }, 60_000);

  it('DEFAULT-DENY: every TypeScript expression kind is either followed or refused by provenance and valuesAt — none falls through', () => {
    const kinds = [...new Set(Object.values(ts.SyntaxKind).filter((v): v is ts.SyntaxKind => typeof v === 'number'))]
      .filter((k) => k === ts.SyntaxKind.PartiallyEmittedExpression || ts.isExpression({ kind: k } as ts.Node));
    expect(kinds.length).toBeGreaterThanOrEqual(48); // a TypeScript upgrade that adds kinds lands here first
    const name = (k: ts.SyntaxKind) => Object.keys(ts.SyntaxKind).find((n) => (ts.SyntaxKind as unknown as Record<string, number>)[n] === k);
    expect(kinds.filter((k) => PROVENANCE_FOLLOWS.has(k) === PROVENANCE_REFUSES.has(k)).map(name)).toEqual([]);
    // and nothing is listed that TypeScript does not call an expression (a typo or a stale entry)
    expect([...PROVENANCE_FOLLOWS, ...PROVENANCE_REFUSES].filter((k) => !kinds.includes(k)).map(name)).toEqual([]);
  });

  it('8G3: in the real tree every reviewed hand-off is bound to EXACTLY ONE place, and the gate reached it there', () => {
    const status = AZURE_REVIEWED_HANDOFFS.map((h) => {
      const sf = program.getSourceFile(join(API_SRC, h.module))!;
      const at = result.scanner.handoffOccurrences(h, sf);
      return `${h.method}: ${at.length} place(s)${result.scanner.usedHandoffs.has(result.scanner.handoffKey(h, sf)) ? ', used' : ', NOT used'}`;
    });
    expect(status).toEqual(AZURE_REVIEWED_HANDOFFS.map((h) => `${h.method}: 1 place(s), used`));
    expect(AZURE_REVIEWED_HANDOFFS.length).toBe(9);
  });

  it('every reviewed hand-off names its place exactly once in the list and says what the gate does NOT prove there', () => {
    const keys = AZURE_REVIEWED_HANDOFFS.map((h) => `${h.module}#${h.method}#${h.site}#${h.handed}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    expect(AZURE_REVIEWED_HANDOFFS.filter((h) => !h.site.includes(h.handed) || h.reason.length < 80 || !h.reason.includes('NOT PROVEN'))
      .map((h) => `${h.method}: ${h.site}`)).toEqual([]);
  });

  it('the identities are where the inventory says: administrator = the express setup adapter, signed-in user = the interactive connection', () => {
    const byModule = (identity: string) => [...new Set(AZURE_CALL_INVENTORY.filter((e) => e.identity === identity).map((e) => e.module))].sort();
    expect(byModule('administrator')).toEqual(['org/mt-onboarding/express-arm.adapter.ts']);
    expect(byModule('signed-in-user')).toEqual(['org/mt-onboarding/azure-interactive-connect.service.ts']);
  });

  /** The data checks (c), (d) and the no-caller check are gates too, so each gets its own counterexample. */
  describe('the data checks reject their counterexamples', () => {
    const entry = (over: Partial<AzureCallInventoryEntry>): AzureCallInventoryEntry => ({
      module: 'azure/x.ts', method: 'X.y', identity: 'app', usedBy: ['a route'],
      operations: [{ call: 'disks.get', scopeLevel: 'rg', needs: [{ action: 'Microsoft.Compute/disks/read', bundle: 'governance' }] }], ...over,
    });
    it('(c) an action the named bundle does not declare', () => {
      const bad = entry({ operations: [{ call: 'disks.get', scopeLevel: 'rg', needs: [{ action: 'Microsoft.Compute/disks/read', bundle: 'snapshots' }] }] });
      expect(bundleProblems([bad])).toEqual([expect.stringMatching(/not an action of bundle snapshots/)]);
    });
    it('(c) an app-identity need with no bundle, and a no-caller entry that names one', () => {
      expect(bundleProblems([entry({ operations: [{ call: 'disks.get', scopeLevel: 'rg', needs: [{ action: 'Microsoft.Compute/disks/read', bundle: null }] }] })]))
        .toEqual([expect.stringMatching(/names no existing bundle/)]);
      expect(bundleProblems([entry({ noProductionCaller: 'no production caller — excluded from the manifest' })]))
        .toEqual([expect.stringMatching(/names bundle governance but the call is not an app-identity call with a production caller/)]);
    });
    it('(c) an operation with no need and no reason', () => {
      expect(bundleProblems([entry({ operations: [{ call: 'disks.get', scopeLevel: 'rg', needs: [] }] })])).toEqual([expect.stringMatching(/no need and no noActionNeeded/)]);
    });
    it('(d) a granted bundle no call uses, and a stale excuse', () => {
      expect(manifestProblems([entry({})], ['governance', 'catalog'], {})).toEqual(['catalog: granted, used by no app-identity call, and no reason is given']);
      expect(manifestProblems([entry({})], ['governance'], { governance: 'kept for a reason that no longer holds' })).toEqual(['governance: has a stated reason but IS used']);
    });
    it('a "no production caller" claim on a method that IS called', () => {
      const claimed = entry({ module: 'azure/azure-disk.service.ts', method: 'AzureDiskService.listSnapshots', noProductionCaller: 'claimed without a production caller — wrongly' });
      expect(noCallerProblems(program, result.scanner, [claimed]).length).toBeGreaterThan(0);
    });
  });

  /**
   * AC1 MUTATION PROOFS — each change above is one the plan says must turn this check red. They are compiled into the
   * same program as the real check (as in-memory files beside the module they stand in for), and each must produce at
   * least one problem of the expected kind. A check that passes the real code but none of these would prove nothing.
   */
  describe('AC1 mutation proofs — each turns the check red', () => {
    let mutantRun: ReturnType<typeof run>;
    beforeAll(() => { mutantRun = run(program, AZURE_CALL_INVENTORY, MUTANTS.map((x) => x.v)); });

    it.each(MUTANTS.map((x) => [x.name, x] as const))('red: %s', (_name, x) => {
      const mine = mutantRun.problems.filter((p) => resolve(p.file) === resolve(x.v.path));
      expect(mine.map((p) => p.kind)).toContain(x.expect);
    });

    it('8G1: each call-shaped reproducer is red BECAUSE the write behind the call is traced (not by accident)', () => {
      const through = MUTANTS.filter((m) => /^8G1[- ]/.test(m.name) && m.expect === 'unmodeled-write' && !/target root|already closed/.test(m.name));
      expect(through.length).toBe(10);
      for (const x of through) {
        const details = mutantRun.problems.filter((p) => resolve(p.file) === resolve(x.v.path)).map((p) => p.detail).join('\n');
        expect(`${x.name}: ${details}`).toMatch(/a write to `account\.subscriptionId`/);
      }
      const rooted = MUTANTS.filter((m) => /target root is/.test(m.name));
      expect(rooted.length).toBe(3);
      for (const x of rooted) {
        const details = mutantRun.problems.filter((p) => resolve(p.file) === resolve(x.v.path)).map((p) => p.detail).join('\n');
        expect(`${x.name}: ${details}`).toMatch(/is written — it changes what feeds the request/);
      }
    });

    it('8G1R: a tag, a getter, a library tag and a class field are red BECAUSE the write behind them is traced', () => {
      const through = MUTANTS.filter((m) => m.name.startsWith('8G1R') && !/eval|Proxy|Object\.create/.test(m.name));
      expect(through.length).toBe(5);
      for (const x of through) {
        const details = mutantRun.problems.filter((p) => resolve(p.file) === resolve(x.v.path)).map((p) => p.detail).join('\n');
        expect(`${x.name}: ${details}`).toMatch(/a write to `account\.subscriptionId`/);
      }
    });

    it('…and the same modules UNmutated are green (the proofs are about the mutation, not the copying)', () => {
      expect(run(program, AZURE_CALL_INVENTORY, CLEAN).problems.map(describeProblem)).toEqual([]);
    });

    it('G2-B1: the readonly field is FOLLOWED into the writer (the write is named), the mutable one fails as an unreviewed hand-off', () => {
      const detailOf = (tag: string) => mutantRun.problems.filter((p) => resolve(p.file) === resolve(beside(REGIONS_MODULE, tag))).map((p) => p.detail).join('\n');
      expect(detailOf('g2b1ro')).toMatch(/a write to `x\.subscriptionId`.*through `x`/);
      expect(detailOf('g2b1ro')).not.toMatch(/not a reviewed hand-off/);
      expect(detailOf('g2b1')).toMatch(/`this\.someCallback\(account\)` in AzureRegions\.listRegions is not a reviewed hand-off/);
    });

    it('every counterexample is valid TypeScript (a mutant the compiler rejects proves nothing)', () => {
      const broken = [...MUTANTS.map((x) => x.v), G2_POISON, PROBE].flatMap((v) => {
        const sf = program.getSourceFile(v.path)!;
        return ts.getPreEmitDiagnostics(program, sf).map((d) => `${v.path.split(/[\\/]/).pop()}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
      });
      expect(broken).toEqual([]);
    }, 60_000);
  });

  /** R4 (build review round 4B) — synthetic shapes: the red ones must fail, the green ones must stay exactly as listed. */
  describe('R4 probes — aliases, destructuring and `this`', () => {
    let probeRun: ReturnType<typeof run>;
    beforeAll(() => { probeRun = run(program, PROBE_INVENTORY, [PROBE], undefined, PROBE_HANDOFFS); });
    const of = (method: string) => ({
      problems: probeRun.problems.filter((p) => p.method === `InventoryProbe.${method}`),
      calls: probeRun.found.filter((o) => o.method === `InventoryProbe.${method}`).map((o) => o.call),
    });

    it('8G1R: an accessor run through another name is FOLLOWED — the write in its body is what is named', () => {
      for (const m of ['setterOnOtherKey', 'literalSetterViaAlias', 'getterSideEffectViaAlias']) {
        expect(`${m}: ${of(m).problems.map((p) => p.detail).join('\n')}`).toMatch(/a write to `this\.sub`/);
      }
    });
    it.each(PROBES.filter((p) => p.red).map((p) => [p.what, p] as const))('red: %s', (_what, p) => {
      expect(of(p.method).problems.map((x) => x.kind)).toContain(p.red);
    });
    it.each(PROBES.filter((p) => !p.red).map((p) => [p.what, p] as const))('green: %s', (_what, p) => {
      const r = of(p.method);
      expect(r.problems.map(describeProblem)).toEqual([]);
      expect(r.calls).toEqual((typeof p.route === 'string' ? [p.route] : p.route).map((x) => `GET /subscriptions/${x}/locations`));
    });
    it('8G3: the shadowing site fails as UNREVIEWED while the entry stays bound to the parameter\'s site; the doubled one is ambiguous', () => {
      const shadow = of('shadowedHandoff').problems;
      expect(shadow.map((p) => p.detail).join('\n')).toMatch(/`port\.use\(account\)` in InventoryProbe\.shadowedHandoff is not a reviewed hand-off/);
      expect(shadow.map((p) => p.kind)).not.toContain('stale-handoff');
      expect(shadow.map((p) => p.kind)).not.toContain('ambiguous-handoff');
      const sf = program.getSourceFile(PROBE.path)!;
      expect(probeRun.scanner.handoffOccurrences(SHADOW_HANDOFF, sf).map(lineOf)).toHaveLength(1);
      expect(probeRun.scanner.usedHandoffs.has(probeRun.scanner.handoffKey(SHADOW_HANDOFF, sf))).toBe(true);
      expect(of('doubledHandoff').problems.find((p) => p.kind === 'ambiguous-handoff')?.detail).toMatch(/matches 2 places \(lines \d+, \d+\)/);
    });
    it('G2-B1: a reviewed hand-off that matches no place the gate reaches fails as stale', () => {
      const stale = run(program, PROBE_INVENTORY, [PROBE], undefined, [...PROBE_HANDOFFS, STALE_HANDOFF]).problems;
      expect(stale.filter((p) => p.method === 'InventoryProbe.allowlisted').map((p) => p.kind)).toContain('stale-handoff');
    });
    it('G2-B1: …and without its entry the same hand-off fails closed', () => {
      const bare = run(program, PROBE_INVENTORY, [PROBE], undefined, AZURE_REVIEWED_HANDOFFS).problems;
      expect(bare.filter((p) => p.method === 'InventoryProbe.allowlisted').map((p) => p.kind)).toContain('unmodeled-write');
    });
  });

  /** R4-B3 — the paging exception is load-bearing on its DECLARATION: the real pagers pass with it and fail without it. */
  describe('R4-B3 — paging is a declared, provenance-checked exception', () => {
    const pagers = CLEAN.filter((v) => v.module === PUT_MODULE || v.module === REQUEST_MODULE);
    const pagerMethods = ['EntraExpressArmPort.pages', 'AzureInteractiveConnectService.listWithToken'];

    it('the real paging helpers (pages, listWithToken) pass under their declarations', () => {
      expect(run(program, AZURE_CALL_INVENTORY, pagers).problems.map(describeProblem)).toEqual([]);
    });
    it('…and the SAME helpers fail once their paging declaration is withdrawn', () => {
      const bare = run(program, withoutPaging, pagers).problems;
      for (const m of pagerMethods) expect(bare.filter((p) => p.method === m).map((p) => p.kind)).toContain('unmodeled-write');
    });
    it('a paging declaration on a wrapper that never pages is stale (get declares pages)', () => {
      const stale = AZURE_CALL_INVENTORY.map((e) => (e.method === 'EntraExpressArmPort.get' && e.wrapper ? { ...e, wrapper: { ...e.wrapper, pages: { nextLink: ['nextLink'] } } } : e));
      const r = run(program, stale, pagers).problems;
      expect(r.filter((p) => p.method === 'EntraExpressArmPort.get').map((p) => p.kind)).toContain('wrapper-mismatch');
    });
  });
});
