/**
 * PURE metrics aggregation (§3.6 — zero I/O). Audit counts + `power-failed` detail + wake timing facts + the VM
 * mirror gauges → a MetricsSnapshotV1 with every spot class kept DISTINCT (DOMAIN §4 anti-collapse). The
 * source-of-truth per class is EXPLICIT (design §4.1): evictions/recoveries/capacity/quota/external-resize are
 * distinct AUDIT actions; price-too-low / sku-region are derived from `power-failed` detail (the worker does NOT
 * emit a *-blocked audit action for those two); the point-in-time block gauges come from the mirror's
 * lastStartError. Wake latency EXCLUDES non-ready wakes (a blocked/failed wake never reached ready). Time is
 * never read here — the caller injects the window + facts (reproducible offline, §3.7).
 */
import type { MetricsSnapshotV1 } from '../../../../contracts/src/m11-observability';
import type { SpotBlockClass } from '../../../../contracts/src/m6-activator';

/** A single wake fact (from o_<org>_wake_intents via the M6 read seam) reduced to what the metrics need. */
export interface WakeFact {
  state: string; // WakeState — 'ready' | 'blocked' | 'failed' | …
  blockClass: SpotBlockClass | null;
  requestedAt: Date;
  readyAt: Date | null; // the terminal ready timestamp — null unless state === 'ready'
}

/** A VM mirror row reduced to the point-in-time gauge inputs (the model truth). */
export interface MirrorGaugeRow {
  powerState: string;
  lastStartError: string | null; // 'capacity' | 'quota' | 'spot_price_too_low' | 'sku_region_unavailable' | null
  quarantinedAt: Date | null;
  evictedAt: Date | null;
  /** Azure accepted the last start and the box is not yet observed running (`isStartPending`): its recorded class is a PRIOR failure, not a live block. */
  startPending?: boolean;
}

export interface MetricsInputs {
  windowDays: number;
  since: string;
  correlationId: string;
  auditCounts: Record<string, number>; // countByActionSince over the org's audit collection
  powerFailedDetails: string[]; // the `detail` of each `power-failed` audit row in the window (e.g. 'start:spot_price_too_low')
  wakeFacts: WakeFact[];
  mirror: MirrorGaugeRow[];
  runningVmDays: number; // the eviction-rate denominator basis (running-VM-days over the window)
}

const ZERO_BLOCKS = (): Record<SpotBlockClass, number> => ({ capacity: 0, quota: 0, spot_price_too_low: 0, sku_region_unavailable: 0 });
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pure nearest-rank percentile over a numeric series — null on empty (basis insufficient, never a fake 0). */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[idx];
}

/** True iff the detail string carries the given block class (e.g. 'start:spot_price_too_low'). */
function detailHasClass(detail: string, cls: SpotBlockClass): boolean {
  return detail.endsWith(`:${cls}`) || detail === cls;
}

export function summarizeMetrics(inp: MetricsInputs): MetricsSnapshotV1 {
  const n = (action: string): number => inp.auditCounts[action] ?? 0;

  // price-too-low / sku-region: derived from power-failed detail (NOT a *-blocked audit action — design §4.1)
  let priceTooLowEvents = 0;
  let skuRegionEvents = 0;
  for (const d of inp.powerFailedDetails) {
    if (detailHasClass(d, 'spot_price_too_low')) priceTooLowEvents += 1;
    else if (detailHasClass(d, 'sku_region_unavailable')) skuRegionEvents += 1;
  }

  // wake metrics — classes kept DISTINCT; latency from READY wakes only
  const wakeBlocked = ZERO_BLOCKS();
  let wakeReady = 0;
  let wakeFailed = 0;
  const latencies: number[] = [];
  for (const w of inp.wakeFacts) {
    if (w.state === 'ready') {
      wakeReady += 1;
      if (w.readyAt) latencies.push((w.readyAt.getTime() - w.requestedAt.getTime()) / 1000);
    } else if (w.state === 'failed') {
      wakeFailed += 1;
    } else if (w.state === 'blocked' && w.blockClass) {
      wakeBlocked[w.blockClass] += 1;
    }
  }

  // point-in-time gauges from the mirror — a quarantined VM's stale failure state is EXCLUDED (parity with the feed)
  const vmsBlockedNow = ZERO_BLOCKS();
  let vmsRunning = 0;
  let vmsStopped = 0;
  let vmsQuarantinedNow = 0;
  let vmsEvictedNow = 0;
  for (const r of inp.mirror) {
    // A row that left management keeps its last powerState: it is counted as quarantined, never as running or stopped.
    if (r.quarantinedAt) vmsQuarantinedNow += 1;
    else if (r.powerState === 'running') vmsRunning += 1;
    else vmsStopped += 1;
    if (r.evictedAt) vmsEvictedNow += 1;
    if (!r.quarantinedAt && !r.startPending && r.lastStartError && isBlockClass(r.lastStartError)) vmsBlockedNow[r.lastStartError] += 1;
  }

  return {
    v: 1,
    windowDays: inp.windowDays,
    since: inp.since,
    correlationId: inp.correlationId,
    evictions: n('evicted'),
    recoveries: n('recovered'),
    capacityBlocks: n('capacity-blocked'),
    quotaBlocks: n('quota-blocked'),
    priceTooLowEvents,
    skuRegionEvents,
    externalResizes: n('external-resize'),
    wakeRequested: inp.wakeFacts.length,
    wakeReady,
    wakeFailed,
    wakeBlocked,
    wakeLatencyP50Sec: round2OrNull(percentile(latencies, 50)),
    wakeLatencyP95Sec: round2OrNull(percentile(latencies, 95)),
    vmsRunning,
    vmsStopped,
    vmsBlockedNow,
    vmsQuarantinedNow,
    vmsEvictedNow,
    runningVmDays: inp.runningVmDays,
  };
}

function isBlockClass(s: string): s is SpotBlockClass {
  return s === 'capacity' || s === 'quota' || s === 'spot_price_too_low' || s === 'sku_region_unavailable';
}
function round2OrNull(n: number | null): number | null {
  return n == null ? null : round2(n);
}
