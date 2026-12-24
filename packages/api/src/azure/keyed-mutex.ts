/**
 * Serializes async operations per key within this process. Used to make Azure
 * tag read-modify-write atomic against concurrent writers (the reconcile worker
 * and user actions both run in the same Node process), eliminating lost updates.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);

    // Drop the entry once OUR tail settles and nobody queued behind us. Without this the map grew MONOTONICALLY
    // with every distinct key the process ever saw (found 2026-07-27 by the in-memory accumulation inventory): keys
    // are per-VM/per-org, VMs churn, and nothing ever deleted. Each entry is small, so it reads as harmless — which
    // is exactly why it survived: a leak proportional to lifetime churn rather than to load shows up as "the
    // long-running instance got slow", months later, with no obvious cause.
    //
    // The identity check is what keeps mutual exclusion intact: we delete ONLY if we are still the current tail, so
    // a queued successor's entry is never removed from under it. There is no window between a caller's
    // `tails.get(key)` and its `tails.set(key, …)` above — they are synchronous with no await between — so this
    // microtask cannot interleave and steal a predecessor a waiting caller has already read.
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });

    await prev.catch(() => undefined); // wait our turn; predecessor errors don't block us
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Map entries currently present: queued tails PLUS any that have settled but whose cleanup microtask has not run
   * yet. Exposed so the bound is TESTABLE rather than asserted (§1.3). It is NOT a count of locks "currently held" —
   * that earlier wording was wrong (codex U6-r5/r6), and the r5 correction silently failed to apply because the
   * edit matched no text while still reporting success. Verified by grep this time.
   */
  get size(): number {
    return this.tails.size;
  }
}
