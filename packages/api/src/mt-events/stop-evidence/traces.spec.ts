/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * Hand-written expected traces (design §9, rounds 7–9 R5-4): every revision written out as a FULL snapshot from the
 * design's rules, not from the implementation's output. Times are minutes after T0 (fixtures.ts); the test policy
 * gives F = last anchor + 40 unless a scenario says otherwise.
 */
import { MIN, SCENARIOS, at, group, health, op, start, stop, testPolicy, worker, type Scenario } from './fixtures';
import { deriveStops, isDeriveError } from './index';
import type { GroupProjection, StopRevision, StopSnapshot } from './types';

const run = (s: Scenario): GroupProjection => {
  const r = deriveStops(s.input, s.policy, s.asOf);
  if (isDeriveError(r)) throw new Error(r.error);
  return r;
};
const stopOf = (p: GroupProjection, key: string) => {
  const found = p.stops.find((s) => s.episodeKey === key);
  if (!found) throw new Error(`no stop ${key}`);
  return found;
};

/** A full snapshot: every field stated; only the optional ones that are absent are left out. */
function snap(s: {
  key: string; state: 'provisional' | 'final'; cls?: StopSnapshot['class']; note?: StopSnapshot['note'] | null;
  anchors: string[]; health?: string[]; attempts?: string[]; recovery?: string;
  first: number; last: number; recoveredAt?: number; point?: number; timer?: number;
  mergedInto?: string; mergedFrom?: string[]; splitFrom?: string; retired?: boolean;
}): StopSnapshot {
  const out: StopSnapshot = {
    episodeKey: s.key,
    state: s.state,
    class: s.cls ?? 'unexplained',
    priority: 'spot',
    members: { anchors: s.anchors, health: s.health ?? [], attempts: s.attempts ?? [] },
    firstAnchorAt: at(s.first),
    lastAnchorAt: at(s.last),
    mergedFrom: s.mergedFrom ?? [],
    retired: s.retired ?? false,
  };
  const note = s.note === undefined ? (s.cls === undefined ? 'no-reason' : undefined) : s.note ?? undefined;
  if (note) out.note = note;
  if (s.recovery) out.members.recovery = s.recovery;
  if (s.recoveredAt !== undefined) out.recoveredAt = at(s.recoveredAt);
  if (s.point !== undefined) out.finalizationPoint = at(s.point);
  if (s.timer !== undefined) out.nextTimerAt = at(s.timer);
  if (s.mergedInto) out.mergedInto = s.mergedInto;
  if (s.splitFrom) out.splitFrom = s.splitFrom;
  return out;
}
const rev = (seq: number, atMin: number, cause: 'arrival' | 'timer', byIngestSeq: number | undefined, snapshot: StopSnapshot): StopRevision =>
  (byIngestSeq === undefined ? { seq, at: at(atMin), cause, snapshot } : { seq, at: at(atMin), cause, byIngestSeq, snapshot });

describe('stop evidence — hand-written traces', () => {
  it('a split arriving AFTER the part\'s own F (rounds 6–7 R4-C): the part is final with the parent\'s point 49, never 60', () => {
    const p = run(SCENARIOS.splitAfterF);
    expect(stopOf(p, 'A').revisions).toEqual([
      rev(1, 0, 'arrival', 1, snap({ key: 'A', state: 'provisional', anchors: ['A'], first: 0, last: 0, timer: 40 })),
      rev(2, 1, 'arrival', 2, snap({ key: 'A', state: 'provisional', anchors: ['A', 'B'], first: 0, last: 9, timer: 49 })),
      rev(3, 49, 'timer', undefined, snap({ key: 'A', state: 'final', anchors: ['A', 'B'], first: 0, last: 9, point: 49 })),
      rev(4, 50, 'arrival', 3, snap({ key: 'A', state: 'final', anchors: ['A', 'B', 'C'], first: 0, last: 18, point: 49 })),
      rev(5, 60, 'arrival', 4, snap({ key: 'A', state: 'final', anchors: ['A'], recovery: 'r', first: 0, last: 0, recoveredAt: 5, point: 49 })),
    ]);
    expect(stopOf(p, 'B').revisions).toEqual([
      rev(1, 60, 'arrival', 4, snap({ key: 'B', state: 'final', anchors: ['B', 'C'], first: 9, last: 18, point: 49, splitFrom: 'A' })),
    ]);
  });

  it('the same split arriving BEFORE the part\'s F gives the same point 49', () => {
    const p = run(SCENARIOS.splitBeforeF);
    expect(stopOf(p, 'B').revisions).toEqual([
      rev(1, 51, 'arrival', 4, snap({ key: 'B', state: 'final', anchors: ['B', 'C'], first: 9, last: 18, point: 49, splitFrom: 'A' })),
    ]);
    expect(stopOf(p, 'A').finalizationPoint).toBe(at(49));
  });

  it('successive merges then a split (round 9 R9-1): z returns with splitFrom a, b is re-absorbed by z, one revision each', () => {
    const p = run(SCENARIOS.successiveMergeSplit); // healthAfter 100, lateness 0 → F = last anchor + 100
    expect(stopOf(p, 'a').revisions).toEqual([
      rev(1, 0, 'arrival', 1, snap({ key: 'a', state: 'provisional', anchors: ['a'], first: 0, last: 0, timer: 100 })),
      rev(2, 37, 'arrival', 4, snap({ key: 'a', state: 'provisional', anchors: ['a', 'x', 'z'], first: 0, last: 18, timer: 118, mergedFrom: ['z'] })),
      rev(3, 38, 'arrival', 5, snap({ key: 'a', state: 'provisional', anchors: ['a', 'x', 'z', 'y', 'b'], first: 0, last: 36, timer: 136, mergedFrom: ['z', 'b'] })),
      rev(4, 39, 'arrival', 6, snap({ key: 'a', state: 'provisional', anchors: ['a'], recovery: 'r', first: 0, last: 0, recoveredAt: 5, timer: 100 })),
      rev(5, 100, 'timer', undefined, snap({ key: 'a', state: 'final', anchors: ['a'], recovery: 'r', first: 0, last: 0, recoveredAt: 5, point: 100 })),
    ]);
    expect(stopOf(p, 'z').revisions).toEqual([
      rev(1, 18, 'arrival', 2, snap({ key: 'z', state: 'provisional', anchors: ['z'], first: 18, last: 18, timer: 118 })),
      rev(2, 37, 'arrival', 4, snap({ key: 'z', state: 'provisional', anchors: ['z'], first: 18, last: 18, retired: true, mergedInto: 'a' })),
      rev(3, 39, 'arrival', 6, snap({ key: 'z', state: 'provisional', anchors: ['x', 'z', 'y', 'b'], first: 9, last: 36, timer: 136, mergedFrom: ['b'], splitFrom: 'a' })),
      rev(4, 136, 'timer', undefined, snap({ key: 'z', state: 'final', anchors: ['x', 'z', 'y', 'b'], first: 9, last: 36, point: 136, mergedFrom: ['b'], splitFrom: 'a' })),
    ]);
    expect(stopOf(p, 'b').revisions).toEqual([
      rev(1, 36, 'arrival', 3, snap({ key: 'b', state: 'provisional', anchors: ['b'], first: 36, last: 36, timer: 136 })),
      rev(2, 38, 'arrival', 5, snap({ key: 'b', state: 'provisional', anchors: ['b'], first: 36, last: 36, retired: true, mergedInto: 'a' })),
      rev(3, 39, 'arrival', 6, snap({ key: 'b', state: 'provisional', anchors: ['b'], first: 36, last: 36, retired: true, mergedInto: 'z' })),
    ]);
  });

  it('a returned key WITH a previous point keeps its own point (70), not the merged parent\'s (40)', () => {
    const p = run(SCENARIOS.returnWithPoint);
    expect(stopOf(p, 'y').revisions).toEqual([
      rev(1, 30, 'arrival', 2, snap({ key: 'y', state: 'provisional', anchors: ['y'], first: 30, last: 30, timer: 70 })),
      rev(2, 70, 'timer', undefined, snap({ key: 'y', state: 'final', anchors: ['y'], first: 30, last: 30, point: 70 })),
      rev(3, 81, 'arrival', 4, snap({ key: 'y', state: 'final', anchors: ['y'], first: 30, last: 30, point: 70, retired: true, mergedInto: 'x' })),
      rev(4, 90, 'arrival', 5, snap({ key: 'y', state: 'final', anchors: ['y'], first: 30, last: 30, point: 70, splitFrom: 'x' })),
    ]);
    const x = stopOf(p, 'x');
    expect(x.revisions.map((r) => r.snapshot.finalizationPoint)).toEqual([undefined, at(40), at(40), at(40), at(40)]);
    expect(x.revisions[3].snapshot.mergedFrom).toEqual(['y']);
    expect(x.revisions[4]).toEqual(rev(5, 90, 'arrival', 5, snap({ key: 'x', state: 'final', anchors: ['x', 'b1', 'b2'], recovery: 'r', first: 0, last: 20, recoveredAt: 25, point: 40 })));
  });

  it('a returned key WITHOUT a previous point takes the parent\'s point (40) although its own F (70) is still ahead', () => {
    const p = run(SCENARIOS.returnWithoutPoint);
    expect(stopOf(p, 'y').revisions).toEqual([
      rev(1, 41, 'arrival', 2, snap({ key: 'y', state: 'provisional', anchors: ['y'], first: 30, last: 30, timer: 70 })),
      rev(2, 43, 'arrival', 4, snap({ key: 'y', state: 'provisional', anchors: ['y'], first: 30, last: 30, retired: true, mergedInto: 'x' })),
      rev(3, 44, 'arrival', 5, snap({ key: 'y', state: 'final', anchors: ['y'], first: 30, last: 30, point: 40, splitFrom: 'x' })),
    ]);
  });

  it('a merge of a final and a provisional stop is final at the earliest point; the retired key\'s timer is void', () => {
    const p = run(SCENARIOS.mergeFinalProvisional);
    expect(stopOf(p, 'p').revisions).toEqual([
      rev(1, 0, 'arrival', 1, snap({ key: 'p', state: 'provisional', anchors: ['p'], first: 0, last: 0, timer: 40 })),
      rev(2, 40, 'timer', undefined, snap({ key: 'p', state: 'final', anchors: ['p'], first: 0, last: 0, point: 40 })),
      rev(3, 46, 'arrival', 3, snap({ key: 'p', state: 'final', anchors: ['p', 'm', 'q'], first: 0, last: 20, point: 40, mergedFrom: ['q'] })),
    ]);
    // q was provisional with a timer at 60; retired at 46, so nothing fires at 60
    expect(stopOf(p, 'q').revisions).toEqual([
      rev(1, 45, 'arrival', 2, snap({ key: 'q', state: 'provisional', anchors: ['q'], first: 20, last: 20, timer: 60 })),
      rev(2, 46, 'arrival', 3, snap({ key: 'q', state: 'provisional', anchors: ['q'], first: 20, last: 20, retired: true, mergedInto: 'p' })),
    ]);
  });

  it('a provisional continuation: a health item changes members only; an anchor then extends F', () => {
    const p = run({ input: group([stop('s', 1, 0, 0), health('h', 2, 3, 5, { reason: 'preempted' }), stop('s2', 3, 8, 10)]), policy: testPolicy(), asOf: at(200) });
    expect(stopOf(p, 's').revisions).toEqual([
      rev(1, 0, 'arrival', 1, snap({ key: 's', state: 'provisional', anchors: ['s'], first: 0, last: 0, timer: 40 })),
      rev(2, 5, 'arrival', 2, snap({ key: 's', state: 'provisional', cls: 'evicted', anchors: ['s'], health: ['h'], first: 0, last: 0, timer: 40 })),
      rev(3, 10, 'arrival', 3, snap({ key: 's', state: 'provisional', cls: 'evicted', anchors: ['s', 's2'], health: ['h'], first: 0, last: 8, timer: 48 })),
      rev(4, 48, 'timer', undefined, snap({ key: 's', state: 'final', cls: 'evicted', anchors: ['s', 's2'], health: ['h'], first: 0, last: 8, point: 48 })),
    ]);
  });

  it('a final continuation: a late health item is a correction; the point is kept and the stop never goes back', () => {
    const p = run({ input: group([stop('s', 1, 0, 0), health('h', 2, 5, 50, { reason: 'preempted' })]), policy: testPolicy(), asOf: at(200) });
    expect(stopOf(p, 's').revisions).toEqual([
      rev(1, 0, 'arrival', 1, snap({ key: 's', state: 'provisional', anchors: ['s'], first: 0, last: 0, timer: 40 })),
      rev(2, 40, 'timer', undefined, snap({ key: 's', state: 'final', anchors: ['s'], first: 0, last: 0, point: 40 })),
      rev(3, 50, 'arrival', 2, snap({ key: 's', state: 'final', cls: 'evicted', anchors: ['s'], health: ['h'], first: 0, last: 0, point: 40 })),
    ]);
  });

  it('birth exactly at F counts as final at F; birth after F is final at its arrival', () => {
    expect(stopOf(run({ input: group([stop('s', 1, 0, 40)]), policy: testPolicy(), asOf: at(200) }), 's').revisions).toEqual([
      rev(1, 40, 'arrival', 1, snap({ key: 's', state: 'final', anchors: ['s'], first: 0, last: 0, point: 40 })),
    ]);
    expect(stopOf(run({ input: group([stop('s', 1, 0, 55)]), policy: testPolicy(), asOf: at(200) }), 's').revisions).toEqual([
      rev(1, 55, 'arrival', 1, snap({ key: 's', state: 'final', anchors: ['s'], first: 0, last: 0, point: 55 })),
    ]);
  });

  it('evidence arriving exactly at F counts: the continuation\'s F is not after now, so it is final now (rule 3)', () => {
    const p = run({ input: group([stop('s', 1, 0, 0), health('h', 2, 5, 40, { reason: 'preempted' })]), policy: testPolicy(), asOf: at(200) });
    expect(stopOf(p, 's').revisions).toEqual([
      rev(1, 0, 'arrival', 1, snap({ key: 's', state: 'provisional', anchors: ['s'], first: 0, last: 0, timer: 40 })),
      rev(2, 40, 'arrival', 2, snap({ key: 's', state: 'final', cls: 'evicted', anchors: ['s'], health: ['h'], first: 0, last: 0, point: 40 })),
    ]);
  });

  it('a merge of provisional stops stays provisional with F recomputed from the merged stop (rule 4)', () => {
    // u@0 (F 40) and w@20 (F 60) are both provisional when the bridge v@10 arrives at 39.5; the merged F is w's, 60.
    // A merged F exactly equal to now is unreachable (approval note 7, code review C1-4).
    const p = run({ input: group([stop('u', 1, 0, 0), stop('w', 2, 20, 39), stop('v', 3, 10, 39.5)]), policy: testPolicy({ latenessMs: 0, healthAfterMs: 40 * 60_000 }), asOf: at(200) });
    const u = stopOf(p, 'u');
    expect(u.revisions.map((r) => [r.at, r.cause, r.snapshot.state, r.snapshot.finalizationPoint ?? '-', r.snapshot.nextTimerAt ?? '-'])).toEqual([
      [at(0), 'arrival', 'provisional', '-', at(40)],
      [at(39.5), 'arrival', 'provisional', '-', at(60)],
      [at(60), 'timer', 'final', at(60), '-'],
    ]);
  });

  it('an arrival that does not change a stop leaves its state and timer alone (code review C1-2)', () => {
    // A@0 (F 40). A successful delete — context — arrives at 40, then anchor B@5 also at 40. The delete changes no stop,
    // so A is NOT finalized by it; B then extends A, F becomes 45, and the timer finalizes at 45.
    const p = run({ input: group([stop('A', 1, 0, 0), op('del', 2, 30, 40, 'delete'), stop('B', 3, 5, 40)]), policy: testPolicy(), asOf: at(200) });
    expect(p.context).toEqual(['del']);
    expect(stopOf(p, 'A').revisions).toEqual([
      rev(1, 0, 'arrival', 1, snap({ key: 'A', state: 'provisional', anchors: ['A'], first: 0, last: 0, timer: 40 })),
      rev(2, 40, 'arrival', 3, snap({ key: 'A', state: 'provisional', anchors: ['A', 'B'], first: 0, last: 5, timer: 45 })),
      rev(3, 45, 'timer', undefined, snap({ key: 'A', state: 'final', anchors: ['A', 'B'], first: 0, last: 5, point: 45 })),
    ]);
  });

  it('snapshots carry no undefined-valued keys: an absent optional field is really absent', () => {
    const p = run(SCENARIOS.splitAfterF);
    for (const s of p.stops) {
      for (const r of s.revisions) {
        const keysWithUndefined = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (v === undefined ? [k] : v && typeof v === 'object' && !Array.isArray(v) ? keysWithUndefined(v) : []));
        expect(keysWithUndefined(r.snapshot)).toEqual([]);
      }
    }
  });

  it('equal arrival times with distinct ingestSeq: the earlier-arrived key holds even when a later key sorts first', () => {
    const p = run(SCENARIOS.equalArrivalTimes);
    expect(p.stops.map((s) => s.episodeKey)).toEqual(['zz']);
    expect(stopOf(p, 'zz').revisions.map((r) => [r.seq, r.at, r.cause, r.byIngestSeq, r.snapshot.members.anchors.join(','), r.snapshot.class])).toEqual([
      [1, at(10), 'arrival', 1, 'zz', 'unexplained'],
      [2, at(10), 'arrival', 2, 'aa,zz', 'unexplained'],
      [3, at(10), 'arrival', 3, 'aa,zz', 'evicted-provisional'],
      [4, at(45), 'timer', undefined, 'aa,zz', 'evicted-provisional'],
    ]);
  });

  it('a new isolated anchor takes a health item from an existing stop; both stops get a revision (round 6 R6-1)', () => {
    const p = run(SCENARIOS.associationMove);
    expect(stopOf(p, 'A').revisions.map((r) => [r.at, r.snapshot.members.health.join(','), r.snapshot.class])).toEqual([
      [at(0), '', 'unexplained'], [at(1), 'H', 'evicted'], [at(2), '', 'unexplained'], [at(40), '', 'unexplained'],
    ]);
    expect(stopOf(p, 'B').revisions[0]).toEqual(rev(1, 2, 'arrival', 3, snap({ key: 'B', state: 'provisional', cls: 'evicted', anchors: ['B'], health: ['H'], first: 11, last: 11, timer: 51 })));
  });

  it('context, attempts and an unassociated recovery', () => {
    const p = run(SCENARIOS.contextAndAttempts);
    expect(p.context).toEqual(['del']);
    expect(p.unassociated).toEqual(['r0']); // a recovery before any anchor
    expect(stopOf(p, 's').members).toEqual({ anchors: ['s'], health: [], attempts: ['fs'] }); // a Failed start is an attempt
    expect(stopOf(p, 's').class).toBe('unexplained'); // an attempt never supplies a caller
  });
});

describe('stop evidence — targeted expected results for §9 (code review C1-3)', () => {
  const membersOf = (p: GroupProjection) => p.stops.filter((s) => !s.retired).map((s) => [s.episodeKey, s.members.anchors, s.members.health, s.members.attempts]);

  it('gap boundary: exactly mergeGap joins, mergeGap + 1 ms separates', () => {
    expect(membersOf(run({ input: group([stop('a', 1, 0, 0), stop('b', 2, 10, 1)]), policy: testPolicy(), asOf: at(200) }))).toEqual([['a', ['a', 'b'], [], []]]);
    expect(membersOf(run({ input: group([stop('a', 1, 0, 0), stop('b', 2, 10 + 1 / MIN, 1)]), policy: testPolicy(), asOf: at(200) }))).toEqual([['a', ['a'], [], []], ['b', ['b'], [], []]]);
  });

  it('union windows: adding an operation anchor never ejects a health item only the worker\'s wider lookback covers', () => {
    // worker w@3 looks back 3 min → [0, 13]; operation o@2.5 looks back 2 → [0.5, 12.5]; health h@0.2 is only in w's window
    const before = run({ input: group([worker('w', 1, 3, 3), health('h', 2, 0.2, 4, { reason: 'preempted' })]), policy: testPolicy(), asOf: at(200) });
    expect(membersOf(before)).toEqual([['w', ['w'], ['h'], []]]);
    const after = run({ input: group([worker('w', 1, 3, 3), health('h', 2, 0.2, 4, { reason: 'preempted' }), stop('o', 3, 2.5, 5)]), policy: testPolicy(), asOf: at(200) });
    expect(membersOf(after)).toEqual([['w', ['o', 'w'], ['h'], []]]);
    expect(after.stops[0].class).toBe('evicted');
  });

  it('a nearest-distance tie leaves the item unassociated', () => {
    // A@0 and B@20 are separate stops; with a 10-minute operation lookback, a health item at 10 is 10 from each
    const p = run({ input: group([stop('A', 1, 0, 0), stop('B', 2, 20, 1), health('h', 3, 10, 2, { reason: 'preempted' })]), policy: testPolicy({ healthBeforeOperationMs: 10 * MIN }), asOf: at(200) });
    expect(p.unassociated).toEqual(['h']);
    expect(membersOf(p)).toEqual([['A', ['A'], [], []], ['B', ['B'], [], []]]);
  });

  it('health exactly at the recovery instant comes after it, so it is not associated', () => {
    const p = run({ input: group([stop('s', 1, 0, 0), start('r', 2, 5, 1), health('h', 3, 5, 2, { reason: 'preempted' })]), policy: testPolicy(), asOf: at(200) });
    expect(p.unassociated).toEqual(['h']);
    expect(p.stops[0].members).toEqual({ anchors: ['s'], health: [], attempts: [], recovery: 'r' });
  });

  it('an attempt inside two overlapping windows joins the nearer stop', () => {
    const p = run({ input: group([stop('A', 1, 0, 0), stop('B', 2, 15, 1), op('att', 3, 9, 2, 'deallocate', 'Failed', 'customer')]), policy: testPolicy({ healthBeforeOperationMs: 10 * MIN }), asOf: at(200) });
    expect(membersOf(p)).toEqual([['A', ['A'], [], []], ['B', ['B'], [], ['att']]]);
  });

  it('O1/O2/H under all six arrival orders (tokens and times vary): the same membership and classes at the end', () => {
    const orders = [['o1', 'o2', 'h'], ['o1', 'h', 'o2'], ['o2', 'o1', 'h'], ['o2', 'h', 'o1'], ['h', 'o1', 'o2'], ['h', 'o2', 'o1']];
    const results = orders.map((order) => {
      const items = order.map((k, i) => (k === 'h' ? health('h', i + 1, 5, i + 1, { reason: 'preempted' }) : stop(k, i + 1, k === 'o1' ? 0 : 12, i + 1)));
      const p = run({ input: group(items), policy: testPolicy(), asOf: at(200) });
      return p.stops.map((s) => [s.episodeKey, s.class, s.members.health, s.state]);
    });
    for (const r of results) expect(r).toEqual([['o1', 'evicted', ['h'], 'final'], ['o2', 'unexplained', [], 'final']]);
  });
});
