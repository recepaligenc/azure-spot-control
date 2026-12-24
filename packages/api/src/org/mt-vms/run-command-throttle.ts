import { Injectable } from '@nestjs/common';

interface RateEntry {
  count: number;
  windowStart: number;
}

/** Parse a positive-finite-integer env override, else fall back to the default (fail-safe against a misconfig that
 *  would disable the limiter — e.g. a negative cap or an Infinity window; codex). */
const posInt = (v: string | undefined, def: number): number => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : def;
};

/**
 * Abuse guard for `run-command` (arbitrary ROOT guest execution on a managed VM — the most dangerous + most
 * expensive rich op: a single call holds an HTTP worker up to ~120s). Two independent limits (§5.2 — rate-limit
 * anything expensive/abuse-prone; §5.6 — the abuse case is DoS-by-worker-exhaustion + spamming a VM's guest):
 *   1. a per-(org,user) sliding-window RATE limit → 429 when exceeded (no side effect on reject), and
 *   2. a per-VM in-flight MUTEX so two concurrent commands can't run on the same box (conflicting guest scripts +
 *      a doubled 120s worker hold) → 409 on the second.
 * In-memory + hard-capped, mirroring `LoginRateLimiter` (single-instance laptop deployment — a MULTI-instance deploy
 * would multiply the per-user budget AND break the mutex, since neither the map nor the Set is shared; that is an
 * explicit deploy invariant, not a silent assumption). An attacker rotating identities cannot grow the map unbounded.
 *
 * The RATE limit is a FIXED window anchored at the first hit (not a rolling window): worst case a caller can fire up
 * to ~2× the cap straddling a reset boundary. That is acceptable for an abuse guard (the goal is bounding sustained
 * hammering, not a precise rolling quota) — if a strict rolling limit is ever needed, switch to a token bucket.
 *
 * LIMITATION (deferred, tracked — the real fix is an ASYNC job): the per-VM mutex protects against concurrent API
 * CALLS, but if the Azure RunCommand times out locally (120s) the `finally` RELEASES the lock even though the guest
 * script MAY STILL BE RUNNING on the box — so a second command could then start against a still-executing guest.
 * Fully closing that needs run-command to become an async job / LRO tracker that holds VM exclusivity until the
 * operation reaches a terminal state; until then the throttle bounds the abuse surface (per-user rate + per-VM
 * serialization for the common, non-timed-out case).
 */
@Injectable()
export class RunCommandThrottle {
  private readonly rate = new Map<string, RateEntry>();
  private readonly inFlight = new Set<string>();
  private readonly maxPerWindow = posInt(process.env.RUN_CMD_MAX_PER_WINDOW, 10);
  private readonly windowMs = posInt(process.env.RUN_CMD_WINDOW_MS, 5 * 60_000);
  private readonly maxEntries = 10_000;

  /** Per-(org,user) rate check (fixed window). Pure read — does NOT mutate; call recordRate() once the attempt is accepted. */
  checkRate(key: string): { allowed: boolean; retryAfterSec?: number } {
    const now = Date.now();
    this.evictExpired(now);
    const e = this.rate.get(key);
    if (!e || now - e.windowStart > this.windowMs) return { allowed: true };
    if (e.count < this.maxPerWindow) return { allowed: true };
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((e.windowStart + this.windowMs - now) / 1000)) };
  }

  /** Count one accepted attempt (a failed resolve still counts — it prevents a 404/403-retry loop from dodging the cap). */
  recordRate(key: string): void {
    const now = Date.now();
    const e = this.rate.get(key);
    if (!e || now - e.windowStart > this.windowMs) {
      this.enforceCap();
      this.rate.set(key, { count: 1, windowStart: now });
      return;
    }
    e.count += 1;
  }

  /** Acquire the per-VM in-flight lock. Returns false if a command is ALREADY running on this VM (reject the second). */
  acquire(vmKey: string): boolean {
    if (this.inFlight.has(vmKey)) return false;
    this.inFlight.add(vmKey);
    return true;
  }

  release(vmKey: string): void {
    this.inFlight.delete(vmKey);
  }

  /** Drop rate windows that have fully elapsed (keeps the map from growing with one-off callers). */
  private evictExpired(now: number): void {
    for (const [key, e] of this.rate) if (now - e.windowStart > this.windowMs) this.rate.delete(key);
  }

  /** Hard upper bound: if full, drop the oldest-started window (identity-rotation DoS guard, like LoginRateLimiter). */
  private enforceCap(): void {
    if (this.rate.size < this.maxEntries) return;
    let oldestKey: string | undefined;
    let oldestStart = Infinity;
    for (const [key, e] of this.rate) {
      if (e.windowStart < oldestStart) {
        oldestStart = e.windowStart;
        oldestKey = key;
      }
    }
    if (oldestKey) this.rate.delete(oldestKey);
  }
}
