import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import session from 'express-session';
import type { Collection } from 'mongodb';
import { GatewayShutdown, trackedHandler } from './shutdown';
import { GatewaySessionStore, type GatewaySessionDocument } from './session-store';
import { sessionRoutes } from './routes/session';
import type { SessionRouteDeps } from './routes/session';
import { createSessionCrypto } from './session-crypto';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const tick = () => new Promise<void>(r => setImmediate(r));
const port = (server: http.Server) => (server.address() as AddressInfo).port;
function fixture(timeoutMs = 2000) {
  const closeResources = jest.fn(async () => undefined);
  const exit = jest.fn();
  const shutdown = new GatewayShutdown({ closeResources, exit, timeoutMs, log: jest.fn(), error: jest.fn() });
  return { shutdown, closeResources, exit };
}
const fetchLocal = (server: http.Server) => fetch(`http://127.0.0.1:${port(server)}/`, { headers: { Connection: 'close' } });

describe('gateway shutdown', () => {
  it('listens on the one address it is given (a host-run development gateway: this machine only)', async () => {
    const h = fixture();
    const server = await h.shutdown.listen((_req, res) => res.end('ok'), 0, '127.0.0.1');
    expect((server.address() as { address: string }).address).toBe('127.0.0.1');
    expect(await (await fetchLocal(server)).text()).toBe('ok');
    await h.shutdown.stop('SIGTERM');
  });

  it('drains both listeners and ignores repeated stop requests', async () => {
    const h = fixture();
    const entered = [deferred(), deferred()]; const release = [deferred(), deferred()];
    const servers = await Promise.all(entered.map((ready, i) => h.shutdown.listen((_req, res) => {
      ready.resolve(); void release[i].promise.then(() => res.end('complete'));
    }, 0)));
    const firstPort = port(servers[0]);
    const responses = servers.map(fetchLocal);
    await Promise.all(entered.map(d => d.promise));
    const stop = h.shutdown.stop('SIGTERM');
    expect(h.shutdown.stop('SIGINT')).toBe(stop);
    await tick(); expect(h.closeResources).not.toHaveBeenCalled();
    release[0].resolve(); expect(await (await responses[0]).text()).toBe('complete');
    expect(h.closeResources).not.toHaveBeenCalled();
    release[1].resolve(); expect(await (await responses[1]).text()).toBe('complete');
    await stop; expect(h.closeResources).toHaveBeenCalledTimes(1); expect(h.exit).toHaveBeenCalledWith(0);
    await expect(fetch(`http://127.0.0.1:${firstPort}/`)).rejects.toThrow();
  });

  it('fences new pipelined work on an admitted socket after stopping', async () => {
    const net = await import('node:net');
    const h = fixture(); const admitted = deferred(); const release = deferred(); let calls = 0;
    const server = await h.shutdown.listen((_req, res) => { calls++; admitted.resolve(); void release.promise.then(() => res.end('first')); }, 0);
    const socket = net.connect(port(server), '127.0.0.1'); let output = '';
    socket.on('data', chunk => { output += chunk.toString(); });
    await once(socket, 'connect');
    socket.write('GET /first HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await admitted.promise;
    const stop = h.shutdown.stop('SIGTERM');
    socket.write('GET /second HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    await tick(); release.resolve(); await once(socket, 'close'); await stop;
    expect(calls).toBe(1); expect(output).toContain('503 Service Unavailable'); expect(output).toContain('gateway_stopping');
  });

  it('waits for late boot resources and cancels scheduled discovery retries', async () => {
    const h = fixture(); const boot = deferred(); const retry = jest.fn();
    h.shutdown.trackBoot(boot.promise); h.shutdown.retry(retry, 1);
    const stop = h.shutdown.stop('SIGTERM'); await tick();
    expect(h.closeResources).not.toHaveBeenCalled();
    await expect(h.shutdown.listen((_req, res) => res.end(), 0)).rejects.toThrow('stopping');
    boot.resolve(); await stop; await new Promise(r => setTimeout(r, 10));
    expect(retry).not.toHaveBeenCalled(); expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('fails once within its deadline when admitted work never settles', async () => {
    const h = fixture(20); const release = deferred(); const entered = deferred();
    const work = h.shutdown.run(async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const stop = h.shutdown.stop('SIGTERM'); await new Promise(r => setTimeout(r, 40));
    expect(h.exit).toHaveBeenCalledTimes(1); expect(h.exit).toHaveBeenCalledWith(1);
    expect(h.closeResources).not.toHaveBeenCalled();
    release.resolve(); await work; await stop; expect(h.exit).toHaveBeenCalledTimes(1);
  });

  it('reports resource cleanup failure instead of a successful shutdown', async () => {
    const h = fixture(); h.closeResources.mockRejectedValueOnce(new Error('Mongo close failed'));
    await h.shutdown.stop('SIGTERM'); expect(h.exit).toHaveBeenCalledWith(1);
  });

  it('keeps the actual login handler and encrypted session save alive after client abort', async () => {
    const h = fixture(); const loginEntered = deferred(); const loginRelease = deferred();
    const encryptEntered = deferred(); const encryptRelease = deferred();
    const crypto = createSessionCrypto({ activeKid: 'test', keys: { test: Buffer.alloc(32, 4).toString('base64') } });
    const rows = { updateOne: jest.fn(async () => undefined) };
    const store = new GatewaySessionStore(rows as unknown as Collection<GatewaySessionDocument>, {
      ...crypto,
      encrypt: async value => { encryptEntered.resolve(); await encryptRelease.promise; return crypto.encrypt(value); },
    }, h.shutdown);
    const oidc = { startLogin: async () => {
      loginEntered.resolve(); await loginRelease.promise;
      return { url: 'http://idp.invalid/login', state: 'state', nonce: 'nonce', codeVerifier: 'verifier' };
    } };
    const app = express();
    app.use(session({ secret: 'test-only-session-secret', store, resave: false, saveUninitialized: false }));
    app.use('/session', sessionRoutes({ cfg: { publicOrigin: 'http://localhost' }, csrf: { protection: (_req: unknown, _res: unknown, next: () => void) => next() }, oidc, work: h.shutdown } as unknown as SessionRouteDeps));
    const server = await h.shutdown.listen(app, 0);
    const req = http.get(`http://127.0.0.1:${port(server)}/session/login`); req.on('error', () => undefined);
    await loginEntered.promise;
    const disconnected = new Promise<void>(resolve => req.once('close', resolve));
    req.destroy(); await disconnected;
    const stop = h.shutdown.stop('SIGTERM'); await tick();
    expect(h.closeResources).not.toHaveBeenCalled();
    loginRelease.resolve(); await encryptEntered.promise; await tick();
    expect(h.closeResources).not.toHaveBeenCalled(); expect(rows.updateOne).not.toHaveBeenCalled();
    encryptRelease.resolve(); await stop;
    expect(rows.updateOne).toHaveBeenCalledTimes(1); expect(h.closeResources).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('includes store callback dispatch and nested asynchronous work in the same drain', async () => {
    const h = fixture(); const deleteRelease = deferred(); const nextRelease = deferred(); const nextEntered = deferred();
    const store = new GatewaySessionStore({ deleteOne: async () => { await deleteRelease.promise; } } as unknown as Collection<GatewaySessionDocument>, {} as never, h.shutdown);
    store.destroy('session', () => { void h.shutdown.run(async () => { nextEntered.resolve(); await nextRelease.promise; }); });
    const stop = h.shutdown.stop('SIGTERM'); deleteRelease.resolve(); await nextEntered.promise; await tick();
    expect(h.closeResources).not.toHaveBeenCalled(); nextRelease.resolve(); await stop;
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('tracks rejected Express handlers until the error reaches Express', async () => {
    const h = fixture(); const release = deferred(); const next = jest.fn();
    const handler = trackedHandler(h.shutdown, async () => { await release.promise; throw new Error('route failure'); });
    const promise = Promise.resolve(handler({} as never, {} as never, next));
    const rejected = expect(promise).rejects.toThrow('route failure');
    const stop = h.shutdown.stop('SIGTERM'); await tick(); expect(h.closeResources).not.toHaveBeenCalled();
    release.resolve(); await rejected; await stop; expect(h.exit).toHaveBeenCalledWith(0);
  });
});


// Run the real controller in a fresh process: mocked exit cannot prove PID1 signal handling.
describe('real process signal shutdown', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('%s drains two listeners then exits zero', async signal => {
    const source = ts.transpileModule(readFileSync(path.join(__dirname, 'shutdown.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const child = spawn(process.execPath, ['-e', `
      const module = { exports: {} }; const exports = module.exports;
      ${source}
      const lifecycle = new module.exports.GatewayShutdown({
        closeResources: async () => console.log('RESOURCES_CLOSED'),
        log: console.log, error: console.error, timeoutMs: 2000
      });
      lifecycle.installSignals();
      Promise.all([0, 0].map(() => lifecycle.listen((_req, res) => {
        console.log('ADMITTED'); setTimeout(() => res.end('drained'), 100);
      }, 0))).then(servers => console.log('READY:' + JSON.stringify(servers.map(s => s.address().port))));
    `], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let errors = '';
    child.stdout.on('data', b => { output += b.toString(); }); child.stderr.on('data', b => { errors += b.toString(); });
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, sig) => resolve({ code, signal: sig })));
    const waitLine = async (predicate: () => boolean) => {
      const deadline = Date.now() + 3000;
      while (!predicate()) { if (Date.now() > deadline) throw new Error('Child readiness timeout: ' + errors); await new Promise(r => setTimeout(r, 5)); }
    };
    try {
      await waitLine(() => output.includes('READY:'));
      const ports = JSON.parse(output.match(/READY:(\[[^\n]+\])/)![1]) as number[];
      const responses = ports.map(p => fetch(`http://127.0.0.1:${p}/`, { headers: { Connection: 'close' } }));
      await waitLine(() => output.split('ADMITTED').length === 3);
      child.kill(signal); child.kill(signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT');
      expect(await Promise.all(responses.map(async r => (await r).text()))).toEqual(['drained', 'drained']);
      expect(await ended).toEqual({ code: 0, signal: null });
      expect(output.match(/RESOURCES_CLOSED/g)).toHaveLength(1);
      expect(output.match(/Gateway shutdown complete/g)).toHaveLength(1);
      expect(errors).toBe('');
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
  });
});
