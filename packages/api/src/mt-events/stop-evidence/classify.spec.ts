/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * The classification table (design §5): every row reached by name, then an enumeration over raw evidence checked
 * against an INDEPENDENT reference written from the table — it shows row 16 is unreachable and the reduction from raw
 * fields to the table's predicates is consistent.
 */
import { at, group, health, op, stop, testPolicy, worker } from './fixtures';
import { deriveStops, isDeriveError } from './index';
import { runPipeline } from './pipeline';
import { computeStructure } from './structure';
import type { Caller, EvidenceItem, GroupProjection, HealthFacts, Priority } from './types';

const P = testPolicy(); // 'preempted' confirmed, 'spoteviction' unconfirmed
const only = (items: EvidenceItem[], identity?: Parameters<typeof group>[1]) => {
  const r = deriveStops(group(items, identity), P, at(500));
  if (isDeriveError(r)) throw new Error(r.error);
  return r as GroupProjection;
};
const verdict = (items: EvidenceItem[], identity?: Parameters<typeof group>[1]) => {
  const p = only(items, identity);
  expect(p.stops).toHaveLength(1);
  return [p.stops[0].class, p.stops[0].note ?? null];
};

describe('stop evidence — every row of the table, by name', () => {
  it('row 1: an unresolved incarnation', () => {
    expect(verdict([stop('s', 1, 0, 0)], { status: 'unresolved', reason: 'no interval' })).toEqual(['unresolved', 'identity']);
  });
  it('row 2: any member with ownership mismatch or unknown — but an unassociated item does not count', () => {
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reason: 'preempted' }, { ownership: 'mismatch' })])).toEqual(['unresolved', 'ownership']);
    expect(verdict([stop('s', 1, 0, 0, { ownership: 'unknown' })])).toEqual(['unresolved', 'ownership']);
    expect(verdict([stop('s', 1, 0, 0), health('far', 2, 100, 1, { reason: 'x' }, { ownership: 'mismatch' })])).toEqual(['unexplained', 'no-reason']);
  });
  it('rows 3–5: callers of successful stop operations decide first; a health reason never relabels them', () => {
    const app = op('a', 1, 0, 0, 'deallocate', 'Succeeded', 'app');
    const cust = op('c', 2, 1, 1, 'powerOff', 'Succeeded', 'customer');
    const pre = health('h', 3, 1, 2, { reason: 'preempted' });
    expect(verdict([app, cust, pre])).toEqual(['deallocated', 'mixed-callers']);
    expect(verdict([app, pre])).toEqual(['tool-stopped', null]);
    expect(verdict([op('c', 2, 1, 1, 'powerOff', 'Succeeded', 'customer'), pre])).toEqual(['externally-stopped', null]);
  });
  it('a Failed caller-owned operation is an attempt: it cannot suppress a platform stop', () => {
    expect(verdict([worker('w', 1, 0, 0), op('f', 2, 1, 1, 'deallocate', 'Failed', 'customer'), health('h', 3, 1, 2, { reason: 'preempted' })])).toEqual(['evicted', null]);
  });
  it('row 6: two recognised classes across items, or within one item', () => {
    expect(verdict([stop('s', 1, 0, 0), health('h1', 2, 1, 1, { reason: 'preempted' }), health('h2', 3, 2, 2, { reason: 'maintenance' })])).toEqual(['unexplained', 'conflicting-reasons']);
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reason: 'preempted', reasonType: 'hostfailure' })])).toEqual(['unexplained', 'conflicting-reasons']);
  });
  it('rows 7–10: preemption needs a known spot priority; confirmation decides evicted vs provisional', () => {
    expect(verdict([stop('s', 1, 0, 0, { priority: null }), health('h', 2, 1, 1, { reason: 'preempted' }, { priority: null })])).toEqual(['unexplained', 'priority-unknown']);
    expect(verdict([stop('s', 1, 0, 0, { priority: 'spot' }), health('h', 2, 1, 1, { reason: 'preempted' }, { priority: 'regular' })])).toEqual(['unexplained', 'priority-unknown']); // members disagree
    expect(verdict([stop('s', 1, 0, 0, { priority: 'regular' }), health('h', 2, 1, 1, { reason: 'preempted' }, { priority: 'regular' })])).toEqual(['unexplained', 'not-spot']);
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reason: 'Preempted ' })])).toEqual(['evicted', null]);
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reasonType: 'SpotEviction' })])).toEqual(['evicted-provisional', null]);
    // mixed confirmation across items stays provisional
    expect(verdict([stop('s', 1, 0, 0), health('h1', 2, 1, 1, { reason: 'preempted' }), health('h2', 3, 2, 2, { reason: 'spoteviction' })])).toEqual(['evicted-provisional', null]);
    // and within one item: both fields match, only one confirmed
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reason: 'preempted', reasonType: 'spoteviction' })])).toEqual(['evicted-provisional', null]);
  });
  it('rows 11–12: maintenance and host failure', () => {
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reason: 'redeploy' })])).toEqual(['platform-maintenance', null]);
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reasonType: 'NodeFailure' })])).toEqual(['host-failure', null]);
  });
  it('a recognised field beside an unrecognised one is not a conflict (unknown text carries no information)', () => {
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reason: 'preempted', reasonType: 'Unplanned' })])).toEqual(['evicted', null]);
  });
  it('row 13: only unrecognised text — including a summary alone, which is never matched', () => {
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reasonType: 'Unplanned' })])).toEqual(['unexplained', 'unrecognised-reason']);
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { summary: 'preempted' })])).toEqual(['unexplained', 'unrecognised-reason']);
  });
  it('rows 14–15: no reason — with an operation anchor, or worker anchors only', () => {
    expect(verdict([stop('s', 1, 0, 0), health('h', 2, 1, 1, { reason: '   ' })])).toEqual(['unexplained', 'no-reason']);
    expect(verdict([worker('w', 1, 0, 0)])).toEqual(['interrupted', null]);
  });
});

// --- the enumeration -------------------------------------------------------------------------------------------------

const FIELD_VALUES: (string | null)[] = [null, '  ', 'preempted', 'SpotEviction', 'maintenance', 'HostFailure', 'Unplanned'];
const SUMMARY_VALUES: (string | null)[] = [null, 'VM unavailable'];
const MAINTENANCE = ['platformmaintenance', 'maintenance', 'redeploy', 'repair', 'hostreboot']; // today's sets, event-classify.ts
const HOST_FAILURE = ['hostfailure', 'unexpectedhostfailure', 'nodefailure'];

/** The reference: §5.1–§5.2 transcribed independently of structure.ts. */
function reference(anchor: 'op-absent' | 'op-app' | 'op-customer' | 'worker', items: HealthFacts[], priority: Priority): [string, string | null] {
  if (anchor === 'op-app') return ['tool-stopped', null];
  if (anchor === 'op-customer') return ['externally-stopped', null];
  type F = { c: 'pre' | 'mt' | 'hf' | 'unr' | 'none'; conf?: boolean };
  const field = (t: string | null): F => {
    if (t === null || t.trim() === '') return { c: 'none' };
    const n = t.trim().toLowerCase();
    if (n === 'preempted') return { c: 'pre', conf: true };
    if (n === 'spoteviction') return { c: 'pre', conf: false };
    if (MAINTENANCE.includes(n)) return { c: 'mt' };
    if (HOST_FAILURE.includes(n)) return { c: 'hf' };
    return { c: 'unr' };
  };
  const cls = items.map((h) => {
    const fs = [field(h.reason), field(h.reasonType)];
    const rec = [...new Set(fs.filter((f) => f.c === 'pre' || f.c === 'mt' || f.c === 'hf').map((f) => f.c))];
    if (rec.length === 2) return { c: 'conflicting', conf: false };
    if (rec.length === 1) return { c: rec[0], conf: rec[0] === 'pre' && fs.filter((f) => f.c === 'pre').every((f) => f.conf) };
    const text = [h.reason, h.reasonType, h.summary].some((t) => t !== null && t.trim() !== '');
    return { c: text ? 'unr' : 'none', conf: false };
  });
  const R = new Set(cls.map((x) => x.c).filter((c) => c === 'pre' || c === 'mt' || c === 'hf'));
  if (R.size >= 2 || cls.some((x) => x.c === 'conflicting')) return ['unexplained', 'conflicting-reasons'];
  if (R.has('pre')) {
    if (priority === null) return ['unexplained', 'priority-unknown'];
    if (priority === 'regular') return ['unexplained', 'not-spot'];
    return cls.filter((x) => x.c === 'pre').every((x) => x.conf) ? ['evicted', null] : ['evicted-provisional', null];
  }
  if (R.has('mt')) return ['platform-maintenance', null];
  if (R.has('hf')) return ['host-failure', null];
  if (cls.some((x) => x.c === 'unr')) return ['unexplained', 'unrecognised-reason'];
  return anchor === 'worker' ? ['interrupted', null] : ['unexplained', 'no-reason'];
}

describe('stop evidence — enumeration over raw evidence (row 16 unreachable, reduction consistent)', () => {
  it('every combination of fields, summaries, 0–2 health items, anchor kinds and priorities matches the reference', () => {
    const facts: HealthFacts[] = [];
    for (const reason of FIELD_VALUES) for (const reasonType of FIELD_VALUES) for (const summary of SUMMARY_VALUES) facts.push({ reason, reasonType, summary });
    const healthSets: HealthFacts[][] = [[], ...facts.map((f) => [f])];
    for (const a of facts) for (const b of facts) healthSets.push([a, b]);
    const anchors: { kind: 'op-absent' | 'op-app' | 'op-customer' | 'worker'; caller?: Caller }[] = [
      { kind: 'op-absent', caller: 'absent' }, { kind: 'op-app', caller: 'app' }, { kind: 'op-customer', caller: 'customer' }, { kind: 'worker' },
    ];
    let checked = 0;
    let fallbacks = 0;
    for (const anchor of anchors) {
      for (const priority of ['spot', 'regular', null] as Priority[]) {
        for (const hs of healthSets) {
          const items: EvidenceItem[] = [
            anchor.kind === 'worker' ? worker('a', 1, 0, 0, 'running->down', { priority }) : op('a', 1, 0, 0, 'deallocate', 'Succeeded', anchor.caller!, { priority }),
            ...hs.map((h, i) => health(`h${i}`, i + 2, 1 + i, 1 + i, h, { priority })),
          ];
          const piped = runPipeline(group(items), P, at(500));
          if (!piped.ok) throw new Error(piped.error.error);
          const s = computeStructure(piped.arrived, piped.identity, piped.policy).stops;
          expect(s).toHaveLength(1);
          const got: [string, string | null] = [s[0].stopClass, s[0].note ?? null];
          if (got[1] === 'fallback') fallbacks++;
          const want = reference(anchor.kind, hs, priority);
          if (got[0] !== want[0] || got[1] !== want[1]) throw new Error(`mismatch for ${JSON.stringify({ anchor, priority, hs })}: got ${got} want ${want}`);
          checked++;
        }
      }
    }
    expect(fallbacks).toBe(0);
    expect(checked).toBe(4 * 3 * (1 + 98 + 98 * 98));
  }, 300_000);
});
