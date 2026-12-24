import { CORRELATION_ID_RE, coerceCorrelationId, describeMalformedId, isCorrelationId, newCorrelationId } from './ingest-delivery-log';

describe('the correlation id is a CURSOR half, so its derivation must be total and non-aliasing (round 4)', () => {
  it('the generator and the predicate are the same rule', () => {
    for (let i = 0; i < 50; i++) {
      const id = newCorrelationId();
      expect(isCorrelationId(id)).toBe(true);
      expect(CORRELATION_ID_RE.test(id)).toBe(true);
    }
  });

  it('a conforming id passes through untouched', () => {
    const id = newCorrelationId();
    expect(coerceCorrelationId(id)).toBe(id);
  });

  it('a malformed STRING derives a stable id — so a retry still lands on the same row', () => {
    expect(coerceCorrelationId('not-an-id')).toBe(coerceCorrelationId('not-an-id'));
    expect(isCorrelationId(coerceCorrelationId('not-an-id'))).toBe(true);
  });

  it('and DISTINCT values never collapse into one — the alias pairs that broke the first version', () => {
    /**
     * The first version hashed `delivery-id:${JSON.stringify(v)}`, so `'1'` and `1` produced the SAME id and two
     * different deliveries merged into one row. A merge is silent undercounting; it is worse than the paging
     * fault it was introduced to fix. Only strings are hashed now, under a `str:` tag.
     */
    const pairs: Array<[unknown, unknown]> = [
      ['1', 1], ['null', null], ['undefined', undefined], ['true', true], ['{}', {}], ['NaN', NaN],
    ];
    for (const [a, b] of pairs) expect(coerceCorrelationId(a)).not.toBe(coerceCorrelationId(b));
    expect(coerceCorrelationId('a')).not.toBe(coerceCorrelationId('b'));
  });

  it('the EMPTY string derives an identity like any other string', () => {
    /**
     * Excluding it broke the very symmetry the normalisation exists for: `record('')` minted one id and
     * `getForOrg('')` minted a different one, so the row was unreachable. An empty string has an unambiguous
     * byte representation; there is no reason it should be treated as an unidentifiable value (review, round 5).
     */
    expect(coerceCorrelationId('')).toBe(coerceCorrelationId(''));
    expect(isCorrelationId(coerceCorrelationId(''))).toBe(true);
    expect(coerceCorrelationId('')).not.toBe(coerceCorrelationId('0'));
  });

  it('the diagnostic never runs the value\'s own code — including its PROTOTYPE traps', () => {
    /**
     * Bounding the RESULT is not bounding the WORK: `String(v)` runs a hostile or looping `toString` and can
     * allocate an enormous intermediate before any slice. A try/catch proves it does not throw and proves
     * nothing about what it did first.
     *
     * The second version was still wrong, and a hostile-`toString` test could not see it: reading a prototype's
     * constructor name runs a Proxy's `getPrototypeOf` trap, or a getter on `constructor` (review, round 6).
     * There is no way to inspect a hostile object safely, so an object is described by a CONSTANT.
     */
    const ran: string[] = [];
    const hostileToString = { toString() { ran.push('toString'); return 'x'.repeat(10_000_000); } };
    const hostileCtor = Object.create({ get constructor() { ran.push('constructor'); return Object; } });
    const hostileProto = new Proxy({}, { getPrototypeOf() { ran.push('getPrototypeOf'); return Object.prototype; } });
    for (const v of [hostileToString, hostileCtor, hostileProto]) expect(describeMalformedId(v)).toBe('object');
    expect(ran).toEqual([]);
  });

  it('is TOTAL — every value the first version threw on now returns an id', () => {
    // `JSON.stringify` threw on a cycle and on a BigInt, inside a path documented never to throw.
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    const hostile: unknown[] = [cyclic, 10n, Symbol('s'), () => 0, undefined, null, NaN, Infinity, '', 0, false];
    for (const v of hostile) expect(isCorrelationId(coerceCorrelationId(v))).toBe(true);
  });

  it('the diagnostic rendering is bounded and never throws', () => {
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    expect(describeMalformedId('x'.repeat(5_000))).toHaveLength(200);
    for (const v of [cyclic, 10n, Symbol('s'), undefined, null, { toString() { throw new Error('no'); } }]) {
      expect(typeof describeMalformedId(v)).toBe('string');
    }
  });
});
