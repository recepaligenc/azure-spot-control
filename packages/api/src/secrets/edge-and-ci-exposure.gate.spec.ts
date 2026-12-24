/**
 * GATE — two exposure defaults stay closed (SEC-P2-013, the parts that need no owner decision).
 *
 * 1. The nginx example for the gateway edge blocks the Keycloak admin console with `location ^~ /auth/admin`.
 *    Without `^~` nginx prefers the regular-expression location that proxies /auth to the gateway, and the block
 *    never applies (measured with nginx 1.27: 200 before, 403 after).
 * 2. The CI job publishes its test database on the runner's loopback address only.
 *
 * Text checks on the shipped files. Happy path only.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(__dirname, '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(REPO, p), 'utf8');

describe('edge example and CI exposure (SEC-P2-013)', () => {
  it('blocks /auth/admin before the regular-expression proxy location in the nginx gateway example', () => {
    const conf = read('infra/nginx/dev-local.spotcontrol.example.gateway.conf');
    const block = conf.indexOf('location ^~ /auth/admin {');
    const proxy = conf.indexOf('location ~ ^/(api|session|auth)(/|$) {');
    expect(block).toBeGreaterThan(-1);
    expect(proxy).toBeGreaterThan(-1);
    expect(conf.slice(block, conf.indexOf('}', block))).toContain('return 403;');
    // No plain-prefix variant is left that the regular expression would override.
    expect(conf).not.toMatch(/^\s*location \/auth\/admin\b/m);
  });

  it('publishes the CI test database on loopback only', () => {
    const ci = read('.github/workflows/ci.yml');
    const published = [...ci.matchAll(/-p (\S+)/g)].map((m) => m[1]).filter((v) => /\d+:\d+/.test(v));
    expect(published.length).toBeGreaterThan(0);
    for (const p of published) expect(p).toMatch(/^127\.0\.0\.1:\d+:\d+$/);
  });
});
