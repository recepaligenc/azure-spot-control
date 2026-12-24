import { computeSlo, DEFAULT_SLO_TARGETS, type SloMetricInputs } from './compute-slo';
import type { OrgWorkerLivenessV1 } from '../../../../contracts/src/m11-observability';

// Behavior-named tests (§2 TDD): the pure metric→verdict function. No infra — fixtures only (§3.6/§3.7).

const liveness = (over: Partial<OrgWorkerLivenessV1> = {}): OrgWorkerLivenessV1 => ({
  stalled: false,
  ok: true,
  consecutiveFailures: 0,
  lastRunAt: '2026-06-30T00:00:00Z',
  anchored: true,
  ...over,
});

const inputs = (over: Partial<SloMetricInputs> = {}): SloMetricInputs => ({
  windowDays: 7,
  liveness: liveness(),
  wakeReady: 100,
  wakeFailed: 0,
  wakeBlockedTotal: 0,
  wakeLatencyP95Sec: 30,
  wakeLatencySampleCount: 100,
  evictions: 1,
  runningVmDays: 50,
  ...over,
});

describe('computeSlo — pure metric-vs-target verdicts (the SLO domain)', () => {
  it('returns exactly the four MVP SLO kinds in a stable order', () => {
    const slos = computeSlo(inputs(), DEFAULT_SLO_TARGETS);
    expect(slos.map((s) => s.kind)).toEqual(['reconcile-liveness', 'wake-success', 'wake-latency', 'eviction-rate']);
    for (const s of slos) expect(s.v).toBe(1);
  });

  // reconcile-liveness ────────────────────────────────────────────────────────────────────────
  it('reconcile-liveness is healthy when the loop is anchored, advancing, and error-free', () => {
    const slo = computeSlo(inputs(), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'reconcile-liveness')!;
    expect(slo.verdict).toBe('healthy');
    expect(slo.value).toBe(1);
  });

  it('reconcile-liveness is breaching when the loop is stalled (assessStall true)', () => {
    const slo = computeSlo(inputs({ liveness: liveness({ stalled: true }) }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'reconcile-liveness')!;
    expect(slo.verdict).toBe('breaching');
    expect(slo.value).toBe(0);
  });

  it('reconcile-liveness is degraded when alive but the last pass(es) failed for N consecutive passes', () => {
    const slo = computeSlo(inputs({ liveness: liveness({ ok: false, consecutiveFailures: 3 }) }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'reconcile-liveness')!;
    expect(slo.verdict).toBe('degraded');
  });

  it('reconcile-liveness is unknown before the first pass (boot grace, not a false healthy)', () => {
    const slo = computeSlo(inputs({ liveness: liveness({ anchored: false, lastRunAt: null }) }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'reconcile-liveness')!;
    expect(slo.verdict).toBe('unknown');
    expect(slo.value).toBeNull();
    expect(slo.basis.sufficient).toBe(false);
  });

  // wake-success ──────────────────────────────────────────────────────────────────────────────
  it('wake-success is healthy at/above the target rate (ready / (ready+blocked+failed))', () => {
    const slo = computeSlo(inputs({ wakeReady: 96, wakeBlockedTotal: 3, wakeFailed: 1 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'wake-success')!;
    expect(slo.value).toBeCloseTo(96, 1);
    expect(slo.verdict).toBe('healthy');
  });

  it('wake-success is breaching below the target rate', () => {
    const slo = computeSlo(inputs({ wakeReady: 50, wakeBlockedTotal: 40, wakeFailed: 10 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'wake-success')!;
    expect(slo.value).toBeCloseTo(50, 1);
    expect(slo.verdict).toBe('breaching');
  });

  it('wake-success is unknown when there were zero wakes in the window (no false healthy)', () => {
    const slo = computeSlo(inputs({ wakeReady: 0, wakeBlockedTotal: 0, wakeFailed: 0 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'wake-success')!;
    expect(slo.verdict).toBe('unknown');
    expect(slo.value).toBeNull();
    expect(slo.basis.sampleCount).toBe(0);
  });

  // wake-latency ──────────────────────────────────────────────────────────────────────────────
  it('wake-latency is healthy when p95 is under the target seconds', () => {
    const slo = computeSlo(inputs({ wakeLatencyP95Sec: 45 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'wake-latency')!;
    expect(slo.value).toBe(45);
    expect(slo.verdict).toBe('healthy');
    expect(slo.unit).toBe('seconds');
  });

  it('wake-latency is breaching when p95 exceeds the target seconds', () => {
    const slo = computeSlo(inputs({ wakeLatencyP95Sec: 200 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'wake-latency')!;
    expect(slo.verdict).toBe('breaching');
  });

  it('wake-latency is unknown when there were no READY wakes (p95 null, basis insufficient)', () => {
    const slo = computeSlo(inputs({ wakeLatencyP95Sec: null, wakeLatencySampleCount: 0 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'wake-latency')!;
    expect(slo.verdict).toBe('unknown');
    expect(slo.value).toBeNull();
  });

  // eviction-rate ─────────────────────────────────────────────────────────────────────────────
  it('eviction-rate is healthy when evictions per running-vm-day is within the threshold', () => {
    const slo = computeSlo(inputs({ evictions: 1, runningVmDays: 100 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'eviction-rate')!;
    expect(slo.value).toBeCloseTo(0.01, 3);
    expect(slo.verdict).toBe('healthy');
    expect(slo.unit).toBe('per-running-vm-day');
  });

  it('eviction-rate is breaching above the threshold', () => {
    const slo = computeSlo(inputs({ evictions: 50, runningVmDays: 10 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'eviction-rate')!;
    expect(slo.value).toBeCloseTo(5, 2);
    expect(slo.verdict).toBe('breaching');
  });

  it('eviction-rate is unknown when there is ~no running fleet to normalize against', () => {
    const slo = computeSlo(inputs({ evictions: 0, runningVmDays: 0 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'eviction-rate')!;
    expect(slo.verdict).toBe('unknown');
    expect(slo.value).toBeNull();
  });

  // target config ─────────────────────────────────────────────────────────────────────────────
  it('honors an org-configured target overriding the default', () => {
    // tighten wake-latency to 20s — a 40s p95 (>1.5×) now breaches where the default 90s would be healthy
    const targets = { ...DEFAULT_SLO_TARGETS, 'wake-latency': { ...DEFAULT_SLO_TARGETS['wake-latency'], target: 20 } };
    const slo = computeSlo(inputs({ wakeLatencyP95Sec: 40 }), targets).find((s) => s.kind === 'wake-latency')!;
    expect(slo.target).toBe(20);
    expect(slo.verdict).toBe('breaching');
    // and the default would have been healthy at 40s
    expect(computeSlo(inputs({ wakeLatencyP95Sec: 40 }), DEFAULT_SLO_TARGETS).find((s) => s.kind === 'wake-latency')!.verdict).toBe('healthy');
  });

  it('a disabled SLO target still computes the value but reports the verdict as unknown (not evaluated)', () => {
    const targets = { ...DEFAULT_SLO_TARGETS, 'eviction-rate': { ...DEFAULT_SLO_TARGETS['eviction-rate'], enabled: false } };
    const slo = computeSlo(inputs(), targets).find((s) => s.kind === 'eviction-rate')!;
    expect(slo.verdict).toBe('unknown');
  });

  it('detail strings are org-internal and never contain a raw cross-org identifier', () => {
    for (const s of computeSlo(inputs(), DEFAULT_SLO_TARGETS)) {
      expect(s.detail).not.toMatch(/n[0-9a-f]{24}/); // no spotOrg nonce leaks into a verdict detail (O2)
    }
  });
});

it('does not turn a mirror-derived exposure estimate into a measured eviction rate', () => {
  const row = computeSlo(inputs({ evictions: 7, runningVmDays: 1000, evictionExposureMeasured: false }), DEFAULT_SLO_TARGETS).find(s => s.kind === 'eviction-rate');
  expect(row).toMatchObject({ verdict: 'unknown', value: null, basis: { sufficient: false } });
});
