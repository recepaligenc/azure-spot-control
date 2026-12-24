/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * Properties the design states for EVERY input (§3.3, §4.5, §6, §9): permutation invariance, the prefix oracle, the
 * per-revision invariants, the absorber definition — run over the named scenarios and over seeded random groups. Also
 * the two real envelope shapes (§3.4) and the claim that nothing in the product imports this module yet.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { SCENARIOS, at, group, health, itemsFromEnvelope, op, stop, testPolicy, worker, type Scenario } from './fixtures';
import { deriveStops, isDeriveError, serializeProjection } from './index';
import type { EvidenceItem, GroupProjection, StopSnapshot } from './types';

/** mulberry32 — a small seeded PRNG, so every "random" run is reproducible from its seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle<T>(items: T[], rnd: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const run = (s: Scenario, asOf = s.asOf): GroupProjection => {
  const r = deriveStops(s.input, s.policy, asOf);
  if (isDeriveError(r)) throw new Error(`${r.error}: ${r.detail}`);
  return r;
};

/** Seeded random groups: anchors of both kinds, recoveries, health items, attempts, context, monotone arrivals. */
function randomScenario(seed: number): Scenario {
  const rnd = prng(seed);
  const n = 3 + Math.floor(rnd() * 10);
  const items: EvidenceItem[] = [];
  let ingest = 0;
  const reasons = [null, 'preempted', 'spoteviction', 'maintenance', 'hostfailure', 'Unplanned'];
  for (let i = 0; i < n; i++) {
    ingest += Math.floor(rnd() * 25); // equal arrival times happen often
    const occ = Math.floor(rnd() * 80);
    const seq = i + 1;
    const key = `e${seq}`;
    const prio = rnd() < 0.85 ? 'spot' : rnd() < 0.5 ? 'regular' : null;
    const own = rnd() < 0.92 ? 'owned' : 'mismatch';
    const kind = rnd();
    if (kind < 0.35) items.push(op(key, seq, occ, ingest, rnd() < 0.8 ? 'deallocate' : 'powerOff', 'Succeeded', rnd() < 0.8 ? 'absent' : rnd() < 0.5 ? 'app' : 'customer', { priority: prio, ownership: own }));
    else if (kind < 0.5) items.push(worker(key, seq, occ, ingest, 'running->down', { priority: prio, ownership: own }));
    else if (kind < 0.62) items.push(rnd() < 0.5 ? op(key, seq, occ, ingest, 'start') : worker(key, seq, occ, ingest, 'down->running'));
    else if (kind < 0.85) items.push(health(key, seq, occ, ingest, { reason: reasons[Math.floor(rnd() * reasons.length)], reasonType: rnd() < 0.3 ? 'Unplanned' : null }, { priority: prio, ownership: own }));
    else if (kind < 0.95) items.push(op(key, seq, occ, ingest, 'deallocate', 'Failed', 'customer'));
    else items.push(op(key, seq, occ, ingest, 'delete'));
  }
  return { input: group(items), policy: testPolicy(), asOf: at(ingest + 200) };
}

/**
 * A denser family: anchors packed inside a few merge gaps and recoveries that tend to arrive LATE, so merges, retired
 * keys and keys returning through a split actually occur (the general family alone never produced a returned key —
 * measured while writing these tests, so this family exists to make that path a property, not only two fixtures).
 */
function denseScenario(seed: number): Scenario {
  const rnd = prng(seed);
  const n = 5 + Math.floor(rnd() * 9);
  const items: EvidenceItem[] = [];
  let ingest = 0;
  for (let i = 0; i < n; i++) {
    const seq = i + 1;
    const key = `d${seq}`;
    const late = i >= n - 3;
    ingest += late ? 5 + Math.floor(rnd() * 60) : Math.floor(rnd() * 4);
    const occ = Math.floor(rnd() * 45);
    const kind = rnd();
    if (late && kind < 0.55) items.push(rnd() < 0.5 ? op(key, seq, occ, ingest, 'start') : worker(key, seq, occ, ingest, 'down->running'));
    else if (kind < 0.75) items.push(op(key, seq, occ, ingest, 'deallocate'));
    else if (kind < 0.88) items.push(worker(key, seq, occ, ingest));
    else items.push(health(key, seq, occ, ingest, { reason: rnd() < 0.5 ? 'preempted' : 'maintenance' }));
  }
  return { input: group(items), policy: testPolicy(), asOf: at(ingest + 200) };
}

const RANDOM = [
  ...Array.from({ length: 200 }, (_, i) => randomScenario(1000 + i)),
  ...Array.from({ length: 150 }, (_, i) => denseScenario(5000 + i)),
];
const ALL: [string, Scenario][] = [...Object.entries(SCENARIOS), ...RANDOM.map((s, i) => [`random-${i}`, s] as [string, Scenario])];

describe('stop evidence — the random families reach the hard paths', () => {
  it('merges, retired keys, keys returning through a split, corrections and a point moving earlier all occur', () => {
    const seen = { retired: 0, returned: 0, earlierPoint: 0, correction: 0 };
    for (const s of RANDOM) {
      for (const st of run(s).stops) {
        const r = st.revisions;
        if (r.some((v) => v.snapshot.retired)) seen.retired++;
        if (r.some((v, i) => i > 0 && r[i - 1].snapshot.retired && !v.snapshot.retired)) seen.returned++;
        if (r.some((v, i) => i > 0 && r[i - 1].snapshot.finalizationPoint && v.snapshot.finalizationPoint && v.snapshot.finalizationPoint < r[i - 1].snapshot.finalizationPoint!)) seen.earlierPoint++;
        if (r.some((v, i) => i > 0 && r[i - 1].snapshot.state === 'final' && v.cause === 'arrival')) seen.correction++;
      }
    }
    expect(seen.retired).toBeGreaterThanOrEqual(10);
    expect(seen.returned).toBeGreaterThanOrEqual(3);
    expect(seen.earlierPoint).toBeGreaterThanOrEqual(1);
    expect(seen.correction).toBeGreaterThanOrEqual(10);
  });
});

function withoutRevisions(stop: GroupProjection['stops'][number]): StopSnapshot {
  const { revisions: _r, ...rest } = stop;
  void _r;
  return rest;
}

describe('stop evidence — permutation invariance (§3.3, §9 "Order")', () => {
  it.each(Object.keys(SCENARIOS))('%s: 200 seeded permutations of the input array give byte-identical output', (name) => {
    const s = SCENARIOS[name];
    const base = serializeProjection(run(s));
    const rnd = prng(name.length * 7919);
    for (let i = 0; i < 200; i++) {
      const shuffled = { ...s, input: { ...s.input, items: shuffle(s.input.items, rnd) } };
      expect(serializeProjection(run(shuffled))).toBe(base);
    }
  });

  it('350 random groups: 20 permutations each give byte-identical output', () => {
    for (const s of RANDOM) {
      const base = serializeProjection(run(s));
      const rnd = prng(base.length);
      for (let i = 0; i < 20; i++) expect(serializeProjection(run({ ...s, input: { ...s.input, items: shuffle(s.input.items, rnd) } }))).toBe(base);
    }
  }, 120_000);
});

describe('stop evidence — the prefix oracle (§9, round 6 R5-4)', () => {
  it.each(ALL.map(([n]) => n))('%s: at every arrival and timer instant the prefix run equals the full history up to it', (name) => {
    const s = ALL.find(([n]) => n === name)![1];
    const full = run(s);
    const arrivals = (s.input.items as EvidenceItem[]).map((i) => i.ingestedAt).filter((t) => t <= full.asOf);
    const instants = [...new Set([...arrivals, ...full.stops.flatMap((st) => st.revisions.map((r) => r.at))])].sort();
    for (const t of instants) {
      const prefix = run(s, t);
      const expectedKeys = full.stops.filter((st) => st.revisions.some((r) => r.at <= t)).map((st) => st.episodeKey).sort();
      expect(prefix.stops.map((st) => st.episodeKey).sort()).toEqual(expectedKeys);
      for (const st of prefix.stops) {
        const fullStop = full.stops.find((f) => f.episodeKey === st.episodeKey)!;
        const upTo = fullStop.revisions.filter((r) => r.at <= t);
        expect(withoutRevisions(st)).toEqual(upTo[upTo.length - 1].snapshot); // (a) field by field
        expect(st.revisions).toEqual(upTo); // (b) the revision lists agree up to t
      }
    }
  });
});

describe('stop evidence — invariants on every revision of every fixture (§6) and the absorber definition (§4.5)', () => {
  it.each(ALL.map(([n]) => n))('%s', (name) => {
    const s = ALL.find(([n]) => n === name)![1];
    const p = run(s);
    for (const st of p.stops) {
      let wasFinal = false;
      let point: string | undefined;
      let prevMergedFrom: string[] = [];
      st.revisions.forEach((r, i) => {
        const v = r.snapshot;
        expect(r.seq).toBe(i + 1);
        if (i > 0) expect(r.at >= st.revisions[i - 1].at).toBe(true);
        // a final snapshot has exactly one point; a provisional one has none
        expect(v.state === 'final').toBe(v.finalizationPoint !== undefined);
        // never final → provisional
        if (wasFinal) expect(v.state).toBe('final');
        wasFinal = wasFinal || v.state === 'final';
        // a point, once set, moves only by the merge rule, and only earlier
        if (point !== undefined && v.finalizationPoint !== point) {
          expect(v.finalizationPoint! < point).toBe(true);
          expect(v.mergedFrom.some((k) => !prevMergedFrom.includes(k))).toBe(true);
        }
        point = v.finalizationPoint ?? point;
        // retired snapshots: an absorber, nothing absorbed, no timer; live snapshots: no absorber
        if (v.retired) {
          expect(v.mergedInto).toBeDefined();
          expect(v.mergedFrom).toEqual([]);
          expect(v.nextTimerAt).toBeUndefined();
        } else {
          expect(v.mergedInto).toBeUndefined();
        }
        if (v.state === 'final') expect(v.nextTimerAt).toBeUndefined();
        prevMergedFrom = v.mergedFrom;
      });
    }
    // at asOf: every anchor is in exactly one live stop; each retired key's absorber is the live stop holding its anchor
    const live = p.stops.filter((st) => !st.retired);
    const anchors = live.flatMap((st) => st.members.anchors);
    expect(new Set(anchors).size).toBe(anchors.length);
    for (const st of p.stops.filter((x) => x.retired)) {
      const absorber = live.find((l) => l.episodeKey === st.mergedInto)!;
      expect(absorber.members.anchors).toContain(st.episodeKey);
      expect(absorber.mergedFrom).toContain(st.episodeKey);
    }
    for (const l of live) for (const k of l.mergedFrom) expect(p.stops.find((x) => x.episodeKey === k)!.mergedInto).toBe(l.episodeKey);
  });
});

describe('stop evidence — the two envelope shapes the adapter accepts (§3.4)', () => {
  const VM = '/subscriptions/0a0a0a02-1111-4111-8111-0a0a0a0a0a02/resourceGroups/spotctl-test-rg/providers/Microsoft.Compute/virtualMachines/spot-dev-01';

  it('shape 1 (operations) and shape 2 (health) become one stop with its reason', () => {
    const shape1 = { id: 'a1', subject: VM, eventType: 'Microsoft.Resources.ResourceActionSuccess', eventTime: '2026-08-08T17:00:00Z', data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded' } };
    const shape2 = {
      id: 'h1', subject: `${VM}/providers/Microsoft.ResourceHealth/availabilityStatuses/current`, eventTime: '2026-08-08T17:01:00Z',
      data: { resourceInfo: { name: 'current', properties: { targetResourceId: VM, availabilityState: 'Unavailable', reasonType: 'Unplanned', reason: 'Preempted' } } },
    };
    const items = [
      ...itemsFromEnvelope(shape1, { seq: 1, ingestedAt: '2026-08-08T17:00:30Z', toolAppId: 'tool-app' }),
      ...itemsFromEnvelope(shape2, { seq: 2, ingestedAt: '2026-08-08T17:03:00Z', toolAppId: 'tool-app' }),
    ];
    expect(items.map((i) => [i.evidenceKey, i.kind])).toEqual([['a1:op', 'operation'], ['h1:health', 'health']]);
    expect(items[0].operation).toEqual({ verb: 'deallocate', status: 'Succeeded', caller: 'absent' });
    expect(items[1].health).toEqual({ reason: 'Preempted', reasonType: 'Unplanned', summary: null });
    const p = deriveStops(group(items), testPolicy(), '2026-08-08T19:00:00Z');
    if (isDeriveError(p)) throw new Error(p.error);
    expect(p.stops.map((s) => [s.class, s.members.health])).toEqual([['evicted', ['h1:health']]]);
  });

  it('an operations envelope that also carries a health reason expands into two items with consecutive arrival tokens', () => {
    const env = { id: 'b1', subject: VM, eventTime: '2026-08-08T17:00:00Z', data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded', claims: { appid: 'tool-app' }, resourceHealthReason: 'preempted' } };
    const items = itemsFromEnvelope(env, { seq: 7, ingestedAt: '2026-08-08T17:00:05Z', toolAppId: 'tool-app' });
    expect(items.map((i) => [i.evidenceKey, i.ingestSeq, i.occurredAt])).toEqual([['b1:op', 7, '2026-08-08T17:00:00Z'], ['b1:health', 8, '2026-08-08T17:00:00Z']]);
    const p = deriveStops(group(items), testPolicy(), '2026-08-08T19:00:00Z');
    if (isDeriveError(p)) throw new Error(p.error);
    expect(p.stops[0].class).toBe('tool-stopped'); // the app's own stop is never relabelled by a reason
  });
});

describe('stop evidence — only the approved runtime normalization/type seam may reference the pure core', () => {
  it('no other production or test file references the module directly', () => {
    const src = join(__dirname, '..', '..');
    const moduleDir = __dirname;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { if (path !== moduleDir && name !== 'node_modules') walk(path); continue; }
        if (!name.endsWith('.ts')) continue;
        const relativePath = relative(src, path).split(sep).join('/');
        if (/stop-evidence/.test(readFileSync(path, 'utf8')) && !['mt-events/stop-runtime/types.ts', 'mt-events/stop-runtime/normalization.ts'].includes(relativePath)) offenders.push(relativePath);
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});

describe('stop evidence — independent of Object.prototype (code review C3-1; boundary: design approval note 16)', () => {
  // Writable, non-function values only — non-writable or accessor prototype properties change ordinary assignment for
  // objects that inherit them, and excluding them is a scope choice (note 16, code review C6-1). Every field name the module reads from input or from its own records and frames, polluted with a hostile value.
  const POLLUTED: Record<string, unknown> = {
    evidenceKey: 'inherited', ingestSeq: 1, ingestedAt: at(0), occurredAt: at(0), kind: 'exit', ownership: 'owned', priority: 'spot',
    operation: { verb: 'deallocate', status: 'Succeeded', caller: 'app' }, health: { reason: 'preempted', reasonType: null, summary: null },
    worker: { transition: 'running->down' }, verb: 'deallocate', status: 'unresolved', caller: 'app', reason: 'preempted', reasonType: 'maintenance',
    summary: 'x', transition: 'running->down', groupKey: 'g', identity: { status: 'unresolved', reason: 'x' }, vmId: 'v', items: [],
    policyVersion: 'p', allowList: [], confirmed: true, exit: {}, node: {}, text: '!', value: 1, assign: null, error: 'bad-shape',
    note: 'fallback', recovery: { evidenceKey: 'zz' }, splitFrom: 'zz', mergedInto: 'zz', pointMs: 1, timerMs: 1, stop: {}, pred: 'zz',
    preds: ['zz'], cls: 'preemption', ok: true, item: {}, id: 'zz', length: 3, finalizationPoint: at(1), nextTimerAt: at(1),
    recoveredAt: at(1), retired: true, lastSnapshot: {}, lastSnapshotJson: 'x', stopClass: 'evicted',
    get: undefined, set: undefined, toJSON: 1, enumerable: false, writable: false, configurable: false,
    0: 'zero', 1: 'one', 2: 'two', // writable numeric keys are inside note 16's boundary (array writes still work)
    return: 1, throw: 1, done: true, next: 1, // the iterator protocol (code review C3-1, round 6)
  };
  const cases = (): string[] => [
    ...Object.values(SCENARIOS).map((sc) => serializeProjection(deriveStops(sc.input, sc.policy, sc.asOf))),
    serializeProjection(deriveStops(group([(() => { const { evidenceKey: _k, ...rest } = op('k', 1, 0, 0, 'deallocate'); void _k; return rest; })()]), testPolicy(), at(100))),
    serializeProjection(deriveStops(group([]), testPolicy({ allowList: [{ reason: 'Maintenance', confirmed: true }] }), at(100))),
  ];

  it('the same output, byte for byte, with every field name polluted on Object.prototype', () => {
    const clean = cases();
    const proto = Object.prototype as Record<string, unknown>;
    let polluted: string[] = [];
    try {
      // the test's own descriptors need no prototype either, once `get`/`set` are among the polluted keys
      // indexed, no destructuring: once `return` is polluted, destructuring would call it (in this test, too)
      const keys = Object.keys(POLLUTED);
      for (let i = 0; i < keys.length; i++) Object.defineProperty(proto, keys[i], Object.assign(Object.create(null) as PropertyDescriptor, { value: POLLUTED[keys[i]], configurable: true, writable: true, enumerable: false }));
      polluted = cases();
    } finally {
      for (const k of Object.keys(POLLUTED)) delete proto[k];
    }
    expect(polluted).toEqual(clean);
    expect(clean[clean.length - 2]).toContain('"reason":"bad-evidence-key"'); // the item without a key is still rejected
  });

  it('descriptor keys alone (`get`, `set`) polluted with inputs built BEFORE the pollution (code review C3-1, round 4)', () => {
    const scenarios = Object.values(SCENARIOS);
    const clean = scenarios.map((sc) => serializeProjection(deriveStops(sc.input, sc.policy, sc.asOf)));
    for (const key of ['get', 'set']) {
      const proto = Object.prototype as Record<string, unknown>;
      let polluted: string[] = [];
      try {
        Object.defineProperty(proto, key, { value: undefined, configurable: true, writable: true, enumerable: false });
        polluted = scenarios.map((sc) => serializeProjection(deriveStops(sc.input, sc.policy, sc.asOf)));
      } finally {
        delete proto[key];
      }
      expect(polluted).toEqual(clean);
    }
  });

  it('a sweep: every identifier of the runtime source and the iterator-protocol names, one at a time, four values each', () => {
    const files = ['types.ts', 'canonical.ts', 'pipeline.ts', 'structure.ts', 'replay.ts', 'index.ts'];
    const source = files.map((f) => readFileSync(join(__dirname, f), 'utf8')).join('\n');
    const existing = new Set(Object.getOwnPropertyNames(Object.prototype));
    const names = [...new Set([...(source.match(/[A-Za-z_$][\w$]*/g) ?? []), 'return', 'throw', 'next', 'done', 'value', 'then', '0', '1', '2'])]
      .filter((n) => !existing.has(n) && n !== '__proto__')
      .sort();
    const keyless = (() => { const { evidenceKey: _k, ...rest } = op('k', 9, 0, 0, 'deallocate'); void _k; return rest; })();
    const inputs: [unknown, unknown, unknown][] = [
      [SCENARIOS.successiveMergeSplit.input, SCENARIOS.successiveMergeSplit.policy, SCENARIOS.successiveMergeSplit.asOf],
      [SCENARIOS.contextAndAttempts.input, SCENARIOS.contextAndAttempts.policy, SCENARIOS.contextAndAttempts.asOf],
      [group([stop('a', 1, 0, 0), health('h', 2, 1, 1, { reason: 'preempted', reasonType: 'Unplanned' }), keyless, op('a', 3, 0, 2, 'deallocate', 'Succeeded', 'app')]), testPolicy(), at(300)],
      [group([]), testPolicy({ allowList: [{ reason: 'x', confirmed: true }, { reason: 'x', confirmed: false }] }), at(10)],
    ];
    // indexed, no destructuring: once `return` is polluted, destructuring would call it (in this test, too)
    const runAll = () => inputs.map((x) => serializeProjection(deriveStops(x[0], x[1], x[2])));
    const clean = runAll();
    const proto = Object.prototype as Record<string, unknown>;
    const failures: string[] = [];
    for (let n = 0; n < names.length; n++) {
      for (const value of [1, 'x', {}, true]) {
        let got: string[] | string;
        try {
          Object.defineProperty(proto, names[n], Object.assign(Object.create(null) as PropertyDescriptor, { value, configurable: true, writable: true, enumerable: false }));
          try { got = runAll(); } catch (e) { got = `threw ${(e as Error).message}`; }
        } finally {
          delete proto[names[n]];
        }
        if (typeof got === 'string' || got.some((g, i) => g !== clean[i])) failures.push(`${names[n]}=${JSON.stringify(value)}: ${typeof got === 'string' ? got : 'output changed'}`);
      }
    }
    expect(names.length).toBeGreaterThan(300);
    expect(failures).toEqual([]);
  }, 300_000);
});
