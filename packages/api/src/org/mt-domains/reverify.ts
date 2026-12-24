/**
 * Re-verification — the takeover / drift guard (design §4.3). A verified domain is PERIODICALLY re-verified against a
 * FRESH ROTATING `_spot-reverify` nonce (the rotation/value logic lives in challenge.ts). This module owns the pure
 * two-speed SCHEDULE + the hysteresis DECISION over PERSISTED counters, so the 24h cadence and the fast failure window
 * compose deterministically (codex-6) and a network blip is never read as a takeover.
 *
 * PURE (§3.6): the resolver verdict (`satisfied` | `authoritative-miss` | `transient`) is INJECTED — there is no DNS
 * here. Fail-safe direction = DENY: a sustained authoritative loss of the rotated nonce → `unverified` (routing
 * disabled); a transient SERVFAIL/timeout pauses the window, never un-verifies.
 */

export const REVERIFY_DEFAULTS = {
  healthyCadenceMs: 24 * 60 * 60_000, // re-verify every 24h while passing
  fastIntervalMs: 30 * 60_000, // on the first authoritative miss, switch to a 30min retry
  windowMs: 6 * 60 * 60_000, // the failure window
  failThreshold: 3, // N consecutive authoritative misses within the window → unverified
} as const;

/** The persisted re-verify counters (mirrors the `o_<orgId>_domains` doc fields — design §2). */
export interface ReverifyCounters {
  reverifyFailureCount: number;
  reverifyWindowStartedAtMs: number | null;
  nextReverifyAtMs: number;
}

/** The resolver's verdict for the rotated `_spot-reverify` TXT (injected — the DNS resolve is the edge). */
export type ReverifyProbe =
  | 'satisfied' // the rotated nonce resolves authoritatively (current control proven)
  | 'authoritative-miss' // an authoritative answer that the nonce is GONE (NXDOMAIN / wrong value)
  | 'transient'; // SERVFAIL / timeout / DNSSEC-bogus — indeterminate, pauses the window (hysteresis)

export interface DecideReverifyInput {
  counters: ReverifyCounters;
  probe: ReverifyProbe;
  nowMs: number;
  /** The domain's authoritative NS set changed since last check — a transfer/hijack precursor (design §6 NS-drift). */
  nsChanged?: boolean;
}

export interface ReverifyDecision {
  ownership: 'verified' | 'unverified';
  reason?: 'reverify-failed' | 'takeover-suspected';
  counters: ReverifyCounters;
  nextReverifyAtMs: number;
  lastVerifiedAtMs?: number;
  nsDriftFlagged: boolean;
}

/**
 * Decide the next re-verify state from the current counters + the probe verdict.
 *  - satisfied            → reset counters, healthy 24h cadence, stays verified, bump lastVerifiedAt.
 *  - transient            → NO counter change (pause the window), stays verified, fast re-check.
 *  - authoritative-miss   → increment the window count; ≥ threshold within the window → UNVERIFIED; else stay verified
 *                           on the fast schedule. A miss outside the window restarts a fresh window at count 1.
 */
export function decideReverify(input: DecideReverifyInput): ReverifyDecision {
  const { counters, probe, nowMs } = input;
  const nsDriftFlagged = input.nsChanged === true;

  if (probe === 'satisfied') {
    return {
      ownership: 'verified',
      counters: { reverifyFailureCount: 0, reverifyWindowStartedAtMs: null, nextReverifyAtMs: nowMs + REVERIFY_DEFAULTS.healthyCadenceMs },
      nextReverifyAtMs: nowMs + REVERIFY_DEFAULTS.healthyCadenceMs,
      lastVerifiedAtMs: nowMs,
      nsDriftFlagged,
    };
  }

  if (probe === 'transient') {
    // hysteresis: a partition must not read as a takeover — pause the window, do not count, re-check fast
    const next = nowMs + REVERIFY_DEFAULTS.fastIntervalMs;
    return {
      ownership: 'verified',
      counters: { ...counters, nextReverifyAtMs: next },
      nextReverifyAtMs: next,
      nsDriftFlagged,
    };
  }

  // authoritative-miss — the nonce is genuinely gone (an authoritative answer)
  const windowOpen =
    counters.reverifyWindowStartedAtMs !== null &&
    nowMs - counters.reverifyWindowStartedAtMs <= REVERIFY_DEFAULTS.windowMs;
  const windowStartedAt = windowOpen ? counters.reverifyWindowStartedAtMs! : nowMs; // a lapsed window restarts fresh
  const failureCount = windowOpen ? counters.reverifyFailureCount + 1 : 1;
  const next = nowMs + REVERIFY_DEFAULTS.fastIntervalMs;

  if (failureCount >= REVERIFY_DEFAULTS.failThreshold) {
    return {
      ownership: 'unverified',
      reason: nsDriftFlagged ? 'takeover-suspected' : 'reverify-failed',
      counters: { reverifyFailureCount: failureCount, reverifyWindowStartedAtMs: windowStartedAt, nextReverifyAtMs: next },
      nextReverifyAtMs: next,
      nsDriftFlagged,
    };
  }

  return {
    ownership: 'verified',
    counters: { reverifyFailureCount: failureCount, reverifyWindowStartedAtMs: windowStartedAt, nextReverifyAtMs: next },
    nextReverifyAtMs: next,
    nsDriftFlagged,
  };
}
