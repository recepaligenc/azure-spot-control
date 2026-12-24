import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ts from 'typescript';
import { installGracefulShutdown, type GracefulShutdown } from './graceful-shutdown';

describe('installGracefulShutdown (in process, fake app, injected exit, fake timers)', () => {
  let installed: GracefulShutdown | undefined;
  afterEach(() => {
    installed?.uninstall();
    installed = undefined;
    jest.useRealTimers();
  });

  function setup(close: () => Promise<void>, timeoutMs = 1000) {
    jest.useFakeTimers();
    const app = { close: jest.fn(close) };
    const log = jest.fn();
    const error = jest.fn();
    const exit = jest.fn();
    installed = installGracefulShutdown(app, { timeoutMs, log, error, exit, signals: ['SIGTERM', 'SIGINT'] });
    return { app, log, error, exit, shutdown: installed.shutdown };
  }

  it('exits 0 once after a clean close and logs both lines', async () => {
    const { app, log, error, exit, shutdown } = setup(async () => undefined);
    await shutdown('SIGTERM');
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'SIGTERM received — starting graceful shutdown (1000ms timeout)',
      'Graceful shutdown complete',
    ]);
    expect(error).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    // the timeout was cleared: advancing past it must not force an exit
    jest.advanceTimersByTime(5000);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('exits 1 with the error message when close() rejects with an Error', async () => {
    const { log, error, exit, shutdown } = setup(async () => {
      throw new Error('mongo went away');
    });
    await shutdown('SIGINT');
    expect(error).toHaveBeenCalledWith('Shutdown error: mongo went away');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).not.toHaveBeenCalledWith('Graceful shutdown complete');
    jest.advanceTimersByTime(5000);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('reports "unknown" when close() rejects with a non-Error', async () => {
    const { error, exit, shutdown } = setup(() => Promise.reject({ code: 42 }));
    await shutdown('SIGTERM');
    expect(error).toHaveBeenCalledWith('Shutdown error: unknown');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('forces exit 1 exactly at timeoutMs when close() hangs', async () => {
    const { error, exit, shutdown } = setup(() => new Promise<void>(() => undefined), 1000);
    void shutdown('SIGTERM');
    await Promise.resolve();
    jest.advanceTimersByTime(999);
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(error).toHaveBeenCalledWith('Shutdown timeout exceeded — forcing exit');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('ignores a second signal while draining (close() called once)', async () => {
    let finish!: () => void;
    const { app, log, exit, shutdown } = setup(() => new Promise<void>((resolve) => { finish = resolve; }));
    const first = shutdown('SIGTERM');
    await shutdown('SIGINT'); // second signal: returns immediately, does nothing
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    finish();
    await first;
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('registers one listener per signal and uninstall removes exactly those', () => {
    const before = { term: process.listenerCount('SIGTERM'), int: process.listenerCount('SIGINT') };
    setup(async () => undefined);
    expect(process.listenerCount('SIGTERM')).toBe(before.term + 1);
    expect(process.listenerCount('SIGINT')).toBe(before.int + 1);
    installed!.uninstall();
    expect(process.listenerCount('SIGTERM')).toBe(before.term);
    expect(process.listenerCount('SIGINT')).toBe(before.int);
  });
});

/**
 * The REAL module — the source of graceful-shutdown.ts transpiled by the TypeScript compiler, no reimplementation —
 * loaded by a plain `node` child that receives a REAL signal. (The host's node cannot import .ts directly: it has no
 * built-in TypeScript support.) Every wait is bounded; the child is always killed in `afterEach`.
 */
describe('installGracefulShutdown (real child process, real SIGTERM)', () => {
  let dir: string;
  let modulePath: string;
  let child: ChildProcess | undefined;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'graceful-shutdown-spec-'));
    const source = readFileSync(join(__dirname, 'graceful-shutdown.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    modulePath = join(dir, 'graceful-shutdown.cjs');
    writeFileSync(modulePath, outputText);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child = undefined;
  });

  const harness = (closeBody: string, timeoutMs: number) => `
    const { installGracefulShutdown } = require(${JSON.stringify(modulePath)});
    const app = { close: () => ${closeBody} };
    installGracefulShutdown(app, {
      timeoutMs: ${timeoutMs},
      log: (m) => console.log(m),
      error: (m) => console.error(m),
    });
    setInterval(() => {}, 1000); // keep the loop alive until a signal arrives
    console.log('ready');
  `;

  function run(closeBody: string, timeoutMs: number) {
    const cp = spawn(process.execPath, ['-e', harness(closeBody, timeoutMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
    child = cp;
    let stdout = '';
    let stderr = '';
    cp.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    cp.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
    const bounded = <T>(p: Promise<T>, what: string, ms: number) => {
      let t: NodeJS.Timeout;
      return Promise.race([
        p.finally(() => clearTimeout(t)),
        new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error(`timed out waiting for ${what}\nstdout: ${stdout}\nstderr: ${stderr}`)), ms); }),
      ]);
    };
    const ready = bounded(new Promise<void>((resolve, reject) => {
      const poll = setInterval(() => { if (stdout.includes('ready')) { clearInterval(poll); resolve(); } }, 20);
      cp.once('exit', () => { clearInterval(poll); if (!stdout.includes('ready')) reject(new Error(`child exited before ready\nstderr: ${stderr}`)); });
    }), 'ready', 5000);
    const exited = bounded(new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      cp.once('exit', (code, signal) => resolve({ code, signal }));
    }), 'exit', 5000);
    return { cp, ready, exited, out: () => ({ stdout, stderr }) };
  }

  it('SIGTERM → close() resolves after ~200 ms → logs in order and exits 0', async () => {
    const { cp, ready, exited, out } = run('new Promise((resolve) => setTimeout(resolve, 200))', 5000);
    await ready;
    cp.kill('SIGTERM');
    const { code, signal } = await exited;
    const { stdout, stderr } = out();
    expect({ code, signal }).toEqual({ code: 0, signal: null });
    expect(stdout.trim().split('\n')).toEqual([
      'ready',
      'SIGTERM received — starting graceful shutdown (5000ms timeout)',
      'Graceful shutdown complete',
    ]);
    expect(stderr).toBe('');
  }, 10_000);

  it('SIGTERM → close() never resolves → forced exit 1 with the timeout line', async () => {
    const { cp, ready, exited, out } = run('new Promise(() => {})', 300);
    await ready;
    cp.kill('SIGTERM');
    const { code, signal } = await exited;
    const { stdout, stderr } = out();
    expect({ code, signal }).toEqual({ code: 1, signal: null });
    expect(stdout.trim().split('\n')).toEqual([
      'ready',
      'SIGTERM received — starting graceful shutdown (300ms timeout)',
    ]);
    expect(stderr.trim()).toBe('Shutdown timeout exceeded — forcing exit');
  }, 10_000);

  it('SIGTERM → close() rejects → exit 1 with the error line', async () => {
    const { cp, ready, exited, out } = run("Promise.reject(new Error('close failed'))", 5000);
    await ready;
    cp.kill('SIGTERM');
    const { code, signal } = await exited;
    expect({ code, signal }).toEqual({ code: 1, signal: null });
    expect(out().stderr.trim()).toBe('Shutdown error: close failed');
  }, 10_000);
});
