import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The end-to-end harness's memory bound (TEST-F-005). The suite runs in ONE worker that jest replaces when its heap
 * passes `workerIdleMemoryLimit`; `--runInBand` silently switches that off, and a heap ceiling at or below the limit
 * leaves a file no room. Both mistakes only show on a small machine (the hosted runner), so they are pinned here.
 */
describe('e2e harness: bounded memory', () => {
  const api = join(__dirname, '..', '..');
  const script: string = JSON.parse(readFileSync(join(api, 'package.json'), 'utf8')).scripts['test:e2e'];
  const config = JSON.parse(readFileSync(join(api, 'test', 'jest-e2e.json'), 'utf8')) as Record<string, unknown>;
  const megabytes = (text: string) => Number(/^(\d+)MB$/.exec(text)?.[1]);

  it('runs the files one after another in a worker that is replaced at a memory limit', () => {
    expect(config.maxWorkers).toBe(1);
    expect(megabytes(String(config.workerIdleMemoryLimit))).toBeGreaterThan(0);
    expect(script).not.toMatch(/--runInBand|(^|\s)-i(\s|$)/);
  });

  it('gives the worker more heap than the limit at which it is replaced, and allows dynamic import', () => {
    const heap = Number(/--max-old-space-size=(\d+)/.exec(script)?.[1]);
    expect(heap).toBeGreaterThanOrEqual(megabytes(String(config.workerIdleMemoryLimit)) + 1024);
    expect(script).toContain('--experimental-vm-modules');
  });
});
