/**
 * The process's graceful-shutdown signal handler, extracted from `main.ts` so it can be tested — in process with a
 * fake app, and as a REAL child process that receives a REAL signal.
 *
 * Behaviour (this is what `graceful-shutdown.spec.ts` pins):
 *  - the FIRST signal logs "<SIG> received — starting graceful shutdown (<n>ms timeout)" and calls `app.close()`;
 *  - a SECOND signal while draining is ignored (`close()` is called once);
 *  - `close()` resolves → the timeout is cleared, "Graceful shutdown complete" is logged, exit code 0;
 *  - `close()` rejects → the timeout is cleared, "Shutdown error: <message|unknown>" is reported, exit code 1;
 *  - `close()` hangs past `timeoutMs` → "Shutdown timeout exceeded — forcing exit" is reported, exit code 1.
 *
 * Why the handler must call `exit` itself on every path: a listener on SIGTERM/SIGINT REPLACES Node's default
 * "terminate", so a handler that merely returned would leave the process running forever after a clean close.
 *
 * Why this is the ONLY signal owner and `app.enableShutdownHooks()` is not used: Nest's own listener runs the same
 * hooks and then re-raises the signal, so with both installed every hook ran twice at once and the re-raise could
 * kill the process while the bounded `app.close()` was still draining.
 *
 * `app.close()` runs onModuleDestroy → beforeApplicationShutdown → dispose (HTTP server close, waits for in-flight
 * requests) → onApplicationShutdown (@nestjs/core nest-application-context.js, nest-application.js). The caller picks
 * `timeoutMs` below the container runtime's stop grace period (docker-compose.yml `stop_grace_period`) so this
 * module's own LOGGED forced exit always comes before the runtime's silent SIGKILL.
 *
 * LOADABILITY CONTRACT: this module imports nothing from Nest (type-only imports are erased) and has no dependency
 * beyond Node's `process` and timers, so the spec can transpile this ONE file with the TypeScript compiler and run
 * the emitted code in a plain `node` child process — that is how the spec exercises the REAL code under a real signal.
 * (The host's `node` has no built-in TypeScript support, measured 2026-10-23: ERR_NO_TYPESCRIPT, so a child cannot
 * import the .ts file directly.)
 */

export interface ClosableApp {
  close(): Promise<void>;
}

export interface GracefulShutdownOptions {
  /** How long `app.close()` may take before the process is forced to exit with code 1. */
  timeoutMs: number;
  log: (message: string) => void;
  error: (message: string) => void;
  /** Defaults to `process.exit`. Injected by in-process tests. */
  exit?: (code: number) => void;
  /** Defaults to SIGTERM and SIGINT. */
  signals?: NodeJS.Signals[];
}

export interface GracefulShutdown {
  /** The handler the signal listeners call. Exposed so tests can drive it without raising a signal. */
  shutdown: (signal: string) => Promise<void>;
  /** Removes the listeners this call registered. */
  uninstall: () => void;
}

export function installGracefulShutdown(app: ClosableApp, opts: GracefulShutdownOptions): GracefulShutdown {
  const { timeoutMs, log, error } = opts;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const signals = opts.signals ?? (['SIGTERM', 'SIGINT'] as NodeJS.Signals[]);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return; // a second signal while draining changes nothing
    shuttingDown = true;
    log(`${signal} received — starting graceful shutdown (${timeoutMs}ms timeout)`);
    const timeout = setTimeout(() => {
      error('Shutdown timeout exceeded — forcing exit');
      exit(1);
    }, timeoutMs);
    try {
      await app.close();
      clearTimeout(timeout);
      log('Graceful shutdown complete');
      exit(0);
    } catch (err) {
      clearTimeout(timeout);
      error(`Shutdown error: ${err instanceof Error ? err.message : 'unknown'}`);
      exit(1);
    }
  };

  const listeners = signals.map((signal) => {
    const listener = (): void => void shutdown(signal);
    process.on(signal, listener);
    return { signal, listener };
  });

  return {
    shutdown,
    uninstall: () => {
      for (const { signal, listener } of listeners) process.off(signal, listener);
    },
  };
}
