import { BadRequestException } from '@nestjs/common';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Worker } from 'node:worker_threads';
import { AllExceptionsFilter } from './all-exceptions.filter';
import type { InboundRejectionObserver } from './inbound-rejection.port';

/**
 * Finding `inbound-rejection-latency-isolation` said a slow observer "delays the response flush". This MEASURES it
 * (2026-09-19) instead of reasoning about microtask order: a real Express server, the real filter, an observer that
 * holds the thread for 300ms, and a client on ANOTHER thread — the client has to be elsewhere, because one on this
 * thread could not see anything until the spin ended, whatever the server did.
 *
 * What it shows: the rejected request's response reaches the client WHILE the observer is still spinning. The
 * filter queues the observers and then writes the response in the same synchronous pass, and Node hands those
 * bytes to the socket before the queued work runs. What it does NOT show, and what stays true: while an observer
 * spins, nothing ELSE on this event loop runs — that cost is reported by the sync-budget warning, not prevented.
 */
describe('a slow rejection observer does not hold back the rejected response', () => {
  let server: Server;
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('the response arrives while the observer is still running', async () => {
    const SPIN_MS = 300;
    const spin: { start?: number; end?: number } = {};
    const slow: InboundRejectionObserver = {
      onRejected() {
        spin.start = Date.now();
        while (Date.now() - spin.start < SPIN_MS) { /* hold the thread, synchronously */ }
        spin.end = Date.now();
      },
    };
    const filter = new AllExceptionsFilter([slow]);
    const app = express();
    app.get('/boom', () => { throw new BadRequestException('nope'); });
    app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      filter.catch(err, { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as never);
    });
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const { port } = server.address() as AddressInfo;

    const client = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const http = require('node:http');
      http.get({ host: '127.0.0.1', port: workerData.port, path: '/boom' }, (res) => {
        const firstByteAt = Date.now();
        res.resume();
        res.on('end', () => parentPort.postMessage({ firstByteAt, status: res.statusCode }));
      }).on('error', (e) => parentPort.postMessage({ error: String(e) }));
    `, { eval: true, workerData: { port } });
    const got = await new Promise<{ firstByteAt?: number; status?: number; error?: string }>((resolve) => client.once('message', resolve));
    await client.terminate();

    expect(got.error).toBeUndefined();
    expect(got.status).toBe(400);
    expect(spin.end).toBeDefined(); // the observer really ran, and really held the thread
    // The bytes were at the client before the spin ended — the flush did not wait for the observer.
    expect(got.firstByteAt!).toBeLessThan(spin.end!);
  }, 20_000);
});
