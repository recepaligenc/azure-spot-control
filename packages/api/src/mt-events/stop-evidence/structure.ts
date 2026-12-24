/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * The part of the derivation that depends ONLY on the set of arrived items (design §6, "what depends on what"):
 * stops by gap linkage (§4.3), association by union windows (§4.4) and the classification table (§5). Arrival order,
 * keys and finality live in replay.ts.
 */
import { compareStrings } from './canonical';
import { fixedReasonClass, normalizeReason, type NormItem, type NormPolicy } from './pipeline';
import type { GroupIdentity, Priority, StopClass, StopNote } from './types';

/** The §4.1 ordering tuple `(occurredAt, rank, evidenceKey)`. Evidence keys are unique after dedupe, so it is total. */
export function compareTuple(a: NormItem, b: NormItem): number {
  return a.occurredMs - b.occurredMs || a.rank - b.rank || compareStrings(a.evidenceKey, b.evidenceKey);
}

export interface StructStop {
  anchors: NormItem[]; // tuple order
  health: NormItem[];
  attempts: NormItem[];
  recovery?: NormItem;
  stopClass: StopClass;
  note?: StopNote;
  priority: Priority;
}

export interface Structure {
  stops: StructStop[]; // ascending by first anchor (tuple order)
  unassociated: NormItem[];
  context: NormItem[];
}

type ReasonClass = 'preemption' | 'maintenance' | 'host-failure';
type ItemClass = ReasonClass | 'conflicting' | 'unrecognised' | 'none';

function lowerBound(sorted: NormItem[], ms: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].occurredMs < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function nearestDistance(anchorsByTime: NormItem[], ms: number): number {
  const i = lowerBound(anchorsByTime, ms);
  let best = Number.POSITIVE_INFINITY;
  if (i < anchorsByTime.length) best = anchorsByTime[i].occurredMs - ms;
  if (i > 0) best = Math.min(best, ms - anchorsByTime[i - 1].occurredMs);
  return best;
}

/** §5.1 field class: one of `reason` / `reasonType`. Empty means empty after trimming (approval note 4). */
function fieldClass(text: string | null, policy: NormPolicy): { cls: ReasonClass | 'unrecognised' | 'none'; confirmed: boolean | undefined } {
  if (text === null) return { cls: 'none', confirmed: undefined };
  const reason = normalizeReason(text);
  if (reason.length === 0) return { cls: 'none', confirmed: undefined };
  const confirmed = policy.allowList.get(reason);
  if (confirmed !== undefined) return { cls: 'preemption', confirmed };
  const fixed = fixedReasonClass(reason);
  return { cls: fixed ?? 'unrecognised', confirmed: undefined };
}

/** §5.1 item class and, for a preemption item, its confirmation. `summary` is never matched; it only counts as text. */
function itemClass(item: NormItem, policy: NormPolicy): { cls: ItemClass; confirmed: boolean } {
  const h = item.health!;
  const fields = [fieldClass(h.reason, policy), fieldClass(h.reasonType, policy)];
  const recognised = new Set(fields.filter((f) => f.cls === 'preemption' || f.cls === 'maintenance' || f.cls === 'host-failure').map((f) => f.cls));
  if (recognised.size >= 2) return { cls: 'conflicting', confirmed: false };
  if (recognised.size === 1) {
    const cls = [...recognised][0] as ReasonClass;
    const confirmed = cls === 'preemption' && fields.filter((f) => f.cls === 'preemption').every((f) => f.confirmed === true);
    return { cls, confirmed };
  }
  const anyText = [h.reason, h.reasonType, h.summary].some((t) => t !== null && t.trim().length > 0);
  return { cls: anyText ? 'unrecognised' : 'none', confirmed: false };
}

/** Finite sufficient statistics for the §5.2 table. Membership stays in separate ordered pages. */
export interface ClassificationFacts {
  priorityMask: number; nonOwned: boolean; appCaller: boolean; customerCaller: boolean;
  reasonMask: number; conflictingReason: boolean; unconfirmedPreemption: boolean; unrecognised: boolean;
  operationAnchor: boolean; nonWorkerAnchor: boolean;
}
export function emptyClassificationFacts(): ClassificationFacts {
  return { priorityMask: 0, nonOwned: false, appCaller: false, customerCaller: false,
    reasonMask: 0, conflictingReason: false, unconfirmedPreemption: false, unrecognised: false,
    operationAnchor: false, nonWorkerAnchor: false };
}
/** One already-associated member; context/unassociated items must never be folded into a stop. */
export function addClassificationFacts(facts: ClassificationFacts, item: NormItem, policy: NormPolicy): ClassificationFacts {
  const next = { ...facts };
  next.priorityMask |= item.priority === 'spot' ? 1 : item.priority === 'regular' ? 2 : 0;
  next.nonOwned ||= item.ownership !== 'owned';
  if (item.role === 'anchor') {
    next.nonWorkerAnchor ||= item.kind !== 'worker';
    next.operationAnchor ||= item.kind === 'operation';
    next.appCaller ||= item.kind === 'operation' && item.operation!.caller === 'app';
    next.customerCaller ||= item.kind === 'operation' && item.operation!.caller === 'customer';
  }
  if (item.role === 'health') {
    const classified = itemClass(item, policy);
    next.reasonMask |= classified.cls === 'preemption' ? 1 : classified.cls === 'maintenance' ? 2 : classified.cls === 'host-failure' ? 4 : 0;
    next.conflictingReason ||= classified.cls === 'conflicting';
    next.unconfirmedPreemption ||= classified.cls === 'preemption' && !classified.confirmed;
    next.unrecognised ||= classified.cls === 'unrecognised';
  }
  return next;
}
/** The unchanged §5.2 first-match table, reduced from finite facts rather than an unbounded member array. */
export function classifyFacts(f: ClassificationFacts, identity: GroupIdentity): { stopClass: StopClass; note: StopNote | undefined; priority: Priority } {
  const priority: Priority = f.priorityMask === 1 ? 'spot' : f.priorityMask === 2 ? 'regular' : null;
  if (identity.status === 'unresolved') return { stopClass: 'unresolved', note: 'identity', priority };
  if (f.nonOwned) return { stopClass: 'unresolved', note: 'ownership', priority };
  if (f.appCaller && f.customerCaller) return { stopClass: 'deallocated', note: 'mixed-callers', priority };
  if (f.appCaller) return { stopClass: 'tool-stopped', note: undefined, priority };
  if (f.customerCaller) return { stopClass: 'externally-stopped', note: undefined, priority };
  if (f.conflictingReason || (f.reasonMask & (f.reasonMask - 1)) !== 0) return { stopClass: 'unexplained', note: 'conflicting-reasons', priority };
  if (f.reasonMask === 1) {
    if (priority === null) return { stopClass: 'unexplained', note: 'priority-unknown', priority };
    if (priority === 'regular') return { stopClass: 'unexplained', note: 'not-spot', priority };
    return f.unconfirmedPreemption ? { stopClass: 'evicted-provisional', note: undefined, priority } : { stopClass: 'evicted', note: undefined, priority };
  }
  if (f.reasonMask === 2) return { stopClass: 'platform-maintenance', note: undefined, priority };
  if (f.reasonMask === 4) return { stopClass: 'host-failure', note: undefined, priority };
  if (f.unrecognised) return { stopClass: 'unexplained', note: 'unrecognised-reason', priority };
  if (f.operationAnchor) return { stopClass: 'unexplained', note: 'no-reason', priority };
  if (!f.nonWorkerAnchor) return { stopClass: 'interrupted', note: undefined, priority };
  return { stopClass: 'deallocated', note: 'fallback', priority };
}
function classify(stop: Pick<StructStop, 'anchors' | 'health' | 'attempts' | 'recovery'>, identity: GroupIdentity, policy: NormPolicy) {
  let facts = emptyClassificationFacts();
  for (const anchor of stop.anchors) facts = addClassificationFacts(facts, anchor, policy);
  for (const health of stop.health) facts = addClassificationFacts(facts, health, policy);
  for (const attempt of stop.attempts) facts = addClassificationFacts(facts, attempt, policy);
  if (stop.recovery) facts = addClassificationFacts(facts, stop.recovery, policy);
  return classifyFacts(facts, identity);
}

export function computeStructure(arrived: NormItem[], identity: GroupIdentity, policy: NormPolicy): Structure {
  const anchors = arrived.filter((i) => i.role === 'anchor').sort(compareTuple);
  const recoveries = arrived.filter((i) => i.role === 'recovery').sort(compareTuple);

  // §4.3 gap linkage: consecutive anchors join when within mergeGap and no recovery lies between them (tuple order).
  const groups: NormItem[][] = [];
  let r = 0;
  for (let i = 0; i < anchors.length; i++) {
    if (i === 0) { groups.push([anchors[0]]); continue; }
    const prev = anchors[i - 1];
    const next = anchors[i];
    while (r < recoveries.length && compareTuple(recoveries[r], prev) < 0) r++;
    const recoveryBetween = r < recoveries.length && compareTuple(recoveries[r], next) < 0;
    if (!recoveryBetween && next.occurredMs - prev.occurredMs <= policy.mergeGapMs) groups[groups.length - 1].push(next);
    else groups.push([next]);
  }

  // A stop's recovery: the first recovery after its last anchor and before the next stop's first anchor.
  const recoveryOf: (NormItem | undefined)[] = groups.map((g, k) => {
    const last = g[g.length - 1];
    const nextFirst = k + 1 < groups.length ? groups[k + 1][0] : undefined;
    return recoveries.find((rec) => compareTuple(rec, last) > 0 && (!nextFirst || compareTuple(rec, nextFirst) < 0));
  });

  // §4.4 association by union windows; nearest stop wins, a tie or no candidate leaves the item unassociated.
  const anchorsByTime = [...anchors].sort((a, b) => a.occurredMs - b.occurredMs);
  const stopOfAnchor = new Map<string, number>();
  groups.forEach((g, k) => g.forEach((a) => stopOfAnchor.set(a.evidenceKey, k)));
  const groupByTime = groups.map((g) => [...g].sort((a, b) => a.occurredMs - b.occurredMs));
  const maxBefore = Math.max(policy.healthBeforeOperationMs, policy.healthBeforeWorkerMs);
  const health: NormItem[][] = groups.map(() => []);
  const attempts: NormItem[][] = groups.map(() => []);
  const unassociated: NormItem[] = [];
  const context: NormItem[] = [];
  const memberRecoveries = new Set(recoveryOf.filter((x): x is NormItem => x !== undefined).map((x) => x.evidenceKey));

  for (let n = 0; n < arrived.length; n++) {
    const item = arrived[n];
    if (item.role === 'context') { context.push(item); continue; }
    if (item.role === 'anchor') continue;
    if (item.role === 'recovery') { if (!memberRecoveries.has(item.evidenceKey)) unassociated.push(item); continue; }
    const x = item.occurredMs;
    const candidates = new Set<number>();
    // window: a.occ − before(a) ≤ x ≤ a.occ + healthAfter  ⇔  x − healthAfter ≤ a.occ ≤ x + before(a)
    for (let i = lowerBound(anchorsByTime, x - policy.healthAfterMs); i < anchorsByTime.length && anchorsByTime[i].occurredMs <= x + maxBefore; i++) {
      const a = anchorsByTime[i];
      const before = a.kind === 'operation' ? policy.healthBeforeOperationMs : policy.healthBeforeWorkerMs;
      if (a.occurredMs - before <= x && x <= a.occurredMs + policy.healthAfterMs) {
        const k = stopOfAnchor.get(a.evidenceKey)!;
        const rec = recoveryOf[k];
        if (!rec || compareTuple(item, rec) < 0) candidates.add(k);
      }
    }
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let tie = false;
    const ordered = [...candidates].sort((a, b) => a - b);
    for (let c = 0; c < ordered.length; c++) {
      const k = ordered[c];
      const d = nearestDistance(groupByTime[k], x);
      if (d < bestDistance) { best = k; bestDistance = d; tie = false; }
      else if (d === bestDistance) tie = true;
    }
    if (best < 0 || tie) { unassociated.push(item); continue; }
    (item.role === 'health' ? health : attempts)[best].push(item);
  }

  const stops: StructStop[] = groups.map((g, k) => {
    const shape = { anchors: g, health: health[k].sort(compareTuple), attempts: attempts[k].sort(compareTuple), recovery: recoveryOf[k] };
    return { ...shape, ...classify(shape, identity, policy) };
  });
  return { stops, unassociated: unassociated.sort(compareTuple), context: context.sort(compareTuple) };
}
