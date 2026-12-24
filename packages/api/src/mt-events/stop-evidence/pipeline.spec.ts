/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 * The input pipeline (design §3.3) — every error code, its precedence, and the per-item rules (§9 "Contract").
 */
import { SPOT_PREEMPTION_REASONS } from '../event-classify';
import { THIRTY_DAYS_MS } from './canonical';
import { at, group, health, op, stop, testPolicy } from './fixtures';
import { deriveStops, isDeriveError, serializeProjection } from './index';
import { fixedReasonClass } from './pipeline';
import type { GroupProjection } from './types';

const ok = (input: unknown, policy: unknown = testPolicy(), asOf: unknown = at(500)): GroupProjection => {
  const r = deriveStops(input, policy, asOf);
  if (isDeriveError(r)) throw new Error(`unexpected error ${r.error}: ${r.detail}`);
  return r;
};
const err = (input: unknown, policy: unknown = testPolicy(), asOf: unknown = at(500)) => {
  const r = deriveStops(input, policy, asOf);
  return isDeriveError(r) ? r.error : 'no-error';
};

describe('stop evidence — step 1: only JSON values are accepted', () => {
  it('undefined inside an item, a BigInt, a function, NaN, a cycle and a sparse array are all non-json-input', () => {
    expect(err(group([{ ...stop('s', 1, 0, 0), extra: undefined }]))).toBe('non-json-input');
    expect(err(group([{ ...stop('s', 1, 0, 0), ingestSeq: BigInt(1) }]))).toBe('non-json-input');
    expect(err(group([() => 1]))).toBe('non-json-input');
    expect(err(group([{ ...stop('s', 1, 0, 0), ingestSeq: Number.NaN }]))).toBe('non-json-input');
    const cyclic: Record<string, unknown> = { ...stop('s', 1, 0, 0) };
    cyclic.self = cyclic;
    expect(err(group([cyclic]))).toBe('non-json-input');
    // eslint-disable-next-line no-sparse-arrays
    expect(err(group([stop('s', 1, 0, 0), , stop('t', 2, 1, 1)]))).toBe('non-json-input');
    // called directly: a helper's default parameter would replace an explicit `undefined`
    expect(deriveStops(group([]), testPolicy(), undefined)).toEqual(expect.objectContaining({ error: 'non-json-input' }));
  });

  it('canonical JSON sorts keys, drops undefined properties and matches JSON for plain values', () => {
    const { canonicalJson } = jest.requireActual<typeof import('./canonical')>('./canonical');
    expect(canonicalJson({ b: 1, a: [true, null, 'x', { d: undefined, c: 2 }] })).toBe('{"a":[true,null,"x",{"c":2}],"b":1}');
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
    expect(canonicalJson({})).toBe('{}');
    expect(canonicalJson([])).toBe('[]');
  });

  it('a value shared twice without a cycle is fine — JSON would simply repeat it', () => {
    const shared = { verb: 'deallocate', status: 'Succeeded', caller: 'absent' };
    const a = { ...stop('a', 1, 0, 0), operation: shared };
    const b = { ...stop('b', 2, 1, 1), operation: shared };
    expect(ok(group([a, b])).stops).toHaveLength(1);
  });

  it('a deeply nested input does not overflow the stack (the walk is iterative)', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(err(group([deep]))).toBe('no-error'); // valid JSON; the item itself is rejected later
    expect(ok(group([deep])).rejected).toEqual([expect.objectContaining({ reason: 'not-an-object' })]);
  });
});

describe('stop evidence — step 1 for any JavaScript value: getters and proxies (code review C1-5)', () => {
  it('an accessor property is non-json-input and its getter is never invoked', () => {
    let calls = 0;
    const input = { groupKey: 'g', identity: { status: 'bound', vmId: 'v' }, get items() { calls++; throw new Error('getter'); } };
    expect(deriveStops(input, testPolicy(), at(500))).toEqual(expect.objectContaining({ error: 'non-json-input' }));
    const item = { ...stop('s', 1, 0, 0) } as Record<string, unknown>;
    Object.defineProperty(item, 'ingestSeq', { get: () => { calls++; return 1; }, enumerable: true });
    expect(err(group([item]))).toBe('non-json-input');
    expect(calls).toBe(0);
  });

  it('a proxy whose reflective trap throws is non-json-input, not an exception', () => {
    const hostile = new Proxy({}, { ownKeys: () => { throw new Error('trap'); }, getPrototypeOf: () => Object.prototype });
    expect(() => deriveStops(group([hostile]), testPolicy(), at(500))).not.toThrow();
    expect(err(group([hostile]))).toBe('non-json-input');
    const throwsOnProto = new Proxy({}, { getPrototypeOf: () => { throw new Error('trap'); } });
    expect(err(throwsOnProto)).toBe('non-json-input');
  });

  it('a JSON key "__proto__" is kept as an ordinary field, so the item is rejected as unknown-field (code review C2-1)', () => {
    for (const value of ['0', 'null', '{"x":1}', '"s"']) {
      const parsed = JSON.parse(`{"evidenceKey":"pk","ingestSeq":1,"ingestedAt":"${at(0)}","occurredAt":"${at(0)}","kind":"operation","ownership":"owned","priority":"spot","operation":{"verb":"deallocate","status":"Succeeded","caller":"absent"},"__proto__":${value}}`) as unknown;
      const p = ok(group([parsed]));
      expect(p.rejected).toEqual([{ id: 'pk', reason: 'unknown-field' }]);
      expect(p.stops).toEqual([]);
    }
    // and its content still reaches the hash of a rejected non-object: two arrays differing only there hash differently
    const a = ok(group([JSON.parse('[{"__proto__":1}]') as unknown])).rejected[0].id;
    const b = ok(group([JSON.parse('[{"__proto__":2}]') as unknown])).rejected[0].id;
    expect(a).not.toBe(b);
  });

  it('an array with a non-index key — even "00" — is not JSON (code review C1-5)', () => {
    const arr: unknown[] = [0];
    Object.defineProperty(arr, '00', { get: () => 1, enumerable: true });
    expect(err(group([arr]))).toBe('non-json-input');
    const arr2: unknown[] = [0];
    (arr2 as unknown as Record<string, unknown>)['1.0'] = 1;
    expect(err(group([arr2]))).toBe('non-json-input');
  });

  it('later steps read only the copy: a proxy cannot answer differently on a second read', () => {
    let reads = 0;
    const flipping = new Proxy({ ...stop('s', 1, 0, 0) }, {
      getOwnPropertyDescriptor(target, key) {
        const d = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === 'kind' && d) { reads++; return { ...d, value: reads === 1 ? 'operation' : 'bogus' }; }
        return d;
      },
    });
    const p = ok(group([flipping]));
    expect(p.rejected).toEqual([]);
    expect(p.stops.map((x) => x.members.anchors)).toEqual([['s']]);
    expect(reads).toBe(1);
  });
});

describe('stop evidence — step 2: the envelope, in its documented order', () => {
  it('bad-shape: input or policy not an object, items not an array', () => {
    expect(err([])).toBe('bad-shape');
    expect(err(group([]), [])).toBe('bad-shape');
    expect(err({ ...group([]), items: {} })).toBe('bad-shape');
  });

  it('bad-asof and instant-out-of-range for asOf (years 1970–9999; a 5-digit year is not an instant at all)', () => {
    expect(err(group([]), testPolicy(), '2026-10-21T00:00:00')).toBe('bad-asof'); // no zone
    expect(err(group([]), testPolicy(), '2026-02-30T00:00:00Z')).toBe('bad-asof'); // no 30 February
    expect(err(group([]), testPolicy(), '10000-01-01T00:00:00Z')).toBe('bad-asof');
    expect(err(group([]), testPolicy(), '1969-12-31T23:59:59.999Z')).toBe('instant-out-of-range');
    expect(err(group([]), testPolicy(), '9999-12-31T23:59:59.999-01:00')).toBe('instant-out-of-range');
    expect(err(group([]), testPolicy(), '1970-01-01T00:00:00Z')).toBe('no-error');
    expect(err(group([]), testPolicy(), '9999-12-31T23:59:59.999Z')).toBe('no-error');
  });

  it('duration-out-of-range: negative, fractional, or more than 30 days', () => {
    expect(err(group([]), testPolicy({ mergeGapMs: -1 }))).toBe('duration-out-of-range');
    expect(err(group([]), testPolicy({ latenessMs: 1.5 }))).toBe('duration-out-of-range');
    expect(err(group([]), testPolicy({ healthAfterMs: THIRTY_DAYS_MS + 1 }))).toBe('duration-out-of-range');
    expect(err(group([]), testPolicy({ healthAfterMs: THIRTY_DAYS_MS }))).toBe('no-error');
  });

  it('bad-policy-version, bad-group-key, bad-identity', () => {
    expect(err(group([]), testPolicy({ policyVersion: '  ' }))).toBe('bad-policy-version');
    expect(err({ ...group([]), groupKey: '' })).toBe('bad-group-key');
    expect(err({ ...group([]), groupKey: 'x'.repeat(513) })).toBe('bad-group-key');
    expect(err({ ...group([]), identity: { status: 'bound' } })).toBe('bad-identity');
    expect(err({ ...group([]), identity: { status: 'bound', vmId: 'v', extra: 1 } })).toBe('bad-identity');
    expect(err({ ...group([]), identity: { status: 'unresolved', reason: 'no interval' } })).toBe('no-error');
  });

  it('allow-list: malformed, conflicting confirmation, overlap with the fixed sets; same-confirmation duplicates collapse', () => {
    expect(err(group([]), testPolicy({ allowList: [{ reason: '  ', confirmed: true }] }))).toBe('bad-allow-list');
    expect(err(group([]), testPolicy({ allowList: [{ reason: 'Preempted', confirmed: true }, { reason: ' preempted ', confirmed: false }] }))).toBe('allow-list-conflict');
    expect(err(group([]), testPolicy({ allowList: [{ reason: 'Maintenance', confirmed: true }] }))).toBe('allow-list-overlaps-fixed-sets');
    expect(err(group([]), testPolicy({ allowList: [{ reason: 'preempted', confirmed: true }, { reason: 'PREEMPTED', confirmed: true }] }))).toBe('no-error');
  });

  it('the allow-list conflict names the smallest conflicting reason whatever the entry order (code review C2-2)', () => {
    const entries = [{ reason: 'x', confirmed: true }, { reason: 'x', confirmed: false }, { reason: 'y', confirmed: true }, { reason: 'y', confirmed: false }];
    for (const list of [entries, [...entries].reverse(), [entries[2], entries[0], entries[3], entries[1]]]) {
      expect(deriveStops(group([]), testPolicy({ allowList: list }), at(500))).toEqual({ error: 'allow-list-conflict', detail: '"x" is listed as both confirmed and unconfirmed' });
    }
  });

  it('too-many-items counts raw entries before anything is removed', () => {
    const many = Array.from({ length: 2001 }, () => 'junk');
    expect(err(group(many))).toBe('too-many-items');
    expect(err(group(many.slice(1)))).toBe('no-error');
  });

  it('precedence: the first failing step wins, then the first check inside it', () => {
    // non-json beats everything; bad-shape beats bad-asof; bad-asof beats duration; duration beats group key
    expect(err({ ...group([]), groupKey: '', x: undefined }, testPolicy({ mergeGapMs: -1 }), 'nope')).toBe('non-json-input');
    expect(err({ ...group([]), items: 'x' }, testPolicy({ mergeGapMs: -1 }), 'nope')).toBe('bad-shape');
    expect(err({ ...group([]), groupKey: '' }, testPolicy({ mergeGapMs: -1 }), 'nope')).toBe('bad-asof');
    expect(err({ ...group([]), groupKey: '' }, testPolicy({ mergeGapMs: -1 }))).toBe('duration-out-of-range');
    expect(err({ ...group(Array(2001).fill(0)), groupKey: '' })).toBe('bad-group-key');
  });
});

describe('stop evidence — step 4: rejected items, never thrown', () => {
  it('each defect has its own reason and a stable id (the key when usable, else a content hash)', () => {
    const p = ok(group([
      { ...stop('extra', 1, 0, 0), comment: 'x' },
      { ...stop('k-nokey', 2, 0, 0), evidenceKey: '' },
      { ...stop('badseq', 3, 0, 0), ingestSeq: 0 },
      { ...stop('badtime', 4, 0, 0), occurredAt: '2026-10-21T00:00:00' },
      { ...stop('oldtime', 5, 0, 0), occurredAt: '1960-01-01T00:00:00Z' },
      { ...stop('badkind', 6, 0, 0), kind: 'metric' },
      { ...stop('badown', 7, 0, 0), ownership: 'maybe' },
      { ...stop('badprio', 8, 0, 0), priority: 'low' },
      { ...stop('extrasub', 9, 0, 0), worker: { transition: 'running->down' } },
      { ...stop('badop', 10, 0, 0), operation: { verb: 'reboot', status: 'Succeeded', caller: 'absent' } },
      { ...health('badhealth', 11, 0, 0, {}), health: { reason: 1, reasonType: null, summary: null } },
      { evidenceKey: 'badworker', ingestSeq: 12, ingestedAt: at(0), occurredAt: at(0), kind: 'worker', ownership: 'owned', priority: 'spot', worker: { transition: 'sideways' } },
      7,
    ]));
    const byId = Object.fromEntries(p.rejected.map((r) => [r.id, r.reason]));
    expect(byId).toMatchObject({
      extra: 'unknown-field', badseq: 'bad-ingest-seq', badtime: 'bad-instant', oldtime: 'instant-out-of-range',
      badkind: 'bad-kind', badown: 'bad-ownership', badprio: 'bad-priority', extrasub: 'extra-subobject',
      badop: 'bad-operation', badhealth: 'bad-health', badworker: 'bad-worker',
    });
    expect(p.rejected.filter((r) => /^[0-9a-f]{64}$/.test(r.id)).map((r) => r.reason).sort()).toEqual(['bad-evidence-key', 'not-an-object']);
    expect(p.stops).toEqual([]);
  });

  it('a malformed copy never displaces a valid item with the same key', () => {
    const p = ok(group([{ ...stop('k', 1, 0, 0), kind: 'bogus' }, stop('k', 2, 0, 1)]));
    expect(p.rejected).toEqual([{ id: 'k', reason: 'bad-kind' }]);
    expect(p.stops.map((s) => s.members.anchors)).toEqual([['k']]);
  });

  it('an occurrence too close to the end of 9999 is out of range, so no timer leaves the output grammar (code review C1-6)', () => {
    const { MAX_OCCURRED_MS } = jest.requireActual<typeof import('./canonical')>('./canonical');
    const last = new Date(MAX_OCCURRED_MS).toISOString();
    const tooLate = new Date(MAX_OCCURRED_MS + 1).toISOString();
    const asOf = '9999-12-31T23:59:59.999Z';
    expect(ok(group([{ ...stop('late', 1, 0, 0), occurredAt: tooLate, ingestedAt: tooLate }]), testPolicy({ healthAfterMs: THIRTY_DAYS_MS, latenessMs: THIRTY_DAYS_MS }), asOf).rejected)
      .toEqual([{ id: 'late', reason: 'instant-out-of-range' }]);
    const p = ok(group([{ ...stop('edge', 1, 0, 0), occurredAt: last, ingestedAt: last }]), testPolicy({ healthAfterMs: THIRTY_DAYS_MS, latenessMs: THIRTY_DAYS_MS }), asOf);
    const timer = p.stops[0].nextTimerAt ?? p.stops[0].finalizationPoint!;
    expect(timer).toMatch(/^9999-12-31T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('missing priority is rejected (null is allowed and means unknown)', () => {
    const { priority: _p, ...noPriority } = stop('np', 1, 0, 0);
    void _p;
    expect(ok(group([noPriority])).rejected).toEqual([{ id: 'np', reason: 'bad-priority' }]);
    expect(ok(group([stop('nul', 1, 0, 0, { priority: null })])).stops[0].priority).toBeNull();
  });
});

describe('stop evidence — steps 5–7: arrival tokens, not-yet-arrived, deduplication', () => {
  it('two valid copies sharing one ingestSeq are an error, never a silent pick', () => {
    expect(err(group([stop('k', 1, 0, 0), op('k', 1, 0, 0, 'deallocate', 'Succeeded', 'app')]))).toBe('duplicate-ingest-seq');
  });

  it('the duplicate-token error wins in every permutation, even after an earlier time inversion (code review C1-1)', () => {
    const A = { ...stop('A', 1, 0, 0), ingestedAt: at(5) };
    const B = { ...stop('B', 2, 1, 0), ingestedAt: at(1) };
    const C = { ...stop('C', 2, 2, 0), ingestedAt: at(10) };
    for (const items of [[A, B, C], [A, C, B], [B, A, C], [B, C, A], [C, A, B], [C, B, A]]) expect(err(group(items))).toBe('duplicate-ingest-seq');
    const inversionThenDuplicate = [{ ...stop('p', 1, 0, 0), ingestedAt: at(5) }, { ...stop('q', 2, 0, 0), ingestedAt: at(1) }, stop('r', 3, 0, 10), stop('s', 3, 0, 11)];
    expect(err(group(inversionThenDuplicate))).toBe('duplicate-ingest-seq');
  });

  it('a copy claiming an earlier token with a later time is an error', () => {
    expect(err(group([{ ...stop('k', 1, 0, 0), ingestedAt: at(100) }, { ...stop('k', 2, 0, 0), ingestedAt: at(1) }]))).toBe('invalid-arrival-order');
  });

  it('an exact redelivery is just a later copy: the earlier one is used, no conflict', () => {
    const p = ok(group([stop('k', 1, 0, 0), stop('k', 2, 0, 5)]));
    expect(p.conflicts).toEqual([]);
    expect(p.stops[0].revisions).toHaveLength(2); // birth + timer; the redelivery makes no revision
  });

  it('different content under one key: the smallest ingestSeq is used and the rest listed ascending', () => {
    const p = ok(group([op('k', 3, 0, 3, 'deallocate', 'Succeeded', 'app'), stop('k', 1, 0, 1), op('k', 2, 0, 2, 'deallocate', 'Succeeded', 'customer')]));
    expect(p.conflicts).toEqual([{ evidenceKey: 'k', usedSeq: 1, ignoredSeqs: [2, 3] }]);
    expect(p.stops[0].class).toBe('unexplained');
  });

  it('the same instant written with an offset is the same content', () => {
    const a = stop('k', 1, 0, 0);
    const b = { ...stop('k', 2, 0, 1), occurredAt: '2026-10-21T01:00:00+01:00' };
    expect(ok(group([a, b])).conflicts).toEqual([]);
  });

  it('not-yet-arrived items are set aside BEFORE dedupe and sorted lexically, unique', () => {
    const items = [stop('k', 1, 10, 600), stop('j', 2, 20, 601), op('k', 3, 30, 602, 'deallocate', 'Failed', 'app')];
    const base = serializeProjection(ok(group(items)));
    const permutations = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for (const perm of permutations) {
      const p = ok(group(perm.map((i) => items[i])));
      expect(p.notYetArrived).toEqual(['j', 'k']);
      expect(p.conflicts).toEqual([]); // nothing arrived, nothing to dedupe
      expect(serializeProjection(p)).toBe(base);
    }
  });

  it('the 2,000-item bound is inclusive', () => {
    const items = Array.from({ length: 2000 }, (_, i) => stop(`s${i}`, i + 1, i * 20, i * 20));
    expect(ok(group(items), testPolicy(), at(2000 * 20 + 100)).stops).toHaveLength(2000);
  }, 120_000);
});

describe('stop evidence — the fixed reason sets come from today\'s classifier (approval note 3)', () => {
  it('maintenance and host-failure reasons are recognised; preemption reasons and unknown text are not', () => {
    for (const r of ['platformmaintenance', 'maintenance', 'redeploy', 'repair', 'hostreboot']) expect(fixedReasonClass(r)).toBe('maintenance');
    for (const r of ['hostfailure', 'unexpectedhostfailure', 'nodefailure']) expect(fixedReasonClass(r)).toBe('host-failure');
    for (const r of [...SPOT_PREEMPTION_REASONS, 'Unplanned', 'something else']) expect(fixedReasonClass(r)).toBeNull();
  });
});
