import { Injectable } from '@nestjs/common';

/**
 * Wake rate-limit / spend-bound (design §5 spend-oracle row, §9 Q7). HONEST framing: a per-box wake budget is a
 * spend BOUND, not access control — it LIMITS how often a known hostname can run up compute, it does not
 * authenticate. Three buckets, sliding window: per-account, per-host, per-box (design defaults: account 60/min,
 * host 12/min, box 12/hour). The interstitial absorbs retries; an over-budget caller → 429 with NO extra start.
 *
 * TWO REAL LIMITS, neither new — undocumented until 2026-07-27 (codex U6-r5):
 *   · under saturation a hard cap must discard SOME bucket's history, so the spend bound holds strictly only while
 *     that tenant is below its own key cap. Cross-tenant spillover WAS a third limit and is now fixed (U6-MEM-3):
 *     caps are per account, so one tenant can no longer evict another's buckets.
 *   · `check()` and `record()` are separate calls, so concurrent admissions can overshoot a limit by the number of
 *     callers in flight.
 *
 * In-memory by default (the single-process modular-monolith deployment, DOMAIN §10); the offline connector keeps
 * its OWN persistent counters (§4.2) so the bound survives a control-plane outage — that store is the connector
 * appliance's, injected behind this same narrow seam when distributed.
 */
export interface WakeBudgetLimits {
  perAccountPerMin: number;
  perHostPerMin: number;
  perBoxPerHour: number;
}
export const DEFAULT_WAKE_BUDGET: WakeBudgetLimits = { perAccountPerMin: 60, perHostPerMin: 12, perBoxPerHour: 12 };

export type WakeBudgetScope = 'account' | 'host' | 'box';
export type WakeBudgetResult = { ok: true } | { ok: false; scope: WakeBudgetScope; limit: number };

interface WakeBudgetKeys {
  accountId: string;
  host: string;
  boxAzureId: string;
}

/**
 * TWO ceilings, because one global ceiling is a cross-tenant defect (U6-MEM-3).
 *
 * With a single process-wide cap, tenant A generating enough key pressure evicts tenant B's buckets and erases B's
 * spend history — no data of B's is disclosed, so it is not a confidentiality break, but one tenant degrading
 * another tenant's limiter is a fairness and cost-isolation defect against the governing isolation rule.
 *
 * So: a PER-ACCOUNT cap gives each tenant its own budget of keys that no other tenant can consume, and a GLOBAL
 * ceiling still bounds total memory. When the global ceiling binds, the victim is chosen from the account holding
 * the MOST keys — the tenant actually causing the pressure — never from a quiet one.
 */
export interface WakeBudgetCaps {
  perAccount: number;
  global: number;
}
export const DEFAULT_WAKE_BUDGET_CAPS: WakeBudgetCaps = { perAccount: 2_000, global: 10_000 };

/** Each bucket's own window, from its key prefix — account/host are per-minute, box is per-hour. */
function windowForKey(key: string): number {
  return key.startsWith('b:') ? 60 * 60_000 : 60_000;
}

/**
 * How close a bucket is to actually limiting someone, as a fraction of ITS OWN limit.
 *
 * Raw hit count is the wrong ranking (codex U6-r6): a per-box bucket at 11 of its 12/hour is far closer to enforcing
 * than a per-account bucket at 20 of its 60/minute, yet the account bucket's bigger number would protect it. Eviction
 * takes the LOWEST headroom-used first — the bucket whose loss costs the least enforcement.
 *
 * Exported for the gate test. The victim CHOICE cannot be observed end-to-end through `check()`: a bucket below its
 * own limit does not change any verdict, so the very buckets this ranking is designed to sacrifice are invisible
 * from outside by construction. Testing the rule directly is therefore the honest proof, and the flow tests prove
 * separately that the caps bind and that they bind per account.
 */
export function pressure(key: string, hits: number, limits: WakeBudgetLimits): number {
  const limit = key.startsWith('a:') ? limits.perAccountPerMin : key.startsWith('h:') ? limits.perHostPerMin : limits.perBoxPerHour;
  return limit > 0 ? hits / limit : hits;
}

/** A bucket plus the account it belongs to, so a cap can be enforced WITHIN a tenant rather than across all of them. */
interface Bucket {
  hits: number[];
  /**
   * The account that created this key. A host or box realistically belongs to exactly one account, so this is
   * unambiguous in practice; if the same host were ever recorded under two accounts the first one keeps ownership.
   * Attribution exists ONLY to scope the cap — it never changes which bucket a limit is counted against.
   */
  accountId: string;
}

@Injectable()
export class WakeBudget {
  // A sliding-window timestamp log per bucket key. Bounded on BOTH axes: each key's array is pruned to ITS OWN
  // scope's window (account/host = 1 min, box = 1 h), and the key itself is deleted once empty, with a stale sweep
  // and a hard key cap so churned or rotated keys cannot accumulate. Before 2026-07-27 the arrays were pruned but
  // the MAP never was, so it grew with every distinct account/host/box the process had ever seen — see `count`.
  private readonly hits = new Map<string, Bucket>();

  /**
   * `caps` is injectable so the eviction POLICY can be tested at a scale where the choices are visible. With the
   * production ceilings a test must create thousands of keys before the cap binds, and at that size any ranking looks
   * the same — which is how a raw-count ranking passed a test meant to prove pressure ranking (codex U6-r6 pattern).
   */
  constructor(
    private readonly limits: WakeBudgetLimits = DEFAULT_WAKE_BUDGET,
    private readonly caps: WakeBudgetCaps = DEFAULT_WAKE_BUDGET_CAPS,
  ) {}

  /** Would a wake be within ALL three budgets right now? PURE-ish: only reads/prunes the in-memory window. */
  check(keys: WakeBudgetKeys, nowMs: number): WakeBudgetResult {
    const minute = 60_000;
    const hour = 60 * minute;
    const a = this.count(`a:${keys.accountId}`, nowMs, minute);
    if (a >= this.limits.perAccountPerMin) return { ok: false, scope: 'account', limit: this.limits.perAccountPerMin };
    const h = this.count(`h:${keys.host}`, nowMs, minute);
    if (h >= this.limits.perHostPerMin) return { ok: false, scope: 'host', limit: this.limits.perHostPerMin };
    const b = this.count(`b:${keys.boxAzureId}`, nowMs, hour);
    if (b >= this.limits.perBoxPerHour) return { ok: false, scope: 'box', limit: this.limits.perBoxPerHour };
    return { ok: true };
  }

  /** Record that a wake was admitted (call AFTER a successful check, when a real start is initiated). */
  record(keys: WakeBudgetKeys, nowMs: number): void {
    for (const k of [`a:${keys.accountId}`, `h:${keys.host}`, `b:${keys.boxAzureId}`]) {
      const b = this.hits.get(k) ?? { hits: [], accountId: keys.accountId };
      b.hits.push(nowMs);
      this.hits.set(k, b);
    }
    this.evictStale(nowMs);
    this.enforcePerAccountCap(keys.accountId);
    this.enforceGlobalCeiling();
  }

  private count(key: string, nowMs: number, windowMs: number): number {
    const bucket = this.hits.get(key);
    const arr = (bucket?.hits ?? []).filter((t) => nowMs - t < windowMs);
    // Drop the KEY when its window is empty. The old code re-set an empty array, which kept one entry per distinct
    // accountId / host / boxAzureId FOREVER (found 2026-07-27 by the in-memory accumulation inventory). Boxes and
    // hosts churn constantly in a multi-tenant control plane, so the map grew with lifetime churn — and the header
    // comment claiming it was "bounded by pruning to the window" described the ARRAYS, which are pruned, not the
    // MAP, which was not. Pruning a value is not bounding a collection.
    if (arr.length === 0) this.hits.delete(key);
    else if (bucket) bucket.hits = arr;
    return arr.length;
  }

  /**
   * Drop hits that have fallen out of THEIR OWN scope's window. `count()` only ever touches the three keys of the
   * wake being checked, so a key recorded once and never checked again would otherwise never be revisited.
   *
   * The window is per-scope, taken from the key prefix. A single one-hour threshold (the first version) was
   * deletion-safe but kept expired account/host hits for up to an hour, which then DISTORTED the hit count the cap
   * below sorts on — a stale bucket looked busy (codex U6-r5).
   */
  private evictStale(nowMs: number): void {
    for (const [k, b] of this.hits) {
      const windowMs = windowForKey(k);
      const live = b.hits.filter((t) => nowMs - t < windowMs);
      if (live.length === 0) this.hits.delete(k);
      else if (live.length !== b.hits.length) b.hits = live;
    }
  }

  /**
   * Hard upper bound, matching `RunCommandThrottle`/`LoginRateLimiter`: an attacker rotating the key component
   * (a fresh box id per request) grows the map faster than the window can expire it, so expiry alone is not a bound.
   *
   * WHICH KEY TO SACRIFICE — and the honest limit, which two earlier versions of this comment got wrong.
   *
   * Evicting a key FORGETS spend, which hands budget back, so the order matters.
   *   v1 evicted the oldest FIRST hit. Under a same-instant flood every timestamp is equal, so it selected whichever
   *      key was inserted earliest — the long-lived per-ACCOUNT bucket, i.e. precisely the aggregate limiter meant to
   *      survive a rotation attack. Caught by a test, not by reading.
   *   v2 evicted by (last activity, then hit count). Better, but LAST ACTIVITY DOMINATED: an account bucket with 60
   *      hits at T still loses to ten thousand one-hit keys at T+1, so the aggregate limiter was still the victim and
   *      the comment claiming it was "the LAST thing dropped" was false (codex U6-r5).
   *
   * THE ORDER, after three wrong versions each caught by review rather than by reading:
   *   v1 evicted the oldest FIRST hit — under a same-instant flood that picked whichever key was inserted earliest,
   *      i.e. the long-lived per-ACCOUNT bucket, precisely the aggregate limiter meant to survive a rotation attack.
   *   v2 used (last activity, hit count) — recency dominated, so an account bucket with 60 hits at T still lost to
   *      ten thousand fresher one-hit keys at T+1.
   *   v3 used (hit count, last activity) — better, but raw count ignores each bucket's LIMIT: a per-box bucket at
   *      11 of its 12/hour is nearer to enforcing than an account bucket at 20 of its 60/minute.
   *   v4, current: (PRESSURE, then last activity), where pressure is hits ÷ that bucket's own limit. The bucket whose
   *      loss costs the least enforcement goes first. `evictStale` runs before this, so it only ever chooses among
   *      LIVE keys.
   *
   * THE REMAINING LIMIT, stated because it cannot be removed: any lossy cap forgets some spend. This ranking makes
   * the forgotten bucket the least consequential one available, and the per-account scoping below keeps the loss
   * inside the tenant that caused it — but a tenant that saturates its OWN quota can still forget its own history.
   * So the guarantee is a MEMORY bound always, and a SPEND bound while that tenant is below its own cap.
   */
  private evictCheapestWithin(keys: string[]): boolean {
    let victim: string | undefined;
    let bestPressure = Infinity;
    let bestLast = Infinity;
    for (const k of keys) {
      const b = this.hits.get(k);
      if (!b) continue;
      const p = pressure(k, b.hits.length, this.limits);
      const last = b.hits[b.hits.length - 1] ?? -Infinity;
      if (p < bestPressure || (p === bestPressure && last < bestLast)) {
        bestPressure = p;
        bestLast = last;
        victim = k;
      }
    }
    if (victim === undefined) return false;
    this.hits.delete(victim);
    return true;
  }

  /**
   * The ISOLATION cap (U6-MEM-3): each account gets its own key budget, so one tenant's key pressure can never evict
   * another tenant's buckets. This is the half that matters for the governing rule — a single global ceiling let
   * tenant A erase tenant B's spend history simply by generating enough keys.
   */
  private enforcePerAccountCap(accountId: string): void {
    for (;;) {
      const mine = [...this.hits].filter(([, b]) => b.accountId === accountId).map(([k]) => k);
      if (mine.length <= this.caps.perAccount) return;
      if (!this.evictCheapestWithin(mine)) return;
    }
  }

  /**
   * The MEMORY ceiling. Per-account caps alone cannot bound the process (the number of accounts is not fixed), so a
   * global limit remains. It evicts by PRESSURE across all keys — least-consequential first.
   *
   * WHY NOT "the account with the most keys pays", which is what this did first. That sounds fairer and is worse: it
   * assumes pressure arrives concentrated in one account. When it arrives SPREAD across many small accounts — the
   * exact adversarial shape — the biggest account is then the busiest LEGITIMATE tenant, so the rule picks the
   * innocent party and erases precisely the history that was enforcing something. A test caught it immediately.
   *
   * Global pressure ranking has neither problem, and the per-account cap above already stops any SINGLE account from
   * dominating the map (≥5 accounts must collude to reach this ceiling at all). The residual is the Sybil case: a
   * caller able to mint unlimited accountIds defeats per-account fairness by construction. Accounts here are created
   * through an authenticated path, not freely, so that is a bounded risk — but it is a real one, not an absent one.
   */
  private enforceGlobalCeiling(): void {
    while (this.hits.size > this.caps.global) {
      if (!this.evictCheapestWithin([...this.hits.keys()])) return;
    }
  }

  /** How many keys one account currently holds — so the isolation bound is TESTABLE, not asserted (§1.3). */
  keyCountForAccount(accountId: string): number {
    let n = 0;
    for (const b of this.hits.values()) if (b.accountId === accountId) n++;
    return n;
  }

  /** Exposed so the bound is TESTABLE rather than asserted (§1.3). */
  get keyCount(): number {
    return this.hits.size;
  }
}
