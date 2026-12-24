/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * The processing timeline (design §6): one arrival event per used item (ascending ingestSeq, at its ingestedAt) and
 * the timers the replay schedules itself. At one instant, arrivals come before timers. After every arrival the
 * structure is recomputed from the whole arrived set (structure.ts); this file adds what depends on ARRIVAL —
 * keys and lineage (§4.5), finality and finalization points (§6), and the revision history.
 *
 * A stop's predecessors are the stops of the previous projection's LIVE anchor partition that share an anchor with
 * it; retired keys are never predecessors (design approval notes, round-10 clarification).
 */
import { compareStrings, toIso } from './canonical';
import type { NormItem, NormPolicy } from './pipeline';
import { compareTuple, computeStructure, type Structure, type StructStop } from './structure';
import type { GroupIdentity, StopRevision, StopSnapshot } from './types';

interface KeyRecord {
  key: string;
  /** ingestSeq of the anchor whose evidenceKey is this key — the one identity comparator (§4.5). */
  keySeq: number;
  live: boolean;
  state: 'provisional' | 'final';
  pointMs?: number;
  timerMs?: number;
  mergedInto?: string;
  splitFrom?: string;
  stop?: StructStop; // current stop while live
  lastSnapshot?: StopSnapshot;
  lastSnapshotJson?: string;
  revisions: StopRevision[];
}

type Transition =
  | { type: 'birth' }
  | { type: 'continuation'; pred: string }
  | { type: 'merge'; preds: string[] }
  | { type: 'split'; pred: string };

export interface ReplayResult {
  records: KeyRecord[];
  structure: Structure;
}

/** Removes undefined-valued keys, so an absent optional field is really absent (types.ts: "absent, never null"). */
function compact<T extends object>(obj: T): T {
  const keys = Object.keys(obj) as (keyof T)[];
  for (let i = 0; i < keys.length; i++) if (obj[keys[i]] === undefined) delete obj[keys[i]];
  return obj;
}

function minSeqAnchor(stop: StructStop): NormItem {
  return stop.anchors.reduce((best, a) => (a.ingestSeq < best.ingestSeq ? a : best));
}

/** What "the arrival changed the stop" compares (§6): membership, recovery, class, note and priority. */
function stopSignature(stop: StructStop): string {
  return JSON.stringify([
    stop.anchors.map((a) => a.evidenceKey), stop.health.map((h) => h.evidenceKey), stop.attempts.map((a) => a.evidenceKey),
    stop.recovery?.evidenceKey ?? null, stop.stopClass, stop.note ?? null, stop.priority,
  ]);
}

function computedF(stop: StructStop, policy: NormPolicy): number {
  const last = stop.anchors[stop.anchors.length - 1];
  return last.occurredMs + policy.healthAfterMs + policy.latenessMs;
}

export function replay(arrived: NormItem[], identity: GroupIdentity, policy: NormPolicy, asOfMs: number): ReplayResult {
  const records = new Map<string, KeyRecord>();
  let structure: Structure = { stops: [], unassociated: [], context: [] };
  const soFar: NormItem[] = [];

  const liveRecords = () => [...records.values()].filter((r) => r.live);

  const mergedFromMap = (): Map<string, string[]> => {
    const map = new Map<string, KeyRecord[]>();
    records.forEach((r) => {
      if (r.live || r.mergedInto === undefined) return;
      const list = map.get(r.mergedInto);
      if (list) list.push(r);
      else map.set(r.mergedInto, [r]);
    });
    const out = new Map<string, string[]>();
    map.forEach((list, k) => { out.set(k, list.sort((a, b) => a.keySeq - b.keySeq).map((r) => r.key)); });
    return out;
  };

  const snapshotOf = (rec: KeyRecord, mergedFromOf: Map<string, string[]>): StopSnapshot => {
    if (!rec.live) {
      // A retired key keeps its last live snapshot, marked retired (approval note 5).
      const base = rec.lastSnapshot!;
      const { nextTimerAt: _drop, ...rest } = base;
      void _drop;
      return compact({ ...rest, retired: true, mergedInto: rec.mergedInto, mergedFrom: [] });
    }
    const s = rec.stop!;
    const mergedFrom = mergedFromOf.get(rec.key) ?? [];
    return compact({
      episodeKey: rec.key,
      state: rec.state,
      class: s.stopClass,
      note: s.note,
      priority: s.priority,
      members: compact({
        anchors: s.anchors.map((a) => a.evidenceKey),
        health: s.health.map((h) => h.evidenceKey),
        attempts: s.attempts.map((a) => a.evidenceKey),
        recovery: s.recovery?.evidenceKey,
      }),
      firstAnchorAt: toIso(s.anchors[0].occurredMs),
      lastAnchorAt: toIso(s.anchors[s.anchors.length - 1].occurredMs),
      recoveredAt: s.recovery ? toIso(s.recovery.occurredMs) : undefined,
      finalizationPoint: rec.state === 'final' && rec.pointMs !== undefined ? toIso(rec.pointMs) : undefined,
      nextTimerAt: rec.state === 'provisional' && rec.timerMs !== undefined ? toIso(rec.timerMs) : undefined,
      mergedFrom,
      splitFrom: rec.splitFrom,
      retired: false,
    });
  };

  const recordRevisions = (atMs: number, cause: 'arrival' | 'timer', byIngestSeq?: number, only?: KeyRecord[]) => {
    const targets = (only ?? [...records.values()]).slice().sort((a, b) => compareStrings(a.key, b.key));
    const mergedFromOf = mergedFromMap();
    for (let i = 0; i < targets.length; i++) {
      const rec = targets[i];
      const snap = snapshotOf(rec, mergedFromOf);
      // Comparison only: snapshots are built with a fixed field order, so native JSON is deterministic here.
      // The output itself is serialized canonically (index.ts).
      const json = JSON.stringify(snap);
      if (json === rec.lastSnapshotJson) continue;
      rec.revisions.push({ seq: rec.revisions.length + 1, at: toIso(atMs), cause, byIngestSeq, snapshot: snap });
      rec.lastSnapshotJson = json;
      if (rec.live) rec.lastSnapshot = snap;
    }
  };

  /** Timers fire in (time, key) order; a timer finalizes a stop still provisional with that F (rule 2). */
  const fireTimers = (inclusiveLimitMs: number, strict: boolean) => {
    for (;;) {
      const due = liveRecords()
        .filter((r) => r.state === 'provisional' && r.timerMs !== undefined && (strict ? r.timerMs < inclusiveLimitMs : r.timerMs <= inclusiveLimitMs))
        .sort((a, b) => a.timerMs! - b.timerMs! || compareStrings(a.key, b.key));
      if (due.length === 0) return;
      const rec = due[0];
      const at = rec.timerMs!;
      rec.state = 'final';
      rec.pointMs = at;
      rec.timerMs = undefined;
      recordRevisions(at, 'timer', undefined, [rec]);
    }
  };

  for (let n = 0; n < arrived.length; n++) {
    const item = arrived[n];
    const t = item.ingestedMs;
    fireTimers(t, true);
    soFar.push(item);
    structure = computeStructure(soFar, identity, policy);

    // Predecessors: live keys of the previous projection sharing an anchor (by evidence key).
    const prevLive = liveRecords();
    const anchorToPrev = new Map<string, string>();
    prevLive.forEach((rec) => rec.stop!.anchors.forEach((a) => anchorToPrev.set(a.evidenceKey, rec.key)));
    const prevState = new Map(prevLive.map((r) => [r.key, { state: r.state, pointMs: r.pointMs, timerMs: r.timerMs, signature: stopSignature(r.stop!) }]));

    const planned = structure.stops.map((stop) => {
      const preds = [...new Set(stop.anchors.map((a) => anchorToPrev.get(a.evidenceKey)).filter((k): k is string => k !== undefined))];
      const keyAnchor = minSeqAnchor(stop);
      return { stop, preds, key: keyAnchor.evidenceKey, keySeq: keyAnchor.ingestSeq };
    });
    const childrenOf = new Map<string, number>();
    planned.forEach((p) => p.preds.forEach((k) => childrenOf.set(k, (childrenOf.get(k) ?? 0) + 1)));
    const transitionOf = (preds: string[]): Transition => {
      if (preds.length === 0) return { type: 'birth' };
      if (preds.length >= 2) return { type: 'merge', preds };
      return (childrenOf.get(preds[0]) ?? 0) >= 2 ? { type: 'split', pred: preds[0] } : { type: 'continuation', pred: preds[0] };
    };

    // Retire every previously live key that no longer names a stop (the losers of a merge).
    const newKeys = new Set(planned.map((p) => p.key));
    prevLive.forEach((rec) => {
      if (!newKeys.has(rec.key)) { rec.live = false; rec.timerMs = undefined; rec.stop = undefined; }
    });

    for (let q = 0; q < planned.length; q++) {
      const p = planned[q];
      const tr = transitionOf(p.preds);
      const F = computedF(p.stop, policy);
      let rec = records.get(p.key);
      const returning = rec !== undefined && !rec.live && !prevState.has(p.key);
      const previousOwnPoint = rec?.pointMs;
      if (!rec) {
        // every field own (undefined where absent): no read can fall through to Object.prototype (code review C3-1)
        rec = {
          key: p.key, keySeq: p.keySeq, live: true, state: 'provisional', pointMs: undefined, timerMs: undefined,
          mergedInto: undefined, splitFrom: undefined, stop: undefined, lastSnapshot: undefined, lastSnapshotJson: undefined,
          revisions: [],
        };
        records.set(p.key, rec);
      }
      rec.live = true;
      rec.stop = p.stop;
      rec.mergedInto = undefined;

      const provisionalOrNow = () => {
        // rule 3: a provisional continuation or split part whose F is already past becomes final now
        if (F <= t) { rec!.state = 'final'; rec!.pointMs = t; rec!.timerMs = undefined; }
        else { rec!.state = 'provisional'; rec!.pointMs = undefined; rec!.timerMs = F; }
      };

      if (tr.type === 'birth') {
        // rule 1 (no predecessor): born final at t when t ≥ F, else provisional with a timer at F
        if (t >= F) { rec.state = 'final'; rec.pointMs = t; rec.timerMs = undefined; }
        else { rec.state = 'provisional'; rec.pointMs = undefined; rec.timerMs = F; }
      } else if (tr.type === 'continuation') {
        const prev = prevState.get(tr.pred)!;
        if (prev.state === 'final') { rec.state = 'final'; rec.pointMs = prev.pointMs; rec.timerMs = undefined; }
        else if (prev.signature === stopSignature(p.stop)) {
          // §6: only an arrival that CHANGES the stop recomputes F. An unrelated arrival (context, another stop's
          // evidence) leaves state and timer alone — its timer at this instant still fires after the arrivals
          // (code review C1-2: a context item arriving at F used to finalize the stop early).
          rec.state = 'provisional'; rec.pointMs = undefined; rec.timerMs = prev.timerMs;
        } else provisionalOrNow();
      } else if (tr.type === 'merge') {
        // rule 4: the earliest point among final joined stops; all provisional → provisional with F recomputed
        const finals = tr.preds.map((k) => prevState.get(k)!).filter((s) => s.state === 'final');
        if (finals.length > 0) {
          rec.state = 'final';
          rec.pointMs = Math.min(...finals.map((s) => s.pointMs!));
          rec.timerMs = undefined;
        } else {
          // Approval note 7. A merged F equal to now is unreachable: stops are separated by more than mergeGap (a
          // recovery cannot sit between two anchors of one instant), so the merged F is the LATER stop's F, which is
          // after the earlier stop's F ≥ now. The branch keeps the literal rule regardless (code review C1-4).
          rec.state = 'provisional'; rec.pointMs = undefined; rec.timerMs = F;
        }
      } else {
        // rules 5–6: a split part
        const parent = prevState.get(tr.pred)!;
        if (p.key !== tr.pred) rec.splitFrom = tr.pred;
        if (parent.state === 'final') {
          rec.state = 'final';
          rec.timerMs = undefined;
          if (p.key === tr.pred) rec.pointMs = parent.pointMs;
          else if (returning && previousOwnPoint !== undefined) rec.pointMs = previousOwnPoint;
          else rec.pointMs = parent.pointMs;
        } else {
          provisionalOrNow();
        }
      }
    }

    // Absorbers (§4.5): every retired key's absorber is the live stop containing its anchor, recomputed now.
    const stopKeyOfAnchor = new Map<string, string>();
    planned.forEach((p) => p.stop.anchors.forEach((a) => stopKeyOfAnchor.set(a.evidenceKey, p.key)));
    records.forEach((rec) => {
      if (!rec.live) rec.mergedInto = stopKeyOfAnchor.get(rec.key);
    });

    recordRevisions(t, 'arrival', item.ingestSeq);
  }
  fireTimers(asOfMs, false);

  const ordered = [...records.values()];
  return { records: ordered, structure };
}

/** Sorts projected stops by (firstAnchorAt, episodeKey) — §7. */
export function compareSnapshots(a: StopSnapshot, b: StopSnapshot): number {
  return compareStrings(a.firstAnchorAt, b.firstAnchorAt) || compareStrings(a.episodeKey, b.episodeKey);
}

export { compareTuple };
