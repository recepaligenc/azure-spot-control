import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Source scan of the shutdown wiring in `main.ts`. `main.ts` boots a whole app and cannot be imported by a unit test,
 * so this reads the file the same way `azure/live-vm-create-gate.spec.ts` reads its target. It pins three facts that
 * no other test can see:
 *  - the one signal handler (`installGracefulShutdown`) is actually installed;
 *  - Nest's own `enableShutdownHooks()` is NOT called (it registers a second SIGTERM/SIGINT listener that runs every
 *    hook twice and re-raises the signal while the bounded close is still draining);
 *  - the forced-exit timeout is shorter than Docker's `stop_grace_period`, so the forced exit is logged before SIGKILL.
 */
const MAIN_SRC = join(__dirname, 'main.ts');
const COMPOSE = join(__dirname, '..', '..', '..', 'docker-compose.yml');

/** Strip `//` line comments and block comments so prose that mentions a name is never mistaken for a call. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/** The `stop_grace_period` of the `api:` service in docker-compose.yml, in milliseconds. Throws when not found. */
export function apiStopGracePeriodMs(composeText: string): number {
  const lines = composeText.split(/\r?\n/);
  const start = lines.findIndex((l) => /^ {2}api:\s*(#.*)?$/.test(l));
  if (start < 0) throw new Error('docker-compose.yml: no top-level `api:` service block found');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    // the next sibling service (two-space key) or a top-level key ends the block
    if (/^ {0,2}[A-Za-z0-9_-]+:/.test(lines[i]) && !/^ {3,}/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start + 1, end).join('\n');
  const m = /^ {4}stop_grace_period:\s*["']?(\d+(?:\.\d+)?)(ms|s|m|h)["']?\s*(#.*)?$/m.exec(block);
  if (!m) throw new Error('docker-compose.yml: the `api` service has no parseable `stop_grace_period` (expected e.g. `30s`)');
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h'];
  return Math.round(Number(m[1]) * unit);
}

describe('main.ts shutdown wiring', () => {
  const code = stripComments(readFileSync(MAIN_SRC, 'utf8'));

  it('installs the single graceful-shutdown handler', () => {
    expect(code).toMatch(/\binstallGracefulShutdown\s*\(/);
  });

  it('does not also call Nest\'s enableShutdownHooks() (a second signal listener would run every hook twice)', () => {
    expect(code).not.toMatch(/\benableShutdownHooks\s*\(/);
  });

  it('forces exit before Docker would SIGKILL: SHUTDOWN_TIMEOUT_MS < the api service\'s stop_grace_period', () => {
    const m = /\bconst\s+SHUTDOWN_TIMEOUT_MS\s*=\s*([\d_]+)\s*;/.exec(code);
    if (!m) throw new Error('main.ts: no numeric `const SHUTDOWN_TIMEOUT_MS = <number>;` found');
    const timeoutMs = Number(m[1].replace(/_/g, ''));
    const graceMs = apiStopGracePeriodMs(readFileSync(COMPOSE, 'utf8'));
    expect(timeoutMs).toBeLessThan(graceMs);
  });

  it('the compose parser reads the api block, not a neighbour, and fails loudly when absent', () => {
    const sample = 'services:\n  db:\n    stop_grace_period: 5s\n  api:\n    image: x\n    stop_grace_period: 1m\n  web:\n    stop_grace_period: 2s\n';
    expect(apiStopGracePeriodMs(sample)).toBe(60_000);
    expect(() => apiStopGracePeriodMs('services:\n  db:\n    image: y\n')).toThrow(/no top-level `api:`/);
    expect(() => apiStopGracePeriodMs('services:\n  api:\n    image: x\n  web:\n    stop_grace_period: 2s\n')).toThrow(/no parseable/);
  });
});
