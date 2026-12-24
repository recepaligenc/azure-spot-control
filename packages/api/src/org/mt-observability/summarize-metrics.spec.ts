import { summarizeMetrics, percentile, type MetricsInputs, type WakeFact, type MirrorGaugeRow } from './summarize-metrics';

// Behavior-named tests (§2 TDD): the pure audit-counts + mirror-gauges + wake-timing → snapshot aggregation.
// Keeps every spot class DISTINCT (DOMAIN §4 anti-collapse); latency EXCLUDES non-ready wakes (§4.1).

const baseInputs = (over: Partial<MetricsInputs> = {}): MetricsInputs => ({
  windowDays: 7,
  since: '2026-06-23T00:00:00Z',
  correlationId: 'cid-test',
  auditCounts: {},
  powerFailedDetails: [],
  wakeFacts: [],
  mirror: [],
  runningVmDays: 0,
  ...over,
});

const wake = (over: Partial<WakeFact> = {}): WakeFact => ({
  state: 'ready',
  blockClass: null,
  requestedAt: new Date('2026-06-29T00:00:00Z'),
  readyAt: new Date('2026-06-29T00:00:30Z'),
  ...over,
});

const row = (over: Partial<MirrorGaugeRow> = {}): MirrorGaugeRow => ({
  powerState: 'running',
  lastStartError: null,
  quarantinedAt: null,
  evictedAt: null,
  ...over,
});

describe('summarizeMetrics — pure snapshot aggregation', () => {
  it('sources window counts from the DISTINCT audit actions (eviction/recovery/capacity/quota/external-resize)', () => {
    const snap = summarizeMetrics(baseInputs({
      auditCounts: { evicted: 4, recovered: 2, 'capacity-blocked': 3, 'quota-blocked': 1, 'external-resize': 5 },
    }));
    expect(snap.evictions).toBe(4);
    expect(snap.recoveries).toBe(2);
    expect(snap.capacityBlocks).toBe(3);
    expect(snap.quotaBlocks).toBe(1);
    expect(snap.externalResizes).toBe(5);
  });

  it('sources price-too-low / sku-region events from power-failed detail, NOT a *-blocked audit action', () => {
    // the worker records these as `power-failed` rows with the class in detail (mt-reconcile recordStartFailure)
    const snap = summarizeMetrics(baseInputs({
      powerFailedDetails: ['start:spot_price_too_low', 'start:sku_region_unavailable', 'start:spot_price_too_low', 'start:capacity'],
    }));
    expect(snap.priceTooLowEvents).toBe(2);
    expect(snap.skuRegionEvents).toBe(1);
    // capacity in a power-failed detail is NOT double-counted here (it has its own capacity-blocked audit action)
    expect(snap.capacityBlocks).toBe(0); // no capacity-blocked audit action supplied
  });

  it('keeps wake-success classes DISTINCT and excludes non-ready wakes from latency', () => {
    const snap = summarizeMetrics(baseInputs({
      wakeFacts: [
        wake({ state: 'ready', requestedAt: new Date('2026-06-29T00:00:00Z'), readyAt: new Date('2026-06-29T00:00:20Z') }),
        wake({ state: 'ready', requestedAt: new Date('2026-06-29T00:00:00Z'), readyAt: new Date('2026-06-29T00:00:40Z') }),
        wake({ state: 'blocked', blockClass: 'capacity', readyAt: null }),
        wake({ state: 'blocked', blockClass: 'quota', readyAt: null }),
        wake({ state: 'failed', blockClass: null, readyAt: null }),
      ],
    }));
    expect(snap.wakeRequested).toBe(5);
    expect(snap.wakeReady).toBe(2);
    expect(snap.wakeFailed).toBe(1);
    expect(snap.wakeBlocked).toEqual({ capacity: 1, quota: 1, spot_price_too_low: 0, sku_region_unavailable: 0 });
    // latency from the 2 READY wakes only (20s, 40s) — the blocked/failed are excluded
    expect(snap.wakeLatencyP50Sec).toBe(20);
    expect(snap.wakeLatencyP95Sec).toBe(40);
  });

  it('reports null wake-latency percentiles when there are no ready wakes (basis insufficient, never a fake 0)', () => {
    const snap = summarizeMetrics(baseInputs({ wakeFacts: [wake({ state: 'blocked', blockClass: 'capacity', readyAt: null })] }));
    expect(snap.wakeLatencyP50Sec).toBeNull();
    expect(snap.wakeLatencyP95Sec).toBeNull();
    expect(snap.wakeReady).toBe(0);
  });

  it('computes point-in-time gauges from the mirror, keeping all four block classes distinct', () => {
    const snap = summarizeMetrics(baseInputs({
      mirror: [
        row({ powerState: 'running' }),
        row({ powerState: 'deallocated' }),
        row({ powerState: 'deallocated', lastStartError: 'capacity' }),
        row({ powerState: 'deallocated', lastStartError: 'quota' }),
        row({ powerState: 'deallocated', lastStartError: 'spot_price_too_low' }),
        row({ powerState: 'deallocated', lastStartError: 'sku_region_unavailable' }),
        row({ quarantinedAt: new Date(), powerState: 'deallocated' }),
        row({ evictedAt: new Date(), powerState: 'deallocated' }),
      ],
    }));
    expect(snap.vmsRunning).toBe(1);
    expect(snap.vmsBlockedNow).toEqual({ capacity: 1, quota: 1, spot_price_too_low: 1, sku_region_unavailable: 1 });
    expect(snap.vmsQuarantinedNow).toBe(1);
    expect(snap.vmsEvictedNow).toBe(1);
  });

  it('a quarantined VM does NOT count toward the current block gauge (stale failure state excluded)', () => {
    const snap = summarizeMetrics(baseInputs({
      mirror: [row({ lastStartError: 'capacity', quarantinedAt: new Date(), powerState: 'deallocated' })],
    }));
    expect(snap.vmsBlockedNow.capacity).toBe(0);
  });

  it('a VM whose accepted start is still pending does NOT count toward the current block gauge (prior failure, not a live block)', () => {
    const snap = summarizeMetrics(baseInputs({
      mirror: [row({ lastStartError: 'capacity', startPending: true, powerState: 'deallocated' }), row({ lastStartError: 'quota', startPending: false, powerState: 'deallocated' })],
    }));
    expect(snap.vmsBlockedNow.capacity).toBe(0);
    expect(snap.vmsBlockedNow.quota).toBe(1); // the control: the flag is the only difference
  });

  it('passes through the running-VM-days basis and correlation id verbatim', () => {
    const snap = summarizeMetrics(baseInputs({ runningVmDays: 12.5, correlationId: 'cid-xyz', windowDays: 30 }));
    expect(snap.runningVmDays).toBe(12.5);
    expect(snap.correlationId).toBe('cid-xyz');
    expect(snap.windowDays).toBe(30);
    expect(snap.v).toBe(1);
  });
});

describe('percentile — pure nearest-rank', () => {
  it('returns null on an empty series', () => {
    expect(percentile([], 50)).toBeNull();
  });
  it('returns the single value for any percentile of a one-element series', () => {
    expect(percentile([42], 95)).toBe(42);
  });
  it('computes p50 and p95 by nearest-rank', () => {
    const series = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(series, 50)).toBe(50);
    expect(percentile(series, 95)).toBe(100);
  });

  it('a row that left management is counted as quarantined, never as running or stopped (eski-kayit-sayim-hatasi)', () => {
    const snap = summarizeMetrics(baseInputs({
      mirror: [row({ powerState: 'running' }), row({ powerState: 'running', quarantinedAt: new Date() }), row({ powerState: 'deallocated', quarantinedAt: new Date() })],
    }));
    expect(snap.vmsRunning).toBe(1); // the deleted box that last read "running" is not running now
    expect(snap.vmsStopped).toBe(0);
    expect(snap.vmsQuarantinedNow).toBe(2);
  });
});
