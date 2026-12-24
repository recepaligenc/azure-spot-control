/**
 * In-flight tracker for a background worker's passes, so shutdown can wait for a pass that is already running.
 *
 * Why it exists: `app.close()` runs every `onModuleDestroy`, then the HTTP dispose, then `onApplicationShutdown`,
 * where `MongoService` closes the platform client. A worker whose `onModuleDestroy` only clears its timer and
 * returns leaves a pass that was already running free to write after that close. Each worker therefore wraps its
 * pass in `begin()`/`end()`, and `onModuleDestroy` calls `stopAndDrain()`: stop admitting passes, then wait for the
 * running one. Nest awaits the hook; the process-wide budget in `graceful-shutdown.ts` bounds the whole shutdown, so
 * the helper deliberately has no timeout of its own.
 *
 * Usage inside a worker's pass (the worker keeps its own overlap guard and return type):
 *
 *     const end = this.inFlight.begin();
 *     if (!end) return <what the pass returns when it does not run>;
 *     try { ... } finally { end(); }
 *
 * `begin()` returns `undefined` once `stop()` has been called, so a timer tick that fires after shutdown began, or a
 * one-shot boot timer that was never cleared, starts nothing. `end` is idempotent. `drain()` never rejects: it waits
 * for passes to END, and a failed pass is the worker's own concern (logged by its existing handling) — it must not
 * abort the other shutdown hooks.
 */
export class InFlight {
  private stopped = false;
  private active = 0;
  /** The one promise every concurrent `drain()` shares; created on demand, settled when the last pass ends. */
  private idle?: Promise<void>;
  private wake?: () => void;

  /** True once `stop()` was called; no further pass is admitted. */
  get stopping(): boolean {
    return this.stopped;
  }

  /** Number of admitted passes that have not ended yet. */
  get inFlight(): number {
    return this.active;
  }

  /** Admits a pass and returns its `end` callback, or `undefined` when the worker is stopping. */
  begin(): (() => void) | undefined {
    if (this.stopped) return undefined;
    this.active += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.active -= 1;
      if (this.active === 0) {
        const wake = this.wake;
        this.idle = undefined;
        this.wake = undefined;
        wake?.();
      }
    };
  }

  /** Stops admitting new passes. Idempotent. */
  stop(): void {
    this.stopped = true;
  }

  /** Resolves once no admitted pass is running (immediately when none is). Never rejects. */
  drain(): Promise<void> {
    if (this.active === 0) return Promise.resolve();
    this.idle ??= new Promise<void>((resolve) => { this.wake = resolve; });
    return this.idle;
  }

  /** `stop()` then `drain()` — what a worker's `onModuleDestroy` awaits after clearing its timer. */
  async stopAndDrain(): Promise<void> {
    this.stop();
    await this.drain();
  }
}
