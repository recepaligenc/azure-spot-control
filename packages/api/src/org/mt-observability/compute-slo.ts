/**
 * PURE SLO domain (§3.6 — zero I/O, fixtures only). Compares the four MVP metrics to their targets to yield a
 * tri-state verdict + a BASIS (so a verdict is never asserted on a thin/absent basis — `unknown`, never a false
 * `healthy`, mirroring the finance "refuse a confident verdict" rule, DOMAIN §3). Time is never read here; the
 * caller injects the already-derived metric inputs (the reconcile-liveness verdict is pre-computed by the pure
 * `assessStall` seam upstream — design §4.1). Trivially unit-testable + reproducible offline (§3.7).
 */
import type {
  OrgWorkerLivenessV1,
  SloKind,
  SloTargetV1,
  SloUnit,
  SloV1,
  SloVerdict,
} from '../../../../contracts/src/m11-observability';

/** The already-derived metric inputs the SLO verdicts read — all org-internal numbers, no cloud, no clock. */
export interface SloMetricInputs {
  windowDays: number;
  liveness: OrgWorkerLivenessV1; // the pre-computed per-org reconcile-liveness (the assessStall result + ok streak)
  wakeReady: number;
  wakeFailed: number;
  wakeBlockedTotal: number; // Σ of the four block classes (kept distinct in the snapshot; summed only for the rate)
  wakeLatencyP95Sec: number | null; // null = no READY wakes in window → basis insufficient
  wakeLatencySampleCount: number; // number of READY wakes the p95 was computed from
  evictions: number;
  runningVmDays: number; // the eviction-rate normalization denominator
  evictionExposureMeasured?: boolean;
}

/** The number of consecutive failing passes before reconcile-liveness reads 'degraded' (alive but failing). */
const RECONCILE_DEGRADED_STREAK = 2;
/** The minimum wakes in a window for wake-success / wake-latency to have a sufficient basis. */
const MIN_WAKE_SAMPLES = 1;
/** The minimum running-VM-days for eviction-rate to have a fleet to normalize against. */
const MIN_RUNNING_VM_DAYS = 1;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The MVP defaults so an org with no config still gets verdicts (org-admin can override per kind, §2). */
export const DEFAULT_SLO_TARGETS: Record<SloKind, SloTargetV1> = {
  'reconcile-liveness': { v: 1, kind: 'reconcile-liveness', target: 1, enabled: true, unit: 'bool', updatedAt: '1970-01-01T00:00:00.000Z' },
  'wake-success': { v: 1, kind: 'wake-success', target: 95, enabled: true, unit: 'pct', updatedAt: '1970-01-01T00:00:00.000Z' },
  'wake-latency': { v: 1, kind: 'wake-latency', target: 90, enabled: true, unit: 'seconds', updatedAt: '1970-01-01T00:00:00.000Z' },
  'eviction-rate': { v: 1, kind: 'eviction-rate', target: 0.5, enabled: true, unit: 'per-running-vm-day', updatedAt: '1970-01-01T00:00:00.000Z' },
};

const UNIT: Record<SloKind, SloUnit> = {
  'reconcile-liveness': 'bool',
  'wake-success': 'pct',
  'wake-latency': 'seconds',
  'eviction-rate': 'per-running-vm-day',
};

function slo(
  kind: SloKind,
  verdict: SloVerdict,
  value: number | null,
  target: number,
  basis: { windowDays: number; sampleCount: number; sufficient: boolean },
  detail: string,
): SloV1 {
  return { v: 1, kind, verdict, value, target, unit: UNIT[kind], basis, detail };
}

function reconcileLiveness(inp: SloMetricInputs, target: SloTargetV1): SloV1 {
  const wd = inp.windowDays;
  const l = inp.liveness;
  if (!l.anchored) {
    return slo('reconcile-liveness', 'unknown', null, target.target, { windowDays: wd, sampleCount: 0, sufficient: false }, 'no reconcile pass observed yet (boot grace)');
  }
  const basis = { windowDays: wd, sampleCount: 1, sufficient: true };
  if (!target.enabled) return slo('reconcile-liveness', 'unknown', null, target.target, basis, 'SLO disabled');
  if (l.stalled) return slo('reconcile-liveness', 'breaching', 0, target.target, basis, 'the control loop has not advanced in ~3 intervals (stalled)');
  if (!l.ok && l.consecutiveFailures >= RECONCILE_DEGRADED_STREAK) {
    return slo('reconcile-liveness', 'degraded', 1, target.target, basis, `the loop is advancing but the last ${l.consecutiveFailures} passes had account errors`);
  }
  return slo('reconcile-liveness', 'healthy', 1, target.target, basis, 'the control loop is advancing and error-free');
}

function wakeSuccess(inp: SloMetricInputs, target: SloTargetV1): SloV1 {
  const denom = inp.wakeReady + inp.wakeBlockedTotal + inp.wakeFailed;
  const wd = inp.windowDays;
  if (denom < MIN_WAKE_SAMPLES) {
    return slo('wake-success', 'unknown', null, target.target, { windowDays: wd, sampleCount: denom, sufficient: false }, 'no wakes in the window — basis insufficient');
  }
  const pct = round2((inp.wakeReady / denom) * 100);
  const basis = { windowDays: wd, sampleCount: denom, sufficient: true };
  if (!target.enabled) return slo('wake-success', 'unknown', pct, target.target, basis, 'SLO disabled');
  return slo('wake-success', verdictForAtLeast(pct, target.target), pct, target.target, basis, `${inp.wakeReady}/${denom} wakes reached ready`);
}

function wakeLatency(inp: SloMetricInputs, target: SloTargetV1): SloV1 {
  const wd = inp.windowDays;
  if (inp.wakeLatencyP95Sec == null || inp.wakeLatencySampleCount < MIN_WAKE_SAMPLES) {
    return slo('wake-latency', 'unknown', null, target.target, { windowDays: wd, sampleCount: inp.wakeLatencySampleCount, sufficient: false }, 'no ready wakes to measure cold-start latency');
  }
  const basis = { windowDays: wd, sampleCount: inp.wakeLatencySampleCount, sufficient: true };
  if (!target.enabled) return slo('wake-latency', 'unknown', inp.wakeLatencyP95Sec, target.target, basis, 'SLO disabled');
  return slo('wake-latency', verdictForAtMost(inp.wakeLatencyP95Sec, target.target), inp.wakeLatencyP95Sec, target.target, basis, `p95 cold-start ${inp.wakeLatencyP95Sec}s`);
}

function evictionRate(inp: SloMetricInputs, target: SloTargetV1): SloV1 {
  if (inp.evictionExposureMeasured === false) return slo('eviction-rate', 'unknown', null, target.target,
    { windowDays: inp.windowDays, sampleCount: 0, sufficient: false }, 'measured running exposure is unavailable; confirmed event counts do not establish an eviction rate');
  const wd = inp.windowDays;
  if (inp.runningVmDays < MIN_RUNNING_VM_DAYS) {
    return slo('eviction-rate', 'unknown', null, target.target, { windowDays: wd, sampleCount: 0, sufficient: false }, 'no running fleet to normalize the eviction rate against');
  }
  const rate = round2(inp.evictions / inp.runningVmDays);
  const basis = { windowDays: wd, sampleCount: Math.round(inp.runningVmDays), sufficient: true };
  if (!target.enabled) return slo('eviction-rate', 'unknown', rate, target.target, basis, 'SLO disabled');
  return slo('eviction-rate', verdictForAtMost(rate, target.target), rate, target.target, basis, `${inp.evictions} evictions over ${round2(inp.runningVmDays)} running-VM-days`);
}

/** A higher-is-better metric: healthy at/above target, degraded within 5% below, breaching further below. */
function verdictForAtLeast(value: number, target: number): SloVerdict {
  if (value >= target) return 'healthy';
  if (value >= target - 5) return 'degraded';
  return 'breaching';
}

/** A lower-is-better metric: healthy at/below target, degraded within 50% above, breaching further above. */
function verdictForAtMost(value: number, target: number): SloVerdict {
  if (value <= target) return 'healthy';
  if (value <= target * 1.5) return 'degraded';
  return 'breaching';
}

/** The pure entry point: produce the four SLO verdicts in a stable order from the metric inputs + targets. */
export function computeSlo(inp: SloMetricInputs, targets: Record<SloKind, SloTargetV1>): SloV1[] {
  return [
    reconcileLiveness(inp, targets['reconcile-liveness']),
    wakeSuccess(inp, targets['wake-success']),
    wakeLatency(inp, targets['wake-latency']),
    evictionRate(inp, targets['eviction-rate']),
  ];
}
