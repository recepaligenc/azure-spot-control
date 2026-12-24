import type { NextFunction, Request, Response, RequestHandler } from 'express';
import { createServer, type RequestListener, type Server } from 'node:http';

export const GATEWAY_SHUTDOWN_MS = 25_000;

export interface GatewayWork {
  run<T>(operation: () => Promise<T>): Promise<T>;
}

/** Keep the actual asynchronous handler alive after a disconnected socket has closed. */
export function trackedHandler(work: GatewayWork | undefined,
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => work ? work.run(() => handler(req, res, next)) : handler(req, res, next);
}

interface ShutdownOptions {
  closeResources: () => Promise<void>;
  log: (message: string) => void;
  error: (message: string) => void;
  timeoutMs?: number;
  exit?: (code: number) => void;
}

/** Owns the gateway's two HTTP listeners and boot/retry lifecycle. HTTP/session work drains before Mongo closes. */
export class GatewayShutdown {
  private readonly servers = new Set<Server>();
  private readonly retries = new Set<ReturnType<typeof setTimeout>>();
  private bootSettled: Promise<unknown> = Promise.resolve();
  private draining?: Promise<void>;
  private activeWork = 0;
  private readonly idleWaiters = new Set<() => void>();
  private stopped = false;
  private finished = false;

  constructor(private readonly options: ShutdownOptions) {}

  get stopping(): boolean { return this.stopped; }

  /** Register before yielding to the event loop; a signal during boot must wait for late resource acquisition. */
  trackBoot(boot: Promise<unknown>): void { this.bootSettled = boot.catch(() => undefined); }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.activeWork++;
    try { return await operation(); }
    finally {
      if (--this.activeWork === 0) {
        for (const resolve of this.idleWaiters) resolve();
        this.idleWaiters.clear();
      }
    }
  }

  private async waitForWork(): Promise<void> {
    while (this.activeWork > 0) await new Promise<void>(resolve => this.idleWaiters.add(resolve));
  }

  installSignals(): () => void {
    const listeners = (['SIGTERM', 'SIGINT'] as const).map(signal => {
      const listener = () => { void this.stop(signal); };
      process.on(signal, listener);
      return { signal, listener };
    });
    return () => { for (const { signal, listener } of listeners) process.off(signal, listener); };
  }

  retry(callback: () => void, delayMs: number): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.retries.delete(timer);
      if (!this.stopped) callback();
    }, delayMs);
    timer.unref();
    this.retries.add(timer);
  }

  /** `host` unset = every interface, IPv4 and IPv6 (the container case); set = that address only. */
  async listen(app: RequestListener, port: number, host?: string): Promise<Server> {
    if (this.stopped) throw new Error('gateway is stopping');
    const server = createServer((req, res) => {
      // Also fence requests arriving on a pre-existing keep-alive socket after the first signal.
      if (this.stopped) {
        res.writeHead(503, { Connection: 'close', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 503, code: 'gateway_stopping', message: 'service is restarting — try again' }));
        return;
      }
      app(req, res);
    });
    this.servers.add(server);
    await new Promise<void>((resolve, reject) => {
      let listening = false;
      server.on('error', error => {
        if (!listening) reject(error);
        else void this.stop('listener-error', 1);
      });
      const onListening = () => { listening = true; resolve(); };
      if (host) server.listen(port, host, onListening);
      else server.listen(port, onListening);
    });
    return server;
  }

  stop(reason: string, exitCode = 0): Promise<void> {
    if (this.stopped) return this.draining ?? Promise.resolve();
    this.stopped = true;
    for (const timer of this.retries) clearTimeout(timer);
    this.retries.clear();
    this.options.log(`${reason}: draining gateway`);
    this.draining = this.drain(exitCode);
    return this.draining;
  }

  private async drain(exitCode: number): Promise<void> {
    const finish = (code: number, message: string) => {
      if (this.finished) return;
      this.finished = true;
      (code === 0 ? this.options.log : this.options.error)(message);
      (this.options.exit ?? process.exit)(code);
    };
    const deadline = setTimeout(() => {
      for (const server of this.servers) server.closeAllConnections();
      finish(1, 'Gateway shutdown deadline exceeded; forcing exit');
    }, this.options.timeoutMs ?? GATEWAY_SHUTDOWN_MS);
    try {
      const closes = [...this.servers].map(server => new Promise<void>((resolve, reject) => {
        server.close(error => {
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        });
      }));
      // Boot checks stopping after each await, so it cannot publish a late listener or discovery result.
      const closed = Promise.allSettled(closes);
      await this.bootSettled;
      const results = await closed;
      await this.waitForWork();
      await this.options.closeResources();
      if (results.some(result => result.status === 'rejected')) throw new Error('listener close failed');
      finish(exitCode, exitCode === 0 ? 'Gateway shutdown complete' : 'Gateway stopped after failure');
    } catch {
      finish(1, 'Gateway shutdown failed');
    } finally {
      clearTimeout(deadline);
    }
  }
}
