import { markInboundRequest, snapshotInboundMarks } from './inbound-rejection.port';

describe('a rejection carries a SNAPSHOT of marks, never a path back to the request', () => {
  /**
   * The version this replaced published the live request object as an opaque record. That hands a subscriber the
   * cookies, the session, the body and every mutable method on it — and it is not even a snapshot, because the
   * values could change before the observer reads them. It replaced a narrow coupling with a broad capability
   * leak, which is worse than the thing it fixed (review, 2026-08-31).
   */
  const A = Symbol('a');
  const B = Symbol('b');

  it('is a COPY — a later mark does not appear in an earlier snapshot', () => {
    const req = {};
    markInboundRequest(req, A);
    const snap = snapshotInboundMarks(req);
    markInboundRequest(req, B);
    expect(snap).toContain(A);
    expect(snap).not.toContain(B); // the snapshot is of that moment, not a live view
    expect(snapshotInboundMarks(req)).toContain(B);
  });

  it('…and is immutable at RUNTIME, not merely in the type', () => {
    /**
     * The first version returned a `ReadonlySet`, which is a compile-time promise only: an observer could cast
     * it and call `delete`, changing what the NEXT observer sees, and `Object.freeze` does not disable
     * `Set.prototype.add`. A frozen ARRAY actually refuses (review, 2026-08-31).
     */
    const req = {};
    markInboundRequest(req, A);
    const snap = snapshotInboundMarks(req);
    expect(() => (snap as symbol[]).push(B)).toThrow();  // a misbehaving subscriber is refused, not tolerated
    expect(snapshotInboundMarks(req)).not.toContain(B);  // …and the registry is untouched either way
  });

  it('marks are per-request and an unmarked request yields an empty set', () => {
    const one = {}; const other = {};
    markInboundRequest(one, A);
    expect(snapshotInboundMarks(one)).toContain(A);
    expect(snapshotInboundMarks(other)).toHaveLength(0); // no cross-talk between requests
    expect(snapshotInboundMarks({})).toHaveLength(0);
  });

  it('marking twice is idempotent — a handler may be defensive without consequence', () => {
    const req = {};
    markInboundRequest(req, A);
    markInboundRequest(req, A);
    expect(snapshotInboundMarks(req)).toHaveLength(1);
  });

  /**
   * NOT TESTED, and saying so rather than pretending: that the registry holds requests WEAKLY.
   *
   * My first attempt asserted that the module exports no `Map`. That cannot fail for the reason it claimed — the
   * registry is module-private either way, so swapping `WeakMap` for `Map` would have left it green. A test that
   * cannot fail for its stated reason is worse than none: it reports a property nobody checked. The real property
   * needs `gc()`, which this runner does not expose, so it lives in the type at the declaration instead.
   */
});
