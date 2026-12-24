import { IngestRateLimiter } from './ingest-rate-limiter';

describe('IngestRateLimiter — per-endpoint token bucket (design §5 T4, DoS / amplification)', () => {
  // A controllable clock so refill is deterministic (never mock Date globally — global §4.6).
  function fixedClock(startMs = 1_000_000) {
    let t = startMs;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  }

  it('allows up to the capacity in an instantaneous burst, then 429s (returns false)', () => {
    const clock = fixedClock();
    const rl = new IngestRateLimiter({ capacity: 3, refillPerSecond: 0, now: clock.now });
    expect(rl.check('ep')).toBe(true);
    expect(rl.check('ep')).toBe(true);
    expect(rl.check('ep')).toBe(true);
    // bucket now empty, no refill → rejected
    expect(rl.check('ep')).toBe(false);
    expect(rl.check('ep')).toBe(false);
  });

  it('refills lazily by elapsed time, capped at capacity (sustained rate is bounded, bursts absorbed)', () => {
    const clock = fixedClock();
    const rl = new IngestRateLimiter({ capacity: 2, refillPerSecond: 1, now: clock.now });
    expect(rl.check('ep')).toBe(true); // 2 -> 1
    expect(rl.check('ep')).toBe(true); // 1 -> 0
    expect(rl.check('ep')).toBe(false); // empty
    clock.advance(1000); // +1s → +1 token
    expect(rl.check('ep')).toBe(true); // 1 -> 0
    expect(rl.check('ep')).toBe(false); // empty again
  });

  it('never refills past capacity even after a long idle gap (no burst-bank beyond the cap)', () => {
    const clock = fixedClock();
    const rl = new IngestRateLimiter({ capacity: 2, refillPerSecond: 100, now: clock.now });
    expect(rl.check('ep')).toBe(true); // 2 -> 1
    clock.advance(60_000); // a full minute idle: would over-refill if uncapped
    // only capacity (2) is available, not 1 + 6000
    expect(rl.check('ep')).toBe(true);
    expect(rl.check('ep')).toBe(true);
    expect(rl.check('ep')).toBe(false);
  });

  it('isolates buckets per endpoint — one flooded endpoint never starves another', () => {
    const clock = fixedClock();
    const rl = new IngestRateLimiter({ capacity: 1, refillPerSecond: 0, now: clock.now });
    expect(rl.check('a')).toBe(true);
    expect(rl.check('a')).toBe(false); // a exhausted
    expect(rl.check('b')).toBe(true); // b unaffected
    expect(rl.check('b')).toBe(false);
  });

  it('bounds memory: at maxKeys it evicts the least-recently-seen bucket (unknown-key flood is bounded)', () => {
    const clock = fixedClock();
    const rl = new IngestRateLimiter({ capacity: 1, refillPerSecond: 0, maxKeys: 2, now: clock.now });
    rl.check('k1'); // seen @ t0
    clock.advance(10);
    rl.check('k2'); // seen @ t0+10 → map full {k1,k2}
    clock.advance(10);
    rl.check('k3'); // inserts → evicts the LRU (k1)
    // map holds k2,k3 (k1 evicted). A fresh k1 gets a fresh full bucket — eviction grants no extra budget.
    expect(rl.check('k1')).toBe(true); // re-created fresh, allowed once
    expect(rl.check('k1')).toBe(false); // and immediately capped (capacity 1)
  });
});
