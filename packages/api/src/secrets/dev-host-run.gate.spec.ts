/**
 * GATE — host-run development servers listen on this machine only by default (SEC-P2-013, owner decision
 * DEV-BIND-DEFAULT = LOOPBACK).
 *
 * The development web server used to bind every interface (`host: true`), and the VS Code launch profiles bound
 * 0.0.0.0 and switched the second sign-in step off. Now the three host-run processes start through
 * `scripts/dev-host-run.sh`: 127.0.0.1 unless `DEV_BIND_HOST` opens it, and the second step stays on unless
 * `DEV_REQUIRE_2FA=false`.
 *
 * The script is run here as it is, in its print mode (`DEV_HOST_RUN_PRINT=1`: it prints what it would start and
 * exits). Happy path only.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(__dirname, '..', '..', '..', '..');
const read = (p: string) => readFileSync(join(REPO, p), 'utf8');

/** What the script would start for one process, with the given private-environment values. */
function resolved(what: string, env: Record<string, string> = {}): string {
  return execFileSync('bash', [join(REPO, 'scripts/dev-host-run.sh'), what], {
    env: { PATH: process.env.PATH ?? '', DEV_HOST_RUN_PRINT: '1', ...env },
    encoding: 'utf8',
  }).split('\n')[0];
}

describe('host-run development defaults (SEC-P2-013)', () => {
  it('starts all three processes on this machine only, with the second sign-in step on', () => {
    expect(resolved('api')).toBe('process=api API_HOST=127.0.0.1 REQUIRE_2FA=true');
    expect(resolved('gateway')).toBe('process=gateway GATEWAY_HOST=127.0.0.1 REQUIRE_2FA=true');
    expect(resolved('web')).toBe('process=web DEV_BIND_HOST=127.0.0.1');
  });

  it('opens all three with the one variable, and switches the second step off only with its own variable', () => {
    const optIn = { DEV_BIND_HOST: '0.0.0.0', DEV_REQUIRE_2FA: 'false' };
    expect(resolved('api', optIn)).toBe('process=api API_HOST=0.0.0.0 REQUIRE_2FA=false');
    // Every interface for the gateway = no address at all, exactly as it listened before the script existed.
    expect(resolved('gateway', optIn)).toBe('process=gateway GATEWAY_HOST=<every interface> REQUIRE_2FA=false');
    expect(resolved('web', optIn)).toBe('process=web DEV_BIND_HOST=0.0.0.0');
  });

  it('does not take the bind address or the second-step setting from the names the Compose stack uses', () => {
    const composeNames = { REQUIRE_2FA: 'false', API_HOST: '0.0.0.0', GATEWAY_HOST: '0.0.0.0' };
    expect(resolved('api', composeNames)).toBe('process=api API_HOST=127.0.0.1 REQUIRE_2FA=true');
    expect(resolved('gateway', composeNames)).toBe('process=gateway GATEWAY_HOST=127.0.0.1 REQUIRE_2FA=true');
  });

  it('gives the development web server the same default in its own configuration', () => {
    const vite = read('packages/web/vite.config.ts');
    expect(vite).toContain("host: process.env.DEV_BIND_HOST || '127.0.0.1',");
    expect(vite).not.toMatch(/^\s*host: true/m);
  });

  it('runs every launch profile through the script, with no open address and no second-step switch of its own', () => {
    const launch = read('.vscode/launch.json');
    for (const what of ['api', 'gateway', 'web']) {
      expect(launch).toContain(`"runtimeArgs": ["scripts/dev-host-run.sh", "${what}"]`);
    }
    expect(launch).not.toContain('"0.0.0.0"');
    expect(launch).not.toContain('"API_HOST"');
    expect(launch).not.toContain('"REQUIRE_2FA"');
    expect(launch).not.toContain('"--host"');
  });

  it('leaves the container path alone: the web-dev container still asks for every interface itself', () => {
    expect(read('docker-compose.dev.yml')).toContain('yarn workspace @idlezero/web dev --host 0.0.0.0 --port 6500');
  });
});
