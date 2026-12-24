/**
 * GW-2 GATE — the api's CSRF exemption and the gateway's machine-route classifier must not drift apart again.
 *
 * The defect was not a missing path; it was the SAME knowledge kept in two places with nothing keeping them in
 * step. This test pins the shared list as the single source and asserts the properties that made the divergence
 * harmful:
 *  - every shared prefix is treated as a machine route (so the api cannot exempt a subset again);
 *  - the match is exact-or-child, so a near-miss family (`/api/agents`) is NOT silently exempted;
 *  - the list stays MINIMAL — a new entry has to be added here deliberately, which is the review moment.
 *
 * What it does NOT do: prove the middleware is wired to this predicate. That is asserted behaviourally, through the
 * real app, in `test/machine-route-csrf.e2e-spec.ts`.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MACHINE_ROUTE_PREFIXES, isMachineRoutePath } from '../../contracts/src/machine-routes';

/**
 * The FAIL-OPEN guard (codex GW2-R1-2, tightened in R2).
 *
 * The exemption covers every path beneath a machine prefix, so a future child route that authenticates by COOKIE
 * would silently lose api CSRF — and the gateway forwards inbound cookies on its machine lane, so that would be a
 * real hole, not a theoretical one.
 *
 * The first version hard-coded three controller files and MISSED `/api/billing/webhook` entirely, while claiming a
 * new controller would be caught (codex GW2-R2-1 — the claim was false and the omission was exactly the drift the
 * shared list exists to prevent). It now DERIVES the set: every `*.controller.ts` is scanned, each mutating
 * handler's FULL path is composed from its `@Controller` base plus its own route argument, and any handler whose
 * full path is a machine route must carry `@Public()` in its OWN decorator block.
 *
 * Per-handler, not per-controller, matters: `BillingController` is mounted at `billing`, so `@Post('webhook')` is a
 * machine route while its sibling handlers are not.
 *
 * HONEST RESIDUALS. (1) `@Public()` proves the handler bypasses the global session guard; it does NOT prove the
 * handler authenticates with non-cookie per-request material — that stays the membership rule in
 * `contracts/src/machine-routes.ts`, enforced by review (codex GW2-R2-2). (2) The scan is regex-based, so it cannot
 * understand every valid Nest form. Rather than SKIP what it cannot parse — the silent gap codex GW2-R3 found — it
 * FAILS on a non-literal `@Controller` base or route argument, a multiline decorator, or anything else it cannot
 * resolve statically. An unusual form therefore becomes a review moment instead of an invisible exemption.
 */
describe('GW-2 — no cookie-authenticated route may hide under a machine prefix', () => {
  const SRC = __dirname;
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((e) => {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) return walk(p);
      return p.endsWith('.controller.ts') && !p.endsWith('.spec.ts') ? [p] : [];
    });

  /** Contiguous decorator lines immediately attached to the handler — NOT a ±window, which could borrow a
   *  neighbour's `@Public()` (codex GW2-R2-2). */
  const attachedBlock = (lines: string[], i: number): string => {
    let a = i;
    while (a > 0 && /^\s*@/.test(lines[a - 1])) a--;
    let b = i;
    while (b + 1 < lines.length && /^\s*@/.test(lines[b + 1])) b++;
    return lines.slice(a, b + 1).join('\n');
  };

  it('every mutating handler whose FULL path is a machine route carries @Public() — and an UNPARSEABLE decorator FAILS', () => {
    const offenders: string[] = [];
    const unparseable: string[] = [];
    let machineHandlersSeen = 0;

    for (const file of walk(SRC)) {
      const src = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
      const rel = file.slice(SRC.length + 1);

      // ── the controller base ────────────────────────────────────────────────────────────────────────────────
      const ctrl = /@Controller\(([^)]*)\)/.exec(src);
      if (!ctrl) continue; // not a Nest controller
      const baseArg = ctrl[1].trim();
      let base: string | null = null;
      if (baseArg === '') base = '';
      else {
        const lit = /^(['"])([^'"]*)\1$/.exec(baseArg); // matched delimiters only; backticks rejected (see below)
        if (lit) base = lit[2];
      }
      if (base === null) {
        // A constant, array or computed base — this scan cannot know whether its routes are machine routes, and a
        // SILENT SKIP is exactly what codex GW2-R3 objected to. Fail instead: make the unusual form a review moment.
        unparseable.push(`${rel} — @Controller(${baseArg}) is not a plain single/double-quoted literal`);
        continue;
      }

      // ── each mutating handler ──────────────────────────────────────────────────────────────────────────────
      const lines = src.split('\n');
      lines.forEach((line, i) => {
        const m = /@(Post|Put|Patch|Delete)\b([\s\S]*)$/.exec(line);
        if (!m) return;
        const rest = m[2];
        const opened = rest.trimStart().startsWith('(');
        // A decorator whose parens do NOT close on this line is UNPARSEABLE — the earlier version's optional-parens
        // group matched the bare `@Post` and silently treated a multiline decorator as the controller root
        // (codex GW2-R4).
        if (opened && !/^\s*\([^)]*\)/.test(rest)) {
          unparseable.push(`${rel}:${i + 1} — multiline @${m[1]}( decorator cannot be resolved statically`);
          return;
        }
        const argRaw = opened ? (/^\s*\(([^)]*)\)/.exec(rest)?.[1] ?? '').trim() : '';

        let sub: string | null = null;
        if (argRaw === '') sub = ''; // @Post / @Post() → the controller root
        else {
          // Single- or double-quoted ONLY. A backtick is rejected even when it looks constant: the header claims
          // template literals are refused, and the implementation must match the claim (codex GW2-R4).
          const lit = /^(['"])([^'"]*)\1$/.exec(argRaw); // backreference: `'route"` is NOT a literal (codex GW2-R6)
          if (lit) sub = lit[2];
        }
        if (sub === null) {
          // an array of paths, an identifier, a template literal, or a decorator that continued onto the next line
          unparseable.push(`${rel}:${i + 1} — route arg \`${argRaw || '…multiline'}\` is not a single- or double-quoted literal`);
          return;
        }

        // compose, tolerating a leading slash on either part (codex GW2-R3: the old version produced `//`)
        const seg = [base, sub].map((x) => x.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
        const full = `/api${seg ? `/${seg}` : ''}`;
        if (!isMachineRoutePath(full)) return;
        machineHandlersSeen++;
        if (!/@Public\s*\(/.test(attachedBlock(lines, i))) offenders.push(`${rel}:${i + 1} ${full}`);
      });
    }

    // An unparseable decorator is NOT a pass. Either write it as a plain literal, or extend this scan deliberately.
    expect(unparseable).toEqual([]);
    expect(offenders).toEqual([]);
    // Guard the guard: if the scan stops finding machine handlers it has silently stopped testing anything. This is
    // a floor, not proof of completeness — the `unparseable` check above is what makes a NEW skipped form loud.
    expect(machineHandlersSeen).toBeGreaterThanOrEqual(3);
  });
});

describe('GW-2 — machine-route list parity', () => {
  it('every shared prefix matches, at the prefix itself and at a child path', () => {
    for (const p of MACHINE_ROUTE_PREFIXES) {
      expect(isMachineRoutePath(p)).toBe(true);
      expect(isMachineRoutePath(`${p}/anything`)).toBe(true);
    }
  });

  it('the families the gateway forwards session-less are exactly the ones exempted', () => {
    // Pinned deliberately: adding a family must be a conscious edit here, not a silent widening of a CSRF exemption.
    expect([...MACHINE_ROUTE_PREFIXES].sort()).toEqual(
      ['/api/agent', '/api/billing/webhook', '/api/ingest', '/api/v1/wake'].sort(),
    );
  });

  it.each([
    ['the retired implicit callback', '/api/mt/express/oauth/signin-callback'],
    ['the Express authorization-code callback', '/api/mt/express/oauth/code-callback'],
    ['the Express consent callback', '/api/mt/express/oauth/consent-callback'],
    ['the express START route (session-bearing)', '/api/mt/express/start'],
    ['an express attempt read', '/api/mt/express/ea123'],
    ['the express grant', '/api/mt/express/ea123/grant'],
  ])('%s is not a session-less machine route', (_label, path) => {
    // GET OAuth returns retain app session binding; mutating compatibility routes retain browser CSRF.
    expect(isMachineRoutePath(path)).toBe(false);
  });

  it.each([
    ['a near-miss sibling family', '/api/agents/token'],
    ['a longer name sharing the prefix', '/api/ingestion/foo'],
    ['an ordinary browser mutation', '/api/auth/login'],
    ['a tenant route', '/api/mt/vms/abc'],
    ['the api root', '/api'],
    ['an empty path', ''],
  ])('%s is NOT a machine route', (_label, path) => {
    expect(isMachineRoutePath(path)).toBe(false);
  });

  it('no prefix ends in a slash — a trailing slash would break the exact-or-child rule', () => {
    for (const p of MACHINE_ROUTE_PREFIXES) expect(p.endsWith('/')).toBe(false);
  });

  it('no prefix is a child of another — an overlapping entry would make one of them dead', () => {
    for (const a of MACHINE_ROUTE_PREFIXES) {
      for (const b of MACHINE_ROUTE_PREFIXES) {
        if (a === b) continue;
        expect(a.startsWith(`${b}/`)).toBe(false);
      }
    }
  });
});
