import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * UI-F-017: every address the web app asks the API for must be a route the API serves.
 * The mock answers whatever address the web app uses, so mock-based tests cannot see a wrong one: the Domains screen
 * asked /mt/domains while the API served /v1/mt/domains, and every test stayed green. This test reads both sources.
 */
const SRC = resolve(__dirname);
const API_SRC = resolve(__dirname, '../../api/src');
const VERB = /@(Get|Post|Put|Patch|Delete|Sse)\(\s*(?:\[([^\]]*)\]|(['"`])(.*?)\3)?\s*\)/g;

const files = (dir: string, keep: (name: string) => boolean): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(keep).map((f) => join(dir, f));
const segments = (path: string): string[] => path.split('/').filter(Boolean);

/** Controllers live in *.controller.ts and in *.module.ts, so every API source file is read. */
function servedRoutes(): string[][] {
  const routes: string[][] = [];
  for (const file of files(API_SRC, (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))) {
    const text = readFileSync(file, 'utf8');
    const heads = [...text.matchAll(/@Controller\(\s*(?:(['"`])(.*?)\1)?\s*\)/g)];
    heads.forEach((head, i) => {
      const body = text.slice(head.index, heads[i + 1]?.index);
      for (const verb of body.matchAll(VERB)) {
        const subs = verb[2] !== undefined ? [...verb[2].matchAll(/['"`](.*?)['"`]/g)].map((m) => m[1]) : [verb[4] ?? ''];
        for (const sub of subs) routes.push(segments(`${head[2] ?? ''}/${sub}`));
      }
    });
  }
  return routes;
}

/** The literal addresses given to `request(...)` in api.ts: a `${…}` that fills one segment becomes `*`, a query is cut. */
function askedPaths(): string[] {
  const text = readFileSync(join(SRC, 'api.ts'), 'utf8');
  const out = new Set<string>();
  for (const call of text.matchAll(/\brequest[A-Za-z]*(?:<[^()]*?>)?\(\s*(['`])(\/.*?)\1\s*[,)]/g)) {
    const path = call[2]
      .replace(/\$\{[^{}]*\?[^{}]*(?:\{[^{}]*\}[^{}]*)*\}$/, '')
      .replace(/\/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '/*')
      .replace(/\$\{.*$/, '')
      .replace(/\?.*$/, '');
    out.add(path);
  }
  return [...out].sort();
}

const matches = (asked: string[], route: string[]): boolean =>
  asked.length === route.length && asked.every((s, i) => s === '*' || route[i].startsWith(':') || s === route[i]);

describe('the web app asks only for addresses the API serves (UI-F-017)', () => {
  const routes = servedRoutes();
  const asked = askedPaths();

  it('reads both sides', () => {
    expect(routes.length).toBeGreaterThan(100);
    expect(asked.length).toBeGreaterThan(80);
    expect(asked).toContain('/v1/mt/domains');
  });

  it('has a served route for every address', () => {
    expect(asked.filter((path) => !routes.some((route) => matches(segments(path), route)))).toEqual([]);
  });
});
