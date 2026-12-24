/**
 * U6-MEM-1 — the shared cache eviction policy.
 *
 * The defect it replaces: five caches held a TTL and evicted nothing, so each map grew with every distinct key the
 * process had ever been asked about. A TTL decides whether a HIT is fresh; it does not remove the KEY.
 */
import { BoundedKeyedCache } from './bounded-keyed-cache';

const clock = (start = 1_000) => {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};

describe('BoundedKeyedCache', () => {
  it('serves a live value and forgets an expired one', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 10, now: c0.now });
    c.set('k', 'v', c0.now() + 100);
    expect(c.get('k')).toBe('v');
    c0.advance(101);
    expect(c.get('k')).toBeUndefined();
  });

  it('keeps an expired entry readable via peekStale — several callers serve stale on error', () => {
    // Deleting on read would have quietly removed that fallback: the fetch fails, the caller reaches for the last
    // known value, and finds nothing. A cleanup that costs a resilience feature is not a cleanup.
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 10, now: c0.now });
    c.set('k', 'v', c0.now() + 100);
    c0.advance(101);
    expect(c.get('k')).toBeUndefined(); // not fresh…
    expect(c.peekStale('k')).toBe('v'); // …but still available as a fallback
  });

  it('a WRITE is what removes expired entries — so the bound holds without deleting on read', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 10, now: c0.now });
    c.set('k', 'v', c0.now() + 100);
    c0.advance(101);
    expect(c.size).toBe(1);
    c.set('other', 'v', c0.now() + 1_000);
    expect(c.size).toBe(1); // the dead one went with the write
    expect(c.peekStale('k')).toBeUndefined();
  });

  it('sweeps every expired entry on a write, not only the one being read', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 100, now: c0.now });
    for (let i = 0; i < 20; i++) c.set(`k${i}`, 'v', c0.now() + 50);
    c0.advance(51);
    c.set('fresh', 'v', c0.now() + 1_000);
    expect(c.size).toBe(1); // the 20 dead keys went with the write
  });

  it('never exceeds maxKeys however many distinct keys arrive — the leak this exists to stop', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<number>({ maxKeys: 50, now: c0.now });
    for (let i = 0; i < 10_000; i++) c.set(`region|sku-${i}`, i, c0.now() + 1_000_000);
    expect(c.size).toBe(50);
  });

  it('evicts the entry CLOSEST TO EXPIRING — the one whose loss costs least', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 2, now: c0.now });
    c.set('long', 'v', c0.now() + 10_000);
    c.set('short', 'v', c0.now() + 100);
    c.set('mid', 'v', c0.now() + 5_000);
    expect(c.get('short')).toBeUndefined(); // dropped
    expect(c.get('long')).toBe('v');
    expect(c.get('mid')).toBe('v');
  });

  it('a re-set refreshes the expiry rather than duplicating the key', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 10, now: c0.now });
    c.set('k', 'a', c0.now() + 100);
    c.set('k', 'b', c0.now() + 10_000);
    expect(c.size).toBe(1);
    c0.advance(200);
    expect(c.get('k')).toBe('b');
  });

  it('delete and clear do what they say', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 10, now: c0.now });
    c.set('a', '1', c0.now() + 1_000);
    c.set('b', '2', c0.now() + 1_000);
    c.delete('a');
    expect(c.get('a')).toBeUndefined();
    expect(c.size).toBe(1);
    c.clear();
    expect(c.size).toBe(0);
  });

  it('has() reports liveness without extending it', () => {
    const c0 = clock();
    const c = new BoundedKeyedCache<string>({ maxKeys: 10, now: c0.now });
    c.set('k', 'v', c0.now() + 100);
    expect(c.has('k')).toBe(true);
    c0.advance(101);
    expect(c.has('k')).toBe(false);
  });

  it.each([0, -1, 1.5, NaN])('refuses a nonsensical maxKeys (%s) rather than silently picking one', (bad) => {
    expect(() => new BoundedKeyedCache<string>({ maxKeys: bad })).toThrow(/positive integer/);
  });
});

describe('peekStaleWithin — the BOUNDED serve-stale read (LIVE-F10)', () => {
  it('returns a live value, a value up to maxStaleMs past expiry, and nothing older', () => {
    let t = 1_000;
    const c = new BoundedKeyedCache<string>({ maxKeys: 10, now: () => t });
    c.set('k', 'v', 2_000);
    expect(c.peekStaleWithin('k', 500)).toBe('v'); // live
    t = 2_500;
    expect(c.peekStaleWithin('k', 500)).toBe('v'); // exactly 500 past expiry
    t = 2_501;
    expect(c.peekStaleWithin('k', 500)).toBeUndefined(); // older than the bound
    expect(c.peekStale('k')).toBe('v'); // the unbounded read is unchanged
    expect(c.peekStaleWithin('absent', 500)).toBeUndefined();
  });
});
