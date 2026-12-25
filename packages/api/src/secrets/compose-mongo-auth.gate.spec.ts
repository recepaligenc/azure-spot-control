/**
 * GATE — the database requires a login, and its credentials reach only the service that needs them (SEC-P1-006).
 *
 * MongoDB used to run without authentication. The stack now starts it with a keyfile (which switches access control
 * on), creates least-privilege users from passwords generated in Vault, and gives each service only its own login.
 * This gate pins the WIRING, read from the real Compose files and scripts: a later edit that mounts the password
 * volume into another service, puts a password into a Compose value, or publishes a port on every interface fails
 * the build. What the wiring DOES at run time is proven by the recorded real runs
 * (process/review-logs/2026-12-24-sec-p1-006/). Happy path only.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_DB_USER } from '../mongo/api-login';

const REPO = join(__dirname, '..', '..', '..', '..');
const read = (file: string): string => readFileSync(join(REPO, file), 'utf8');

const MAIN = read('docker-compose.yml');
const DEV = read('docker-compose.dev.yml');
const PRODUCT_COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.override.yml', 'docker-compose.dev.yml', 'docker-compose.kafka.yml'];

/** The text of each service in a Compose file, keyed by name (services sit at two spaces under `services:`). */
function services(text: string): Map<string, string> {
  const start = text.indexOf('\nservices:\n');
  const rest = text.slice(start + '\nservices:\n'.length);
  const end = rest.search(/^\S/m);
  const body = end === -1 ? rest : rest.slice(0, end);
  const out = new Map<string, string>();
  const heads = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):[ \t]*(?:#.*)?$/gm)];
  heads.forEach((head, i) => {
    out.set(head[1], body.slice(head.index, i + 1 < heads.length ? heads[i + 1].index : undefined));
  });
  return out;
}
/** Names of the services whose text matches. */
const whoHas = (all: Map<string, string>, pattern: RegExp): string[] =>
  [...all].filter(([, text]) => pattern.test(text)).map(([name]) => name).sort();

const main = services(MAIN);
const dev = services(DEV);

describe('Compose — the database requires a login (SEC-P1-006)', () => {
  it('finds the services it checks', () => {
    for (const name of ['db', 'db-init', 'mongo-env', 'vault-init', 'api', 'gateway']) expect(main.has(name)).toBe(true);
    expect(dev.has('api-dev')).toBe(true);
  });

  it('starts MongoDB with a keyfile, which switches access control on', () => {
    expect(main.get('db')).toContain('command: ["--replSet", "rs0", "--bind_ip_all", "--keyFile", "/mongo-keyfile/keyfile"]');
  });

  it('mounts the keyfile only into the database, and the passwords only into the user job', () => {
    expect(whoHas(main, /^\s+- mongo-keyfile:/m)).toEqual(['db', 'mongo-env']);
    expect(whoHas(main, /^\s+- mongo-init-secrets:/m)).toEqual(['db-init', 'mongo-env']);
    expect(whoHas(main, /^\s+- vault-mongo-token:/m)).toEqual(['mongo-env', 'vault-init']);
    for (const file of PRODUCT_COMPOSE_FILES.slice(1)) expect(read(file)).not.toMatch(/mongo-keyfile|mongo-init-secrets|vault-mongo-token/);
  });

  it('gives the gateway its user name, keeps the api login name out of Compose, and waits for the user job', () => {
    // OSS-P2-005 wave 4 step 2: with the name in Compose, an OLDER api image would be handed the present login.
    expect(main.get('gateway')).toMatch(/^\s+MONGO_USER: idlezero_gateway\b/m);
    for (const file of PRODUCT_COMPOSE_FILES) expect(read(file)).not.toContain(API_DB_USER);
    expect(whoHas(main, /^\s+MONGO_USER\s*:/m)).toEqual(['gateway']);
    expect(whoHas(dev, /^\s+MONGO_USER\s*:/m)).toEqual([]);
    // The job that creates the login and the program that uses it name the same one.
    expect(read('infra/mongo/db-init.js')).toContain(`const API = '${API_DB_USER}';`);
    for (const text of [main.get('api'), main.get('gateway'), dev.get('api-dev')]) {
      expect(text).toMatch(/db-init:\n\s+condition: service_completed_successfully/);
    }
  });

  it('keeps every database password out of the Compose files', () => {
    for (const file of PRODUCT_COMPOSE_FILES) {
      const text = read(file);
      expect(text).not.toMatch(/^\s*MONGO_PASSWORD\s*:/m);
      expect(text).not.toMatch(/MONGO_INITDB_ROOT/);
      expect(text).not.toMatch(/mongodb:\/\/[^\s"']*@/); // no login inside an address
    }
  });

  it('publishes host ports on this machine only — the one public port is the edge', () => {
    const published = PRODUCT_COMPOSE_FILES.flatMap((file) =>
      [...read(file).matchAll(/^\s+ports:\n((?:\s+- .*\n)+)/gm)].flatMap((block) =>
        block[1].split('\n').filter(Boolean).map((line) => line.trim().replace(/^- /, '').replace(/\s+#.*$/, '').replace(/^"|"$/g, '')),
      ),
    );
    expect(published.length).toBeGreaterThan(5); // a gate that found nothing to check is not a gate
    expect(published.filter((port) => !port.startsWith('127.0.0.1:'))).toEqual(['443:443']);
  });
});

describe('vault-init.sh — database credentials (SEC-P1-006)', () => {
  const script = read('infra/vault/vault-init.sh');
  const policy = (name: string): string => {
    const from = script.indexOf(`vault policy write ${name} - <<'HCL'`);
    return script.slice(from, script.indexOf('\nHCL', from));
  };

  it('lets only the database job read the keyfile and the administrator password', () => {
    expect(policy('idlezero-mongo')).toContain('path "secret/data/idlezero-mongo" { capabilities = ["read"] }');
    for (const other of ['idlezero-api', 'idlezero-gateway', 'idlezero-keys-init', 'idlezero-keycloak', 'idlezero-aws-adapter', 'idlezero-assistant-bridge']) {
      expect(policy(other)).not.toContain('idlezero-mongo');
    }
  });

  it('generates a keyfile of the length it checks for', () => {
    // The script's one generator (SEC-P3-015), run as written; it keeps its raw bytes in a private scratch folder.
    const generator = script.slice(script.indexOf('# --- generator (SEC-P3-015) ---'), script.indexOf('# --- end generator ---'));
    expect(generator).toContain('gen_checked() {');
    expect(script).toContain('seed_generated secret/idlezero-mongo KEYFILE 96 128');
    const keyfile = execFileSync(
      'sh',
      ['-c', `set -e\nSEED_TMP=$(mktemp -d)\ntrap 'rm -rf "$SEED_TMP"' EXIT\n${generator}\ngen_checked 96\nprintf '%s' "$GEN"`],
      { encoding: 'utf8' },
    );
    expect(keyfile).toMatch(/^[A-Za-z0-9+/]{128}$/);
  });
});
