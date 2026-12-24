import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ts from 'typescript';

/**
 * SIGTERM against a REAL Nest application in a REAL child process (finding F9 remainder, worklist `f9-remainder`).
 *
 * What this adds beside `shutdown-hooks.e2e-spec.ts` (which calls `app.close()` in process) and
 * `src/common/graceful-shutdown.spec.ts` (a real signal, but a FAKE app): the production shutdown wiring — the
 * transpiled `src/common/graceful-shutdown.ts`, the very module `main.ts` installs — driving a real `NestFactory`
 * application with a really listening HTTP server, so a real signal runs the real Nest lifecycle:
 *   onModuleDestroy → beforeApplicationShutdown → HTTP server close (waits for in-flight requests) → onApplicationShutdown.
 * The "store" the child closes in `onApplicationShutdown` stands in for `MongoService` (which closes the platform client
 * there). It needs no Mongo, so this suite is hermetic; the real MongoService ordering is proven in
 * `shutdown-hooks.e2e-spec.ts`, and that `main.ts` installs this handler is pinned by `src/main.wiring.spec.ts`.
 *
 * It is NOT the compiled `main.ts` (booting that needs Vault/Mongo/secrets): a source-only child cannot load .ts on
 * this host's node (ERR_NO_TYPESCRIPT), so the child is plain JavaScript that requires Nest and the one transpiled module.
 */
const PACKAGE_DIR = join(__dirname, '..');
const SLOW_REQUEST_MS = 800;
const CHILD_SHUTDOWN_BUDGET_MS = 10_000;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('SIGTERM against a real Nest app in a child process', () => {
  let dir: string;
  let shutdownModule: string;
  let child: ChildProcess | undefined;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'shutdown-sigterm-e2e-'));
    const source = readFileSync(join(PACKAGE_DIR, 'src', 'common', 'graceful-shutdown.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    shutdownModule = join(dir, 'graceful-shutdown.cjs');
    writeFileSync(shutdownModule, outputText);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child = undefined;
  });

  const childScript = (modulePath: string): string => `
    require('reflect-metadata');
    const { NestFactory } = require('@nestjs/core');
    const { Module } = require('@nestjs/common');
    const { installGracefulShutdown } = require(${JSON.stringify(modulePath)});
    const event = (name) => console.log('EVENT ' + name);

    // Lifecycle probe: records the order Nest runs the hooks in. 'onApplicationShutdown' is where MongoService closes.
    class LifecycleProbe {
      onModuleDestroy() { event('onModuleDestroy'); }
      beforeApplicationShutdown() { event('beforeApplicationShutdown'); }
      onApplicationShutdown() { event('onApplicationShutdown(store-closed)'); }
    }
    class AppModule {}
    Module({ providers: [LifecycleProbe] })(AppModule);

    (async () => {
      const app = await NestFactory.create(AppModule, { logger: false });
      const express = app.getHttpAdapter().getInstance();
      express.get('/slow', (req, res) => {
        event('request-started');
        setTimeout(() => res.end('done'), ${SLOW_REQUEST_MS});
        res.on('finish', () => event('request-finished'));
      });
      express.get('/fast', (req, res) => res.end('ok'));
      await app.listen(0, '127.0.0.1');
      const server = app.getHttpServer();
      server.on('close', () => event('http-closed'));
      // Exactly main.ts's wiring: one handler, no app.enableShutdownHooks().
      installGracefulShutdown(app, { timeoutMs: ${CHILD_SHUTDOWN_BUDGET_MS}, log: (m) => console.log('LOG ' + m), error: (m) => console.error('ERR ' + m) });
      console.log('READY ' + server.address().port);
    })().catch((err) => { console.error('BOOT FAILED ' + (err && err.stack || err)); process.exit(2); });
  `;

  function start() {
    const cp = spawn(process.execPath, ['-e', childScript(shutdownModule)], { cwd: PACKAGE_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    child = cp;
    let stdout = '';
    let stderr = '';
    cp.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    cp.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
    const lines = (): string[] => stdout.split('\n').filter(Boolean);
    const diag = (): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

    const until = async (what: string, predicate: () => boolean, ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${diag()}`);
        await wait(20);
      }
    };
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      cp.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const boundedExit = (ms: number) => Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`child did not exit within ${ms} ms\n${diag()}`)), ms).unref()),
    ]);
    const ready = async (): Promise<number> => {
      await until('READY', () => stdout.includes('READY '), 20_000);
      return Number(/READY (\d+)/.exec(stdout)![1]);
    };
    return { cp, lines, diag, until, ready, boundedExit };
  }

  /** One request on its own socket (`agent: false` → `Connection: close`). */
  const get = (port: number, path: string): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => { body += c.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }).on('error', reject);
    });

  it('idle app: SIGTERM runs the shutdown hooks in Nest order, then exits 0', async () => {
    const run = start();
    const port = await run.ready();
    expect(await get(port, '/fast')).toEqual({ status: 200, body: 'ok' });

    run.cp.kill('SIGTERM');
    const { code, signal } = await run.boundedExit(15_000);

    expect({ code, signal }).toEqual({ code: 0, signal: null });
    const events = run.lines().filter((l) => l.startsWith('EVENT ') || l.startsWith('LOG '));
    expect(events).toEqual([
      `LOG SIGTERM received — starting graceful shutdown (${CHILD_SHUTDOWN_BUDGET_MS}ms timeout)`,
      'EVENT onModuleDestroy',
      'EVENT beforeApplicationShutdown',
      'EVENT http-closed',
      'EVENT onApplicationShutdown(store-closed)',
      'LOG Graceful shutdown complete',
    ]);
  }, 40_000);

  it('a request in flight at SIGTERM is answered, new connections are refused, and the store closes only after the HTTP server has', async () => {
    const run = start();
    const port = await run.ready();

    const slow = get(port, '/slow');
    await run.until('request-started', () => run.lines().includes('EVENT request-started'), 5_000);
    run.cp.kill('SIGTERM');
    await run.until('the shutdown to begin', () => run.lines().includes('EVENT beforeApplicationShutdown'), 5_000);

    // The listener stops accepting as soon as the HTTP close starts, while the slow request is still being served.
    let refused = false;
    const deadline = Date.now() + SLOW_REQUEST_MS - 200;
    while (!refused && Date.now() < deadline) {
      try { await get(port, '/fast'); await wait(20); } catch (err) { refused = (err as NodeJS.ErrnoException).code === 'ECONNREFUSED'; }
    }
    expect(refused).toBe(true);

    expect(await slow).toEqual({ status: 200, body: 'done' });
    const { code } = await run.boundedExit(15_000);
    expect(code).toBe(0);

    const events = run.lines().filter((l) => l.startsWith('EVENT ') || l.startsWith('LOG '));
    const at = (needle: string): number => events.indexOf(needle);
    expect(at('EVENT request-finished')).toBeGreaterThan(-1);
    expect(at('EVENT request-finished')).toBeLessThan(at('EVENT http-closed'));
    expect(at('EVENT http-closed')).toBeLessThan(at('EVENT onApplicationShutdown(store-closed)'));
    expect(at('EVENT onApplicationShutdown(store-closed)')).toBeLessThan(at('LOG Graceful shutdown complete'));
  }, 40_000);

  it('an idle keep-alive client does not hold the shutdown open', async () => {
    const run = start();
    const port = await run.ready();

    const agent = new http.Agent({ keepAlive: true });
    try {
      await new Promise<void>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/fast', agent }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
      });
      const started = Date.now();
      run.cp.kill('SIGTERM');
      const { code } = await run.boundedExit(15_000);
      expect(code).toBe(0);
      // Well inside the child's own forced-exit budget: the idle socket was closed, not waited out.
      expect(Date.now() - started).toBeLessThan(CHILD_SHUTDOWN_BUDGET_MS / 2);
      expect(run.lines()).toContain('LOG Graceful shutdown complete');
    } finally {
      agent.destroy();
    }
  }, 40_000);
});
