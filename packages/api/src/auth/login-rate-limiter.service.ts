import { Injectable } from '@nestjs/common';

interface Entry {
  count: number;
  windowStart: number;
  lockedUntil?: number;
}

/**
 * In-memory login throttle (single-instance laptop deployment).
 * 5 failures / 15 min per client IP → 15 min lockout. Resets on success.
 *
 * Hardened against memory-exhaustion DoS: expired entries are evicted on every
 * access, and the map is hard-capped (oldest entries dropped) so an attacker
 * rotating source identities cannot grow it without bound.
 */
@Injectable()
export class LoginRateLimiter {
  private readonly attempts = new Map<string, Entry>();
  private readonly maxAttempts = 5;
  private readonly windowMs = 15 * 60 * 1000;
  private readonly lockMs = 15 * 60 * 1000;
  private readonly maxEntries = 10_000;

  check(key: string): { allowed: boolean; retryAfterSec?: number } {
    const now = Date.now();
    this.evictExpired(now);
    const e = this.attempts.get(key);
    if (e?.lockedUntil && e.lockedUntil > now) {
      return { allowed: false, retryAfterSec: Math.ceil((e.lockedUntil - now) / 1000) };
    }
    return { allowed: true };
  }

  fail(key: string): void {
    const now = Date.now();
    this.evictExpired(now);
    const e = this.attempts.get(key);
    if (!e || now - e.windowStart > this.windowMs) {
      this.enforceCap();
      this.attempts.set(key, { count: 1, windowStart: now });
      return;
    }
    e.count += 1;
    if (e.count >= this.maxAttempts) {
      e.lockedUntil = now + this.lockMs;
    }
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  /** Drop entries whose window has elapsed and whose lock (if any) has expired. */
  private evictExpired(now: number): void {
    for (const [key, e] of this.attempts) {
      const windowDone = now - e.windowStart > this.windowMs;
      const lockDone = !e.lockedUntil || e.lockedUntil <= now;
      if (windowDone && lockDone) this.attempts.delete(key);
    }
  }

  /** Hard upper bound: if full, drop the oldest-started entry. */
  private enforceCap(): void {
    if (this.attempts.size < this.maxEntries) return;
    let oldestKey: string | undefined;
    let oldestStart = Infinity;
    for (const [key, e] of this.attempts) {
      if (e.windowStart < oldestStart) {
        oldestStart = e.windowStart;
        oldestKey = key;
      }
    }
    if (oldestKey) this.attempts.delete(oldestKey);
  }
}
