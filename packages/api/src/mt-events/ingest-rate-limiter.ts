/**
 * PURE in-process per-endpoint token bucket for the session-less ingest edge (design §5 T4 — DoS / amplification).
 *
 * `check(endpointId)` is called FIRST in `MtEventsService.ingest`, BEFORE any DB read / auth / ARM work, keyed by the
 * RAW endpointId straight from the URL — so a forged/unknown-endpoint flood is also bounded and does zero expensive
 * work (returns 429 RATE_LIMITED). A token bucket (not a fixed window) absorbs a legitimate Event-Grid burst yet caps
 * the sustained rate.
 *
 * Memory safety: the per-endpoint state map is BOUNDED (`maxKeys`). Because the key can be an attacker-chosen unknown
 * endpointId, an unbounded map would itself be the DoS — at the cap the least-recently-seen bucket is evicted (its
 * tokens were near-refilled anyway, so eviction never grants a flooder MORE budget than a fresh bucket would).
 *
 * Single-process by design (the modular-monolith deploy, project CLAUDE.md). A future multi-instance gateway moves
 * this to a shared store (Redis); the seam is the `IngestRateLimiter` class, swapped without touching the service.
 */

interface Bucket {
  tokens: number; // current whole+fractional tokens available
  lastRefillMs: number; // when `tokens` was last advanced
  lastSeenMs: number; // for LRU eviction at the cap
}

export interface IngestRateLimiterOptions {
  /** Bucket capacity = the max instantaneous burst absorbed. Matches the OPTIONS `allowedRate` hint (100). */
  capacity?: number;
  /** Sustained refill, tokens per second. */
  refillPerSecond?: number;
  /** Max distinct endpoint keys held — bounds memory against an unknown-endpoint key flood. */
  maxKeys?: number;
  /** Injectable clock (ms) for deterministic tests; defaults to Date.now. */
  now?: () => number;
}

const DEFAULT_CAPACITY = 100;
const DEFAULT_REFILL_PER_SECOND = 100;
const DEFAULT_MAX_KEYS = 10_000;

export class IngestRateLimiter {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(opts: IngestRateLimiterOptions = {}) {
    this.capacity = opts.capacity ?? DEFAULT_CAPACITY;
    this.refillPerSecond = opts.refillPerSecond ?? DEFAULT_REFILL_PER_SECOND;
    this.maxKeys = opts.maxKeys ?? DEFAULT_MAX_KEYS;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Consume one token for `endpointId`. Returns true if allowed (a token was available), false if the bucket is
   * empty (→ the caller answers 429). Refills lazily by elapsed time, capped at `capacity`.
   */
  check(endpointId: string): boolean {
    const nowMs = this.now();
    let bucket = this.buckets.get(endpointId);
    if (!bucket) {
      this.evictIfFull();
      bucket = { tokens: this.capacity, lastRefillMs: nowMs, lastSeenMs: nowMs };
      this.buckets.set(endpointId, bucket);
    } else {
      const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSecond);
      bucket.lastRefillMs = nowMs;
      bucket.lastSeenMs = nowMs;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    return false;
  }

  /** Evict the least-recently-seen bucket when the key map is at its cap (memory bound for an unknown-key flood). */
  private evictIfFull(): void {
    if (this.buckets.size < this.maxKeys) return;
    let oldestKey: string | undefined;
    let oldestSeen = Infinity;
    for (const [key, b] of this.buckets) {
      if (b.lastSeenMs < oldestSeen) {
        oldestSeen = b.lastSeenMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) this.buckets.delete(oldestKey);
  }
}
