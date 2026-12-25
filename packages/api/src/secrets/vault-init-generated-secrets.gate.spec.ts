/**
 * GATE — every secret the Vault initializer generates comes from ONE checked generator (SEC-P3-015).
 *
 * `infra/vault/vault-init.sh` used to write most generated secrets straight from a command substitution
 * (`FIELD="$(gen 36)"`): a failed or short read of the random source would have been stored unchecked, the value
 * was an argument of the `vault` process, and the older field writer took any failed Vault read for "field
 * absent". The script now has one generator, `gen_checked`, which counts the raw random bytes before it encodes
 * them, and one set of field helpers that write only what a version-pinned read showed to be absent.
 *
 * The generator is run here as it is written in the script (extracted between its marker comments), in the host
 * `sh`, so the test exercises the real text and not a copy of it. Happy path only: the failure cases (a short
 * random source, a refused token, a writer in between) were run by hand against a throwaway Vault and are recorded
 * in process/review-logs/2026-12-24-sec-p3-015/real-run.md.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(__dirname, '..', '..', '..', '..');
const script = readFileSync(join(REPO, 'infra/vault/vault-init.sh'), 'utf8');
const generator = script.slice(
  script.indexOf('# --- generator (SEC-P3-015) ---'),
  script.indexOf('# --- end generator ---'),
);

/** Runs the script's own generator twice for a byte count and returns both values. */
function generate(bytes: number): [string, string] {
  const out = execFileSync(
    'sh',
    [
      '-c',
      `set -e\nSEED_TMP=$(mktemp -d)\ntrap 'rm -rf "$SEED_TMP"' EXIT\n${generator}\n` +
        `gen_checked ${bytes}; A=$GEN\ngen_checked ${bytes}; printf '%s\\n%s' "$A" "$GEN"`,
    ],
    { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' },
  );
  const [a, b] = out.split('\n');
  return [a, b];
}

describe('vault-init.sh — generated secrets (SEC-P3-015)', () => {
  it('finds the generator in the script', () => {
    expect(generator).toContain('gen_checked() {');
  });

  // bytes → base64 characters, for every size the script asks for
  it.each([
    [27, 36],
    [32, 44],
    [36, 48],
    [96, 128],
  ])('gen_checked %i gives %i base64 characters, a different value each time', (bytes, chars) => {
    const [a, b] = generate(bytes);
    expect(a).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(a).toHaveLength(chars);
    expect(b).toHaveLength(chars);
    expect(a).not.toBe(b);
    // The decoded value has exactly the requested number of random bytes.
    expect(Buffer.from(a, 'base64')).toHaveLength(bytes);
  });

  it('has no second generator and no generated value inside a command substitution', () => {
    expect(script).not.toMatch(/^gen\(\)/m);
    expect(script).not.toContain('$(gen');
    expect(script).not.toMatch(/\$\(\s*gen_checked/);
    // /dev/urandom is read in exactly one place: the generator.
    expect(script.match(/^[^#\n]*\/dev\/urandom/gm) ?? []).toHaveLength(1);
  });

  it('asks the generator only for the sizes this test covers', () => {
    const sizes = [...script.matchAll(/^\s*gen_checked (\d+)\b/gm)].map((m) => Number(m[1]));
    const viaHelpers = [
      ...script.matchAll(/^\s*ensure_secret \S+ \S+ (\d+) /gm),
      ...script.matchAll(/^\s*seed_generated \S+ \S+ (\d+) /gm),
    ].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    expect(viaHelpers.length).toBeGreaterThan(0);
    for (const n of [...sizes, ...viaHelpers]) expect([27, 32, 36, 96]).toContain(n);
  });

  it('never hands a secret to the vault command as a literal argument', () => {
    // Every `vault kv put|patch` line of the script passes fields as `NAME=@file` (or continues on the next line).
    const writes = script.split('\n').filter((l) => /^\s*(?:if )?vault kv (?:put|patch|"\$kw_verb") /.test(l));
    expect(writes.length).toBeGreaterThan(0);
    for (const line of writes) expect(line).toMatch(/=@|\\$/);
    // The one multi-line write (step 5): each of its five continuation lines is a file reference.
    const start = script.indexOf('vault kv put -cas=0 secret/idlezero-api \\\n');
    const args = script.slice(start, script.indexOf('> /dev/null', start)).split('\n').slice(1);
    expect(args).toHaveLength(5);
    for (const line of args) expect(line.trim()).toMatch(/^[A-Z_]+=@"\$SEED_TMP\/a\d"/);
  });

  it('reads a field at the version it will write against', () => {
    expect(script).toContain('vault kv get -version="$KV_VERSION" -field="$2" "$1"');
    expect(script).toContain('kw_verb=patch; kw_cas=$KV_VERSION');
    expect(script).toContain('vault kv "$kw_verb" -cas="$kw_cas"');
  });
});
