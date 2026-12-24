import { decideReverify, REVERIFY_DEFAULTS, type ReverifyCounters } from './reverify';

// Re-verification — the takeover/drift guard (design §4.3). Two-speed schedule driven by PERSISTED counters so the
// 24h cadence and the fast failure window actually compose (codex-6). Hysteresis: a single transient SERVFAIL/timeout
// does NOT un-verify; only N consecutive AUTHORITATIVE misses over the window flip it. Fail-safe = DENY. PURE.

const base: ReverifyCounters = {
  reverifyFailureCount: 0,
  reverifyWindowStartedAtMs: null,
  nextReverifyAtMs: 0,
};

describe('decideReverify — satisfied (the rotated nonce resolves)', () => {
  it('bumps lastVerifiedAt, RESETS counters, and returns to the 24h healthy cadence', () => {
    const r = decideReverify({
      counters: { reverifyFailureCount: 2, reverifyWindowStartedAtMs: 500, nextReverifyAtMs: 600 },
      probe: 'satisfied',
      nowMs: 1000,
    });
    expect(r.ownership).toBe('verified');
    expect(r.counters.reverifyFailureCount).toBe(0);
    expect(r.counters.reverifyWindowStartedAtMs).toBeNull();
    expect(r.nextReverifyAtMs).toBe(1000 + REVERIFY_DEFAULTS.healthyCadenceMs);
    expect(r.lastVerifiedAtMs).toBe(1000);
  });
});

describe('decideReverify — the FIRST authoritative miss switches to the FAST schedule (design §4.3)', () => {
  it('increments the failure count, opens the window, and pulls nextReverifyAt to the 30min fast interval (NOT 24h)', () => {
    const r = decideReverify({ counters: base, probe: 'authoritative-miss', nowMs: 1000 });
    expect(r.ownership).toBe('verified'); // not yet un-verified — hysteresis
    expect(r.counters.reverifyFailureCount).toBe(1);
    expect(r.counters.reverifyWindowStartedAtMs).toBe(1000);
    expect(r.nextReverifyAtMs).toBe(1000 + REVERIFY_DEFAULTS.fastIntervalMs);
    expect(r.nextReverifyAtMs).not.toBe(1000 + REVERIFY_DEFAULTS.healthyCadenceMs);
  });
});

describe('decideReverify — N consecutive authoritative misses within the window → UNVERIFIED (takeover)', () => {
  it('un-verifies (routing disabled, reason reverify-failed) after the 3rd authoritative miss in the 6h window', () => {
    let counters = base;
    let r = decideReverify({ counters, probe: 'authoritative-miss', nowMs: 0 });
    counters = r.counters;
    r = decideReverify({ counters, probe: 'authoritative-miss', nowMs: 30 * 60_000 });
    counters = r.counters;
    expect(r.ownership).toBe('verified'); // still verified after 2
    r = decideReverify({ counters, probe: 'authoritative-miss', nowMs: 60 * 60_000 }); // 3rd, within 6h
    expect(r.ownership).toBe('unverified');
    expect(r.reason).toBe('reverify-failed');
  });

  it('the un-verify reaches the decision in ~1–1.5h (3 misses on the 30min fast schedule), NOT ~72h', () => {
    const counters = base;
    const first = decideReverify({ counters, probe: 'authoritative-miss', nowMs: 0 });
    expect(first.nextReverifyAtMs).toBe(REVERIFY_DEFAULTS.fastIntervalMs); // next check in 30min, not 24h
  });
});

describe('decideReverify — hysteresis: a transient resolver outage does NOT un-verify (fail-open on partition)', () => {
  it('a SERVFAIL/timeout PAUSES the window clock — it does not count as an authoritative miss', () => {
    const counters: ReverifyCounters = { reverifyFailureCount: 2, reverifyWindowStartedAtMs: 0, nextReverifyAtMs: 0 };
    const r = decideReverify({ counters, probe: 'transient', nowMs: 60 * 60_000 });
    expect(r.ownership).toBe('verified'); // a blip never un-verifies, even at failureCount 2
    expect(r.counters.reverifyFailureCount).toBe(2); // unchanged — the transient did not count
  });

  it('a SINGLE authoritative miss alone (count 1) never un-verifies', () => {
    const r = decideReverify({ counters: base, probe: 'authoritative-miss', nowMs: 0 });
    expect(r.ownership).toBe('verified');
  });
});

describe('decideReverify — the window RESETS when authoritative misses lapse outside the 6h window', () => {
  it('a miss long after the window opened starts a FRESH window at count 1 (no slow accumulation across days)', () => {
    const counters: ReverifyCounters = { reverifyFailureCount: 2, reverifyWindowStartedAtMs: 0, nextReverifyAtMs: 0 };
    const r = decideReverify({ counters, probe: 'authoritative-miss', nowMs: REVERIFY_DEFAULTS.windowMs + 1 });
    expect(r.counters.reverifyFailureCount).toBe(1); // window expired → restart, not the 3rd strike
    expect(r.ownership).toBe('verified');
    expect(r.counters.reverifyWindowStartedAtMs).toBe(REVERIFY_DEFAULTS.windowMs + 1);
  });
});

describe('decideReverify — an NS-set change pulls to the fast schedule + flags takeover-suspected (design §4.3/§6)', () => {
  it('nsChanged forces takeover-suspected handling on the fast schedule even on a single signal', () => {
    const r = decideReverify({ counters: base, probe: 'authoritative-miss', nowMs: 0, nsChanged: true });
    expect(r.nsDriftFlagged).toBe(true);
    expect(r.nextReverifyAtMs).toBe(REVERIFY_DEFAULTS.fastIntervalMs);
  });
});
