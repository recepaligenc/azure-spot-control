import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * THE MONEY AND LIVE-WRITE SWITCHES REACH THE API, AND DEFAULT TO OFF (test-box readiness BOX-WIRE-01, 2026-10-07).
 *
 * `ALLOW_LIVE_VM_CREATE` (per-run consent to spend money) and `ALLOW_LIVE_TAG_WRITES` (live tag writes) are read by
 * the api, but the compose file never passed them — so the switch CLAUDE.md R5 describes could not be set on the
 * running container at all, and anyone following the documented checklist got a create that failed at its last step.
 * Pinned here: the api service passes both, the default is exactly `false` (consent is never baked into a file — R5),
 * and the example environment keeps them false.
 */
const REPO = join(__dirname, '..', '..', '..', '..');
const SWITCHES = ['ALLOW_LIVE_VM_CREATE', 'ALLOW_LIVE_TAG_WRITES'];

function apiServiceBlock(compose: string): string {
  const start = compose.indexOf('\n  api:\n');
  if (start < 0) throw new Error('docker-compose.yml has no api service');
  const next = compose.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next < 0 ? compose.slice(start) : compose.slice(start, start + 1 + next);
}

/**
 * ONLY the api service's `environment:` mapping — a switch written anywhere else in the service (labels, a comment, a
 * healthcheck) never reaches the process, so finding it there must not count (independent review REV-03: moving both
 * entries under `labels` passed the earlier whole-block search). Lines indented deeper than the key belong to it.
 */
function apiEnvironment(compose: string): string[] {
  const lines = apiServiceBlock(compose).split('\n');
  const at = lines.findIndex((l) => /^ {4}environment:\s*$/.test(l));
  if (at < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '') continue;
    if (!/^ {6}/.test(line)) break; // back at the service's own keys
    out.push(line);
  }
  return out;
}

describe('live switches are wired to the api and default OFF', () => {
  const compose = readFileSync(join(REPO, 'docker-compose.yml'), 'utf8');
  const api = apiServiceBlock(compose);
  const env = apiEnvironment(compose);
  const example = readFileSync(join(REPO, '.env.example'), 'utf8');

  it.each(SWITCHES)('docker-compose passes %s in the api ENVIRONMENT with a default of exactly false', (name) => {
    const lines = env.filter((l) => new RegExp(`^\\s+${name}:`).test(l));
    expect(lines).toEqual([`      ${name}: \${${name}:-false}`]);
  });

  it('a switch placed outside environment (e.g. under labels) does not count', () => {
    // Mutate ONLY the api service (independent review FALS-01: the first `environment:` in the file belongs to
    // another service, so a file-wide replace moved the switch somewhere this test never looked).
    const line = '      ALLOW_LIVE_VM_CREATE: ${ALLOW_LIVE_VM_CREATE:-false}\n';
    const api = apiServiceBlock(compose);
    expect(api.split(line)).toHaveLength(2); // exactly one occurrence to move
    const movedApi = api.replace(line, '').replace(/\n {4}environment:\n/, `\n    labels:\n${line}    environment:\n`);
    const moved = compose.replace(api, movedApi);
    expect(apiServiceBlock(moved)).toMatch(/\n {4}labels:\n {6}ALLOW_LIVE_VM_CREATE:/); // the switch IS in api.labels
    expect(apiEnvironment(moved).some((l) => /ALLOW_LIVE_VM_CREATE:/.test(l))).toBe(false); // …and environment-only reading rejects it
    expect(apiEnvironment(compose).some((l) => /ALLOW_LIVE_VM_CREATE:/.test(l))).toBe(true);
  });

  it.each(SWITCHES)('.env.example keeps %s false', (name) => {
    const lines = example.split('\n').filter((l) => l.startsWith(`${name}=`));
    expect(lines).toEqual([`${name}=false`]);
  });

  it('the deployment gate stays empty by default, so a fresh checkout never creates real boxes', () => {
    expect(api).toMatch(/^\s+IDLEZERO_ALLOW_LIVE_CREATE: \$\{IDLEZERO_ALLOW_LIVE_CREATE:-\}$/m);
  });
});
