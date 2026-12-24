/**
 * TEST SUPPORT, not runtime contract — which is why it lives under `testing/` and is NOT re-exported from the
 * package index.
 *
 * Invalid examples and the prose explaining them are fixtures. Shipping them through the public contract surface
 * would make a test artifact part of what consumers see (review, 2026-08-31); both specs import this path
 * directly instead.
 *
 * WHY IT IS SHARED AT ALL: the real route and the dev mock encode the same refusals independently, which is two
 * authorities and a drift risk. A mock that accepts what the route rejects teaches a design that breaks when the
 * mock comes off; one that rejects what the route accepts hides a working feature. Neither implementation is
 * automatically right — this table is, and each side has a test that sends it. It found a real divergence within
 * minutes of existing (the route refused a zero page size only by delegating to the repository).
 *
 * `why` is on every row because a refusal nobody can explain gets "fixed" by deleting it.
 *
 * HONEST LIMIT: hand-picked examples prove agreement over those examples. They cannot prove the two
 * implementations agree everywhere, and both could drift identically. The stronger arrangement — one runtime
 * schema in the contract that both surfaces execute — is recorded as debt, not done.
 */
export const DELIVERY_QUERY_REFUSALS: ReadonlyArray<{
  readonly name: string;
  readonly query: Readonly<Record<string, string>>;
  readonly why: string;
}> = [
  { name: 'an operator object as a source id', query: { endpointId: '{"$ne":null}' },
    why: 'shape-checked at the boundary rather than trusted by provenance; dropping the filter would answer "narrow this" by widening it' },
  { name: 'an empty source id', query: { endpointId: '' },
    why: 'presence, not truthiness — an empty value is a malformed one, not an absent one' },
  { name: 'a whitespace-only source id', query: { endpointId: '   ' },
    why: 'present but meaning nothing: malformed, not absent' },
  { name: 'half a cursor: time without id', query: { before: '2026-08-31T09:00:00.000Z' },
    why: 'a bare timestamp steps over every row sharing that millisecond, which is the loss the tie-break exists to prevent' },
  { name: 'half a cursor: id without time', query: { beforeId: 'evt-0123456789abcdef01234567' },
    why: 'the same rule from the other side: an incomplete pair is a caller error, not a degraded mode' },
  { name: 'an unparseable date', query: { before: 'not-a-date', beforeId: 'evt-0123456789abcdef01234567' },
    why: 'an Invalid Date the query would silently ignore is a page the caller cannot explain' },
  { name: 'a cursor id of a shape `_id` cannot hold', query: { before: '2026-08-31T09:00:00.000Z', beforeId: 'd1' },
    why: 'the store brackets comparisons by type, so a foreign-shaped cursor half matches nothing rather than erroring — a silently short page. NOTE: this leaks the persistence id shape into the query contract; reproduced faithfully, NOT blessed — an opaque cursor is the recorded fix' },
  { name: 'a zero page size', query: { limit: '0' },
    why: 'a bad limit is refused, not read back as the default — a caller error returned as a different page size is a paging bug that hides' },
  { name: 'a fractional page size', query: { limit: '1.5' },
    why: 'silently flooring it makes the served size disagree with the requested one' },
];

/**
 * REPEATED parameters, which the two surfaces parse differently BY DEFAULT and so must refuse explicitly.
 *
 * The strongest divergence candidate, and it was named before either side had a test: a Nest route hands a
 * repeated key over as an ARRAY, while a mock reading `URLSearchParams.get()` silently takes the FIRST. So
 * `?endpointId=a&endpointId=b` could be refused on one surface and quietly narrowed to `a` on the other — a
 * screen built against the mock would then behave differently against the real API for a request that looks
 * harmless. Refusing is the only answer both can agree on: there is no correct way to guess which of two
 * conflicting values the caller meant.
 *
 * Separate from the table above because these are repeated keys, which a flat record cannot express.
 */
export const DELIVERY_QUERY_REPEATED_KEYS: ReadonlyArray<{
  readonly name: string;
  readonly pairs: ReadonlyArray<readonly [string, string]>;
}> = [
  { name: 'a repeated source id', pairs: [['endpointId', 'es_a'], ['endpointId', 'es_b']] },
  { name: 'a repeated page size', pairs: [['limit', '10'], ['limit', '20']] },
  { name: 'a repeated cursor id', pairs: [['before', '2026-08-31T09:00:00.000Z'], ['beforeId', 'evt-0123456789abcdef01234567'], ['beforeId', 'evt-89abcdef0123456789abcdef']] },
];
