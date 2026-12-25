/**
 * GATE — the Vault initializer has NO built-in admin password (SEC-P1-009).
 *
 * `infra/vault/vault-init.sh` used to seed a fixed literal when ADMIN_PASSWORD was empty, and the example
 * environment file shipped a placeholder that became the real password when copied unchanged. A password that
 * can be read in the source is known to everyone who can read the repository, so both routes are closed: with
 * no value given the initializer generates a random one, exactly like every other secret it seeds.
 *
 * The helpers are run here as they are written in the script (extracted between their marker comments), in the
 * host `sh`, so the test exercises the real text and not a copy of it. Happy path only.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(__dirname, '..', '..', '..', '..');
const script = readFileSync(join(REPO, 'infra/vault/vault-init.sh'), 'utf8');

// The script's one generator (SEC-P3-015). It keeps its raw bytes in the script's private scratch folder.
const generator = script.slice(
  script.indexOf('# --- generator (SEC-P3-015) ---'),
  script.indexOf('# --- end generator ---'),
);
const scratch = `SEED_TMP=$(mktemp -d)\ntrap 'rm -rf "$SEED_TMP"' EXIT`;
const helpers = script.slice(
  script.indexOf('# --- admin password helpers (SEC-P1-009) ---'),
  script.indexOf('# --- end admin password helpers ---'),
);

/** Runs the script's own helpers and returns what the initializer would store, and whether it generated it. */
function resolve(env: Record<string, string>): { password: string; generated: boolean } {
  const out = execFileSync(
    'sh',
    ['-c', `set -e\n${scratch}\n${generator}\n${helpers}\nresolve_admin_password\nprintf '%s\\n%s' "$ADMIN_PW_GENERATED" "$ADMIN_PW"`],
    { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' },
  );
  const cut = out.indexOf('\n');
  return { generated: out.slice(0, cut) === '1', password: out.slice(cut + 1) };
}

describe('vault-init.sh — bootstrap admin password (SEC-P1-009)', () => {
  it('finds the helpers in the script', () => {
    expect(generator).toContain('gen_checked() {');
    expect(helpers).toContain('resolve_admin_password()');
  });

  it('generates a random 36-character password when none is given, a different one each time', () => {
    const a = resolve({});
    const b = resolve({ ADMIN_PASSWORD: '' });
    expect(a.generated).toBe(true);
    expect(b.generated).toBe(true);
    expect(a.password).toMatch(/^[A-Za-z0-9+/]{36}$/);
    expect(b.password).toMatch(/^[A-Za-z0-9+/]{36}$/);
    expect(a.password).not.toBe(b.password);
  });

  it("stores the operator's own password exactly as given", () => {
    const given = 'Correct horse $battery "staple" 42!';
    expect(resolve({ ADMIN_PASSWORD: given })).toEqual({ password: given, generated: false });
  });

  it('treats the old example placeholder as "not given" and generates instead', () => {
    const r = resolve({ ADMIN_PASSWORD: 'CHANGE_ME_admin_password' });
    expect(r.generated).toBe(true);
    expect(r.password).not.toContain('CHANGE_ME');
    expect(r.password).toHaveLength(36);
  });

  it('has no fallback value for ADMIN_PASSWORD anywhere in the script, and seeds the resolved value create-only', () => {
    expect(script).not.toMatch(/ADMIN_PASSWORD:-[^}]/);
    // The resolved value goes into a private file and is handed over as a file reference in a create-only write.
    expect(script).toContain(`printf '%s' "$ADMIN_PW" > "$SEED_TMP/a5"`);
    expect(script).toMatch(/vault kv put -cas=0 secret\/idlezero-api \\\n(?: {4}[A-Z_]+=@"\$SEED_TMP\/a\d" \\\n){4} {4}ADMIN_PASSWORD=@"\$SEED_TMP\/a5" > \/dev\/null\n/);
  });

  it('ships an example environment file with an empty ADMIN_PASSWORD', () => {
    const example = readFileSync(join(REPO, '.env.example'), 'utf8');
    expect(example).toMatch(/^ADMIN_PASSWORD=$/m);
  });
});
