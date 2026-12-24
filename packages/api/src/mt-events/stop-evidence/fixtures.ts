/**
 * TEST SUPPORT ONLY — imported by the stop-evidence specs, never by production code.
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * Builders for evidence items (times in MINUTES after T0 to keep fixtures readable), the §3.4 expansion of the two
 * envelope shapes the adapter accepts (azure-event-adapter.spec.ts), and named scenarios the permutation, prefix and
 * invariant specs all run over.
 */
import type { Caller, EvidenceItem, GroupInput, HealthFacts, OpStatus, OpVerb, Ownership, Policy, Priority } from './types';

export const T0_MS = Date.UTC(2026, 9, 21, 0, 0, 0, 0);
export const MIN = 60_000;
export const at = (minutes: number): string => new Date(T0_MS + Math.round(minutes * MIN)).toISOString();

interface Extra { ownership?: Ownership; priority?: Priority }

export function op(
  key: string, seq: number, occMin: number, ingMin: number,
  verb: OpVerb, status: OpStatus = 'Succeeded', caller: Caller = 'absent', extra: Extra = {},
): EvidenceItem {
  return {
    evidenceKey: key, ingestSeq: seq, ingestedAt: at(ingMin), occurredAt: at(occMin), kind: 'operation',
    ownership: extra.ownership ?? 'owned', priority: extra.priority === undefined ? 'spot' : extra.priority,
    operation: { verb, status, caller },
  };
}

export function health(key: string, seq: number, occMin: number, ingMin: number, h: Partial<HealthFacts>, extra: Extra = {}): EvidenceItem {
  return {
    evidenceKey: key, ingestSeq: seq, ingestedAt: at(ingMin), occurredAt: at(occMin), kind: 'health',
    ownership: extra.ownership ?? 'owned', priority: extra.priority === undefined ? 'spot' : extra.priority,
    health: { reason: h.reason ?? null, reasonType: h.reasonType ?? null, summary: h.summary ?? null },
  };
}

export function worker(key: string, seq: number, occMin: number, ingMin: number, transition: 'running->down' | 'down->running' = 'running->down', extra: Extra = {}): EvidenceItem {
  return {
    evidenceKey: key, ingestSeq: seq, ingestedAt: at(ingMin), occurredAt: at(occMin), kind: 'worker',
    ownership: extra.ownership ?? 'owned', priority: extra.priority === undefined ? 'spot' : extra.priority,
    worker: { transition },
  };
}

/** Shorthands: a platform-or-unknown stop (absent caller), and a recovery. */
export const stop = (key: string, seq: number, occMin: number, ingMin: number, extra: Extra = {}) =>
  op(key, seq, occMin, ingMin, 'deallocate', 'Succeeded', 'absent', extra);
export const start = (key: string, seq: number, occMin: number, ingMin: number, extra: Extra = {}) =>
  op(key, seq, occMin, ingMin, 'start', 'Succeeded', 'absent', extra);

export function group(items: unknown[], identity: GroupInput['identity'] = { status: 'bound', vmId: 'vm-incarnation-1' }): GroupInput {
  return { groupKey: 'org-a/acct-1/vm-incarnation-1', identity, items };
}

/**
 * The test policy: minutes chosen to make the arithmetic in the design's counterexamples readable — merge gap 10,
 * operation lookback 2, worker lookback 3, lookahead 10, lateness 30 (so F = last anchor + 40).
 */
export function testPolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    policyVersion: 'test-1',
    mergeGapMs: 10 * MIN,
    healthBeforeOperationMs: 2 * MIN,
    healthBeforeWorkerMs: 3 * MIN,
    healthAfterMs: 10 * MIN,
    latenessMs: 30 * MIN,
    allowList: [{ reason: 'preempted', confirmed: true }, { reason: 'spoteviction', confirmed: false }],
    ...overrides,
  };
}

// --- §3.4: the two envelope shapes the adapter accepts, expanded into evidence items -------------------------------

interface EnvelopeOptions { seq: number; ingestedAt: string; toolAppId: string; ownership?: Ownership; priority?: Priority }

const sanitize = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const clean = v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256);
  return clean.length > 0 ? clean : null;
};

function verbOf(operationName: string): OpVerb {
  const o = operationName.toLowerCase();
  if (o.includes('/deallocate/')) return 'deallocate';
  if (o.includes('/poweroff/')) return 'powerOff';
  if (o.includes('/start/')) return 'start';
  if (o.includes('/delete')) return 'delete';
  return 'other';
}

/**
 * One envelope → its evidence items. An operations envelope that also carries a health reason becomes two items,
 * `<id>:op` then `<id>:health`, with the same occurrence and consecutive ingestSeq (design §3.4).
 */
export function itemsFromEnvelope(envelope: Record<string, unknown>, o: EnvelopeOptions): EvidenceItem[] {
  const data = (envelope.data ?? {}) as Record<string, unknown>;
  const resourceInfo = (data.resourceInfo ?? {}) as Record<string, unknown>;
  const props = (resourceInfo.properties ?? {}) as Record<string, unknown>;
  const claims = (data.claims ?? {}) as Record<string, unknown>;
  const base = {
    ingestedAt: o.ingestedAt, occurredAt: String(envelope.eventTime), ownership: o.ownership ?? 'owned' as Ownership,
    priority: o.priority === undefined ? 'spot' as Priority : o.priority,
  };
  const items: EvidenceItem[] = [];
  let seq = o.seq;
  if (typeof data.operationName === 'string') {
    const principal = sanitize(claims.appid) ?? sanitize(claims.azp) ?? sanitize(data.caller);
    const status: OpStatus = data.status === 'Succeeded' ? 'Succeeded' : data.status === 'Failed' ? 'Failed' : 'other';
    items.push({
      ...base, evidenceKey: `${String(envelope.id)}:op`, ingestSeq: seq++, kind: 'operation',
      operation: { verb: verbOf(data.operationName), status, caller: principal === null ? 'absent' : principal === o.toolAppId ? 'app' : 'customer' },
    });
  }
  const h: HealthFacts = {
    reason: sanitize(props.reason) ?? sanitize(data.resourceHealthReason),
    reasonType: sanitize(props.reasonType),
    summary: sanitize(props.summary),
  };
  if (h.reason !== null || h.reasonType !== null || h.summary !== null) {
    items.push({ ...base, evidenceKey: `${String(envelope.id)}:health`, ingestSeq: seq, kind: 'health', health: h });
  }
  return items;
}

// --- named scenarios (shared by the permutation, prefix-oracle and invariant specs) --------------------------------

export interface Scenario { input: GroupInput; policy: Policy; asOf: string }

const P = testPolicy();

export const SCENARIOS: Record<string, Scenario> = {
  // O1/O2/H: two stops 12 apart, one health item between them, late arrivals
  o1o2h: { input: group([stop('o1', 1, 0, 1), stop('o2', 2, 12, 13), health('h', 3, 5, 14, { reason: 'preempted' })]), policy: P, asOf: at(200) },
  // round-6/7 split counterexample: A@0, B@9 final at 49; C@18 at 50; recovery@5 arriving at 60
  splitAfterF: { input: group([stop('A', 1, 0, 0), stop('B', 2, 9, 1), stop('C', 3, 18, 50), start('r', 4, 5, 60)]), policy: P, asOf: at(200) },
  splitBeforeF: { input: group([stop('A', 1, 0, 0), stop('B', 2, 9, 1), stop('C', 3, 18, 50), start('r', 4, 5, 51)]), policy: P, asOf: at(200) },
  // round-9 trace: a/z/b, bridges x/y, then a recovery that returns z and keeps b retired under z
  successiveMergeSplit: {
    input: group([stop('a', 1, 0, 0), stop('z', 2, 18, 18), stop('b', 3, 36, 36), stop('x', 4, 9, 37), stop('y', 5, 27, 38), start('r', 6, 5, 39)]),
    policy: testPolicy({ healthAfterMs: 100 * MIN, latenessMs: 0 }), asOf: at(400),
  },
  // returned key WITH a previous point: X and Y final, merged by bridges, split again
  returnWithPoint: {
    input: group([stop('x', 1, 0, 0), stop('y', 2, 30, 30), stop('b1', 3, 10, 80), stop('b2', 4, 20, 81), start('r', 5, 25, 90)]),
    policy: P, asOf: at(300),
  },
  // returned key WITHOUT a previous point: y retired while provisional
  returnWithoutPoint: {
    input: group([stop('x', 1, 0, 0), stop('y', 2, 30, 41), stop('b1', 3, 10, 42), stop('b2', 4, 20, 43), start('r', 5, 25, 44)]),
    policy: P, asOf: at(300),
  },
  // worker-only stop with a Failed customer attempt and a later worker recovery
  workerAttempt: {
    input: group([worker('w1', 1, 0, 1), op('att', 2, 1, 2, 'deallocate', 'Failed', 'customer'), worker('w2', 3, 30, 31, 'down->running')]),
    policy: P, asOf: at(200),
  },
  // association move: health near A, then an isolated anchor B nearer to it takes it
  associationMove: { input: group([stop('A', 1, 0, 0), health('H', 2, 9, 1, { reason: 'preempted' }), stop('B', 3, 11, 2)]), policy: testPolicy({ mergeGapMs: 1 * MIN }), asOf: at(200) },
  // merge of a final and a provisional stop
  mergeFinalProvisional: { input: group([stop('p', 1, 0, 0), stop('q', 2, 20, 45), stop('m', 3, 10, 46)]), policy: P, asOf: at(300) },
  // equal ingestedAt, distinct ingestSeq; a later-arrived anchor with a lexically smaller key
  equalArrivalTimes: { input: group([stop('zz', 1, 5, 10), stop('aa', 2, 0, 10), health('hh', 3, 3, 10, { reasonType: 'spoteviction' })]), policy: P, asOf: at(200) },
  // context and attempts: a successful delete, a Failed start, an unassociated recovery
  contextAndAttempts: {
    input: group([start('r0', 1, -5, 0), stop('s', 2, 0, 1), op('fs', 3, 2, 3, 'start', 'Failed', 'app'), op('del', 4, 50, 51, 'delete')]),
    policy: P, asOf: at(200),
  },
};
