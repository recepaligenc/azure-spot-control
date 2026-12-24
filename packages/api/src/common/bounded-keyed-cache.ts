/**
 * BOUNDED KEYED CACHE — one eviction policy for the in-memory caches (U6-MEM-1, 2026-07-27).
 *
 * WHAT THE INVENTORY FOUND. Five caches (`RetailPricesService.cache` / `.diskItemsCache` / `.bulkCache`,
 * `AwsIdentityModel.cache`, `GcpCostReader.cache`) each held a TTL — and evicted NOTHING. A TTL on the VALUE only
 * decides whether a hit is fresh enough to serve; the KEY stays in the map forever. So every map grew with the number
 * of distinct keys the process had ever been asked about: region × SKU is in the thousands, and two of those values
 * hold an entire region's price map. `CostManagementService` in the same package already did this correctly with an
 * `evictIfNeeded`, which is what makes the other five an oversight rather than a decision.
 *
 * WHY A SHARED HELPER RATHER THAN FIVE FIXES. Five copies of a retention rule drift, and nothing notices — the same
 * shape as the duplicated security rule that needed a parity gate. This is the single place the policy lives.
 *
 * WHY IT DOES NOT UNIFY THE VALUE TYPE. The five callers store genuinely different things (a price, a promise, an
 * item list, a credential) and compute expiry differently — one from a fetch time plus a TTL that depends on whether
 * the lookup HIT, one from a credential's own expiry minus a refresh skew. Forcing one entry shape on them would mean
 * rewriting their semantics to fit a helper, which is how a cleanup introduces a bug. So this owns only the part they
 * genuinely share: WHEN an entry stops being usable, and WHICH entry goes when the map is full.
 *
 * THE POLICY. On write: drop everything already expired, then, if still over `maxKeys`, drop the entry closest to
 * expiring. Dropping a cache entry is always safe — the caller re-fetches — which is exactly why this is a legitimate
 * eviction policy here, and NOT one for the event sinks, where a dropped entry is a lost event.
 */
export interface BoundedKeyedCacheOptions {
  /** Hard ceiling on entries. Reached only by key-space breadth, not by traffic volume. */
  maxKeys: number;
  /** Injectable clock, so expiry is testable without waiting. */
  now?: () => number;
}

interface Entry<V> {
  value: V;
  expiresAtMs: number;
}

export class BoundedKeyedCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: BoundedKeyedCacheOptions) {
    if (!Number.isInteger(opts.maxKeys) || opts.maxKeys < 1) {
      throw new Error('bounded keyed cache: maxKeys must be a positive integer');
    }
    this.maxKeys = opts.maxKeys;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * The live value, or `undefined` if absent or expired.
   *
   * A read does NOT delete an expired entry, deliberately. Several callers SERVE STALE ON ERROR — if the upstream
   * fetch fails they fall back to the last known value rather than failing the request — and deleting on read would
   * silently remove that fallback, turning a cleanup into a resilience regression. Removal is a WRITE-time concern
   * (`sweepExpired` runs on every `set`), and the cap bounds the map regardless.
   */
  get(key: string): V | undefined {
    const e = this.entries.get(key);
    if (!e || e.expiresAtMs <= this.now()) return undefined;
    return e.value;
  }

  /**
   * The last known value even if expired — for the serve-stale-on-error path ONLY. Never use it on a success path:
   * that would silently ignore the TTL.
   */
  peekStale(key: string): V | undefined {
    return this.entries.get(key)?.value;
  }

  /**
   * The last known value only while it is at most `maxStaleMs` past its expiry — the BOUNDED serve-stale path
   * (LIVE-F10, 2026-10-23). `peekStale` alone serves a value of any age while nothing else is written (the sweep runs
   * only on `set`), so a long upstream outage turned an old value into a current-looking one. A live entry qualifies.
   */
  peekStaleWithin(key: string, maxStaleMs: number): V | undefined {
    const e = this.entries.get(key);
    if (!e || this.now() - e.expiresAtMs > maxStaleMs) return undefined;
    return e.value;
  }

  /** Is there a live entry? Does not extend it. */
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  set(key: string, value: V, expiresAtMs: number): void {
    this.entries.set(key, { value, expiresAtMs });
    this.sweepExpired();
    this.enforceCap();
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Entries currently held, INCLUDING any expired ones not yet swept — so the bound is measurable, not asserted. */
  get size(): number {
    return this.entries.size;
  }

  private sweepExpired(): void {
    const t = this.now();
    for (const [k, e] of this.entries) if (e.expiresAtMs <= t) this.entries.delete(k);
  }

  /**
   * Evict the entry closest to expiring. It is the one whose loss costs the least — it was about to go anyway — and
   * unlike the event sinks, nothing is lost by dropping it: the caller re-fetches.
   */
  private enforceCap(): void {
    while (this.entries.size > this.maxKeys) {
      let victim: string | undefined;
      let soonest = Infinity;
      for (const [k, e] of this.entries) {
        if (e.expiresAtMs < soonest) {
          soonest = e.expiresAtMs;
          victim = k;
        }
      }
      if (victim === undefined) return;
      this.entries.delete(victim);
    }
  }
}
