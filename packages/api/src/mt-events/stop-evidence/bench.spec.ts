/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * The benchmark of design §8: 2,000 items with 2,000 distinct arrival times (the worst case for replay). The runtime
 * and output size are RECORDED, not a pass bar — if a measurement is unacceptable, the bound in the design is lowered;
 * this test is never loosened to fit. Set STOP_EVIDENCE_BENCH_OUT to a file path to keep the measurement.
 */
import { writeFileSync } from 'node:fs';
import { at, group, health, op, start, stop, testPolicy, worker } from './fixtures';
import { deriveStops, isDeriveError, serializeProjection } from './index';
import type { EvidenceItem } from './types';

/** A realistic mix: bursts of stops a few minutes apart, their health items, attempts and later recoveries. */
function realisticMix(count: number): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  let seq = 0;
  for (let burst = 0; items.length < count; burst++) {
    const t = burst * 90; // a stop roughly every 90 minutes
    const add = (make: (key: string, s: number, ingest: number) => EvidenceItem) => {
      if (items.length < count) { seq++; items.push(make(`b${burst}-${seq}`, seq, seq)); } // ingest minute = seq: all distinct
    };
    add((k, s, i) => stop(k, s, t, i));
    add((k, s, i) => worker(k, s, t + 1, i));
    add((k, s, i) => health(k, s, t + 2, i, { reason: burst % 3 === 0 ? 'preempted' : 'Unplanned' }));
    add((k, s, i) => op(k, s, t + 3, i, 'deallocate', 'Failed', 'customer'));
    add((k, s, i) => start(k, s, t + 30, i));
  }
  return items;
}

function measure(label: string, items: EvidenceItem[]) {
  const asOf = at(items.length + 500);
  const t0 = process.hrtime.bigint();
  const r = deriveStops(group(items), testPolicy(), asOf);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (isDeriveError(r)) throw new Error(r.error);
  const bytes = Buffer.byteLength(serializeProjection(r), 'utf8');
  const revisions = r.stops.reduce((n, s) => n + s.revisions.length, 0);
  return { label, items: items.length, distinctArrivalTimes: new Set(items.map((i) => i.ingestedAt)).size, stops: r.stops.length, revisions, ms: Math.round(ms), outputBytes: bytes };
}

describe('stop evidence — benchmark (recorded, not gated)', () => {
  it('2,000 items, 2,000 distinct arrival times: a realistic mix and the many-stops worst case', () => {
    const results = [
      measure('realistic mix (bursts of stop, worker, health, attempt, recovery)', realisticMix(2000)),
      measure('worst case: 2,000 separate one-anchor stops', Array.from({ length: 2000 }, (_, i) => stop(`s${i}`, i + 1, i * 20, i + 1))),
    ];
    for (const r of results) expect(r.distinctArrivalTimes).toBe(2000);
    const record = { recordedAt: new Date().toISOString(), node: process.version, results };
    if (process.env.STOP_EVIDENCE_BENCH_OUT) writeFileSync(process.env.STOP_EVIDENCE_BENCH_OUT, `${JSON.stringify(record, null, 2)}\n`);
    console.log(JSON.stringify(record));
  }, 600_000);
});
