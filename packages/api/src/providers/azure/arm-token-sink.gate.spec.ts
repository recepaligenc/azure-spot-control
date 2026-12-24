/**
 * ONE SINK, AND A CHECK THAT CAN ACTUALLY HOLD IT.
 *
 * THE HISTORY MATTERS, because it is why this file is now three assertions instead of an ever-growing scanner.
 * A reviewer found that our paged ARM readers followed a `nextLink` **from the response body** while sending the
 * customer's ARM bearer token. I fixed the two readers it named; a later round found a THIRD; a later one found
 * that pinning the hostname still admitted `management.azure.com:4443`. I then wrote a source scan to catch the
 * class — and two more rounds found bypasses in the SCAN:
 *
 *   - it proved only that a read sat inside a `continuationLink(...)` call, which is ANCESTRY, not dataflow:
 *       continuationLink((raw = body.nextLink, 'https://management.azure.com/'));
 *       await fetch(raw as string, { headers: { Authorization: `Bearer ${token}` } });
 *     passes, and sends the unvalidated value;
 *   - `continuationLink(link, 'evil.example')` type-checked and permitted another origin;
 *   - its bearer detector was case-sensitive and silently MISSED a real site, reporting green over an omission;
 *   - it keyed sites by file#function and de-duplicated, so a second sink in a known function was invisible;
 *   - and its constant/validated classification was never compared by any assertion — dead metadata.
 *
 * The lesson is not "write a better scanner". It is that the property is a RUNTIME one, so the enforcement has to
 * be at runtime. `armFetch` validates the destination immediately before dispatch, so however a URL was computed,
 * aliased, laundered through a comma expression or produced by a shadowed helper, it is checked where it is used.
 *
 * That leaves this file one job a source scan CAN do: prove nothing else attaches an ARM bearer token. Three
 * assertions, each falsifiable, none of them trying to simulate dataflow.
 *
 * STILL NOT PROVEN (§1.3): a future module that mints its own token and calls `fetch` with a header spelled in a
 * way this scan does not recognise. The scan is a second line; `armFetch` is the first.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';

const SRC = join(__dirname, '..', '..');
/** The ONE file allowed to attach an ARM bearer token. */
const SINK = 'azure/arm-fetch.ts';
// Google has its own fixed-origin token sink; it cannot dispatch to Azure or arbitrary destinations.
const GOOGLE_SINK = 'providers/gcp/gcp-fetch.ts';
const AUTHORIZED_SINKS = new Set([SINK, GOOGLE_SINK]);

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (e.endsWith('.ts') && !e.endsWith('.spec.ts') && !e.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const parse = (f: string) => ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
const rel = (sf: ts.SourceFile) => relative(SRC, sf.fileName);
const line = (n: ts.Node, sf: ts.SourceFile) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

/**
 * WHAT THIS MATCHES, and why it is TWO rules rather than a longer list of header spellings.
 *
 * Round 14 showed the previous matcher was bypassable in ways no list closes:
 *   headers.authorization = `Bearer ${t}`;      headers['authorization'] = `Bearer ${t}`;
 *   headers['set']('authorization', …);         headers.set(AUTHORIZATION, …);
 *   new Headers([['authorization', `Bearer ${t}`]]);
 * and — the one that ends the approach — ALIASING:
 *   const credential = `Bearer ${t}`;  fetch(url, { headers: { authorization: credential } });
 * where the header's value is just an identifier. Deciding that syntactically is the dataflow problem again.
 *
 * So the check moves UPSTREAM of the header, to where the credential string is CONSTRUCTED. A `Bearer …` string
 * has to be built somewhere before it can be aliased, and that is a literal — visible, and not something an alias
 * can hide. Rule A catches the aliasing case at its origin; rule B still catches a header write that names
 * `authorization`, so the two together cover both "built here" and "attached here".
 */
function bearerLiterals(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  const walk = (n: ts.Node): void => {
    // Template and string literals only — a comment is not a node, so prose mentioning Bearer never matches and
    // this needs no "is it prose?" suppression (that suppression was itself a bypass in an earlier version).
    if ((ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isStringLiteral(n))
        && /\bbearer\b/i.test(n.getText(sf))) {
      // OAuth's grant URN and a token_type comparison are protocol metadata, not credential construction.
      // Exempt only these AST contexts; a plain 'bearer' prefix variable or Authorization write still fails.
      const parent = n.parent;
      const grantUrn = ts.isStringLiteral(n) && n.text === 'urn:ietf:params:oauth:grant-type:jwt-bearer'
        && ts.isPropertyAssignment(parent) && parent.name.getText(sf) === 'grant_type';
      const typeComparison = ts.isStringLiteral(n) && n.text === 'bearer' && ts.isBinaryExpression(parent)
        && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind)
        && parent.right === n && /^[a-zA-Z_$][\w$]*\.token_type\.toLowerCase\(\)$/.test(parent.left.getText(sf));
      if (!grantUrn && !typeComparison) hits.push(`${rel(sf)}:${line(n, sf)}`);
    }
    n.forEachChild(walk);
  };
  walk(sf);
  return hits;
}

/** Any write to a header named `authorization`, in every spelling round 14 listed. Value-agnostic on purpose. */
function authorizationWrites(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  const isAuth = (t: string | null) => t !== null && t.toLowerCase() === 'authorization';
  const nameText = (n: ts.Node | undefined): string | null => {
    if (!n) return null;
    if (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) return n.text;
    if (ts.isComputedPropertyName(n) && ts.isStringLiteralLike(n.expression)) return n.expression.text;
    return null;
  };
  const walk = (n: ts.Node): void => {
    const hit = () => hits.push(`${rel(sf)}:${line(n, sf)}`);
    if (ts.isPropertyAssignment(n) && isAuth(nameText(n.name))) hit();
    else if (ts.isShorthandPropertyAssignment(n) && isAuth(n.name.text)) hit();
    // `h.authorization = …` and `h['authorization'] = …` — assignment, not object construction.
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const l = n.left;
      if (ts.isPropertyAccessExpression(l) && isAuth(l.name.text)) hit();
      else if (ts.isElementAccessExpression(l) && ts.isStringLiteralLike(l.argumentExpression)
               && isAuth(l.argumentExpression.text)) hit();
    } else if (ts.isCallExpression(n)) {
      // `h.set(...)`, `h.append(...)` AND `h['set'](...)` — the callee spelling must not decide the answer.
      const callee = n.expression;
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
          ? callee.argumentExpression.text : null;
      if (method && ['set', 'append'].includes(method) && isAuth(nameText(n.arguments[0]))) hit();
      // `new Headers([['authorization', …]])` and any array pair naming it.
    } else if (ts.isArrayLiteralExpression(n) && n.elements.length === 2
               && ts.isStringLiteralLike(n.elements[0]) && isAuth(n.elements[0].text)) hit();
    n.forEachChild(walk);
  };
  walk(sf);
  return hits;
}

/** Locate a top-level function declaration by name. */
const fnNamed = (sf: ts.SourceFile, name: string): ts.FunctionDeclaration | null =>
  (sf.statements.find((st) => ts.isFunctionDeclaration(st) && st.name?.text === name) as ts.FunctionDeclaration) ?? null;

describe('ARM bearer tokens are BUILT and SENT in exactly one place', () => {
  const files = sources(SRC);
  const parsed = files.map(parse);
  const sinkSf = parsed.find((sf) => rel(sf) === SINK)!;

  it('the scan reaches the tree AND both detectors fire on the sink (a blind scan would pass)', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(sinkSf).toBeDefined();
    // Prove each detector works before trusting where it found nothing. Round 14: this alone is satisfiable by
    // dead code in the sink, so it establishes the DETECTOR, not the behaviour — `arm-fetch.spec.ts` (21 runtime
    // tests, including the two-faced-value PoC) is what proves the sink actually validates and dispatches.
    expect(bearerLiterals(sinkSf).length).toBeGreaterThan(0);
    expect(authorizationWrites(sinkSf).length).toBeGreaterThan(0);
  });

  it('the explicit Google sink exists and both detectors cover it', () => {
    const google = parsed.find(sf => rel(sf) === GOOGLE_SINK)!;
    expect(google).toBeDefined();
    expect(bearerLiterals(google).length).toBeGreaterThan(0);
    expect(authorizationWrites(google).length).toBeGreaterThan(0);
  });

  it('protocol names are not credentials, while bearer prefixes and header writes remain detected', () => {
    const snippet = (s: string) => ts.createSourceFile(join(SRC, 'sample.ts'), s, ts.ScriptTarget.Latest, true);
    expect(bearerLiterals(snippet("const form = { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer' }; result.token_type.toLowerCase() !== 'bearer';"))).toEqual([]);
    expect(bearerLiterals(snippet("const prefix = 'bearer'; const credential = prefix + ' ' + token;"))).toHaveLength(1);
    expect(bearerLiterals(snippet('const credential = `Bearer ${token}`;'))).toHaveLength(1);
    expect(authorizationWrites(snippet("fetch(url, { headers: { Authorization: credential } });"))).toHaveLength(1);
  });

  it('RULE A — no file except the sink CONSTRUCTS a bearer credential string', () => {
    // Upstream of the header, so the aliasing case (`const credential = \`Bearer ${t}\`` passed in by name) is
    // caught where the string is made rather than where it is attached.
    expect(parsed.filter((sf) => !AUTHORIZED_SINKS.has(rel(sf))).flatMap(bearerLiterals)).toEqual([]);
  });

  it('RULE B — no file except the sink WRITES an authorization header, in any spelling', () => {
    expect(parsed.filter((sf) => !AUTHORIZED_SINKS.has(rel(sf))).flatMap(authorizationWrites)).toEqual([]);
  });

  it('the sink VALIDATES AND SENDS THE SAME IDENTIFIER — checked on the AST, not on text order', () => {
    /**
     * Round 14 found this with a working PoC: validating a coercion of `url` and dispatching `url` let a two-faced
     * object pass the check and be re-coerced. Round 16 settled the final shape — with a primitive guard in place
     * the argument cannot change, so the sink validates `url` and sends `url`, with no dependency on the mutable
     * `URL.prototype.href` accessor a hostile `toString` could redefine.
     *
     * So the assertion is structural, not textual: the identifier handed to `assertArmUrl` must be the identifier
     * handed to the transport. An `indexOf` ordering check would prove neither, and a comment can falsify it.
     */
    const fn = fnNamed(sinkSf, 'armFetch');
    expect(fn).not.toBeNull();
    let checked: string | null = null;
    let dispatched: string | null = null;
    const walk = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'assertArmUrl') {
        const a = n.arguments[0];
        if (a && ts.isIdentifier(a)) checked = a.text;
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'fetch') {
        const a = n.arguments[0];
        if (a && ts.isIdentifier(a)) dispatched = a.text;
      }
      n.forEachChild(walk);
    };
    walk(fn!);
    expect(checked).not.toBeNull();
    expect(dispatched).toBe(checked);
  });

  it('neither function takes a parameter that could widen the accepted destination', () => {
    /**
     * `continuationLink(link, 'evil.example')` once type-checked and permitted another origin. Arity alone does
     * not prove this (round 14: a rest parameter or a fifth defaulted one preserves `.length`), so the parameter
     * LISTS are read off the AST and pinned by name.
     */
    const cont = parsed.find((sf) => rel(sf) === 'providers/azure/azure-inventory.ts')!;
    const params = (fn: ts.FunctionDeclaration | null) =>
      (fn?.parameters ?? []).map((p) => (ts.isIdentifier(p.name) ? p.name.text : '?')
        + (p.dotDotDotToken ? '...' : ''));
    expect(params(fnNamed(cont, 'continuationLink'))).toEqual(['v']);
    /**
     * Round 17 removed the transport parameter as well: a caller-supplied `fetchImpl` could ignore the validated
     * destination and send the bearer header anywhere, which made the sink's one guarantee false in the place the
     * whole design rests on. A gate that merely LISTED who used the seam would have documented the hole; deleting
     * the parameter closes it. Tests replace `globalThis.fetch` instead, which exercises the real dispatch path.
     */
    expect(params(fnNamed(sinkSf, 'armFetch'))).toEqual(['url', 'token', 'init']);
  });
  it('NOTHING can hand the sink its own transport — the parameter does not exist', () => {
    /**
     * This replaces a gate that used to ALLOWLIST who forwarded a transport. An allowlist documents a hole; it
     * does not close one. `armFetch` takes no transport, so the check is simply that no call site passes a fourth
     * argument — which would now be a type error too, but a compile error is not evidence a reader can audit.
     */
    const offenders: string[] = [];
    for (const sf of parsed) {
      const walk = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'armFetch'
            && n.arguments.length >= 4) offenders.push(`${rel(sf)}:${line(n, sf)}`);
        n.forEachChild(walk);
      };
      walk(sf);
    }
    expect(offenders).toEqual([]);
  });
});
