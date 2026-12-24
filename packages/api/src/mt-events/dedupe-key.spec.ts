import { dedupeKeyOf, recordIdOf, isReplayStale } from './dedupe-key';

describe('dedupeKeyOf / recordIdOf — the idempotency key (design §6.1, namespaced by endpointId)', () => {
  it('recordId is the plaintext endpointId:providerEventId (the per-org record _id)', () => {
    expect(recordIdOf('es_abc', 'evt-1')).toBe('es_abc:evt-1');
  });

  it('dedupeKey is a sha256 hex of the recordId (HASH-ONLY global barrier — no plaintext id, codex M8)', () => {
    const k = dedupeKeyOf('es_abc', 'evt-1');
    expect(k).toMatch(/^[0-9a-f]{64}$/); // sha256 hex
    expect(k).not.toContain('es_abc'); // the global key leaks neither the endpoint nor the provider id
    expect(k).not.toContain('evt-1');
  });

  it('is deterministic — the same (endpointId, providerEventId) always yields the same key', () => {
    expect(dedupeKeyOf('es_abc', 'evt-1')).toBe(dedupeKeyOf('es_abc', 'evt-1'));
  });

  it('namespaces by endpointId — the SAME providerEventId under TWO endpoints is TWO distinct keys', () => {
    expect(dedupeKeyOf('es_a', 'evt-1')).not.toBe(dedupeKeyOf('es_b', 'evt-1'));
  });

  it('distinguishes different provider event ids under the same endpoint', () => {
    expect(dedupeKeyOf('es_a', 'evt-1')).not.toBe(dedupeKeyOf('es_a', 'evt-2'));
  });

  it('does not let a colon in one field collide with the boundary of the next (no ambiguity)', () => {
    // "a:b" + "c"  must NOT equal "a" + "b:c"
    expect(dedupeKeyOf('a:b', 'c')).not.toBe(dedupeKeyOf('a', 'b:c'));
  });
});

describe('isReplayStale — the hmac-relay ONLY ±skew window (codex M11 — NOT for direct Event Grid)', () => {
  const NOW = Date.parse('2026-06-29T12:00:00Z');
  const SKEW = 300; // 5 minutes, in seconds

  it('accepts a timestamp within the skew window (not stale)', () => {
    expect(isReplayStale(NOW / 1000 - 60, NOW, SKEW)).toBe(false);
  });

  it('rejects a timestamp older than the skew window (stale replay)', () => {
    expect(isReplayStale(NOW / 1000 - 600, NOW, SKEW)).toBe(true);
  });

  it('rejects a timestamp too far in the FUTURE (clock-forward / forged)', () => {
    expect(isReplayStale(NOW / 1000 + 600, NOW, SKEW)).toBe(true);
  });

  it('is inclusive at the exact boundary (±skew exactly = accepted)', () => {
    expect(isReplayStale(NOW / 1000 - SKEW, NOW, SKEW)).toBe(false);
    expect(isReplayStale(NOW / 1000 + SKEW, NOW, SKEW)).toBe(false);
  });

  it('treats a NaN / non-finite timestamp as stale (fail closed)', () => {
    expect(isReplayStale(Number.NaN, NOW, SKEW)).toBe(true);
    expect(isReplayStale(Infinity, NOW, SKEW)).toBe(true);
  });
});
