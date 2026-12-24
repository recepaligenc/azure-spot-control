/**
 * The synchronous-cost measurement — held to the thing the observer port asserts and nothing enforced.
 *
 * The port tells subscribers they "MUST NOT block the event loop" and says honestly that the dispatcher contains
 * exceptions but cannot contain CPU. Until this module, a subscriber that computed synchronously delayed every
 * other request on the loop, and NOTHING anywhere would have said so. (Not the rejected response itself — that
 * is written first; all-exceptions.filter.latency.spec.ts measures it.)
 *
 * Note what is NOT asserted here: elapsed time. The rule is pure, so the rate limiting is a test rather than a
 * stopwatch — the flakiest possible assertion, avoided by construction.
 */
import {
  recordObserverCost, observerSyncBudgetNs, DEFAULT_OBSERVER_SYNC_BUDGET_NS,
  type ObserverCostState,
} from './observer-latency';

const BUDGET = 1_000_000n; // 1ms
const INTERVAL = 60_000;
const T0 = 1_000_000;

describe('recordObserverCost', () => {
  it('a subscriber inside its budget is silent and remembers nothing', () => {
    const v = recordObserverCost('Fast', 900n, BUDGET, undefined, T0, INTERVAL);
    expect(v.report).toBeNull();
    expect(v.state).toEqual({ overruns: 0, worstNs: 0n, lastReportedAtMs: 0 });
  });

  it('THE POINT: a subscriber that computes on the response path is named the FIRST time it does', () => {
    const v = recordObserverCost('SlowObserver', 5_000_000n, BUDGET, undefined, T0, INTERVAL);
    expect(v.report).toContain('SlowObserver');
    expect(v.report).toContain('5.0ms');
    expect(v.report).toContain('budget 1.0ms');
    expect(v.state.lastReportedAtMs).toBe(T0);
  });

  it('a breach inside the report window is COUNTED, not reported — and the next line says how many', () => {
    // A rate limit that hides how much it suppressed reads as "this happened once".
    let s: ObserverCostState | undefined;
    s = recordObserverCost('Slow', 2_000_000n, BUDGET, s, T0, INTERVAL).state;
    for (const cost of [3_000_000n, 9_000_000n, 4_000_000n]) {
      const v = recordObserverCost('Slow', cost, BUDGET, s, T0 + 1_000, INTERVAL);
      expect(v.report).toBeNull();
      s = v.state;
    }
    const out = recordObserverCost('Slow', 2_500_000n, BUDGET, s, T0 + INTERVAL, INTERVAL);
    expect(out.report).toContain('3 more breach(es)');
  });

  it('the reported cost is the WORST since the last report, not the most recent', () => {
    // Reporting the last one would understate a spike, and a spike is the thing worth acting on.
    let s = recordObserverCost('Spiky', 2_000_000n, BUDGET, undefined, T0, INTERVAL).state;
    s = recordObserverCost('Spiky', 40_000_000n, BUDGET, s, T0 + 10, INTERVAL).state; // the spike, suppressed
    s = recordObserverCost('Spiky', 2_000_000n, BUDGET, s, T0 + 20, INTERVAL).state;
    const out = recordObserverCost('Spiky', 2_000_000n, BUDGET, s, T0 + INTERVAL, INTERVAL);
    expect(out.report).toContain('40.0ms');
  });

  it('a report RESETS the window, so the next line is not a running total', () => {
    const s = recordObserverCost('Slow', 9_000_000n, BUDGET, undefined, T0, INTERVAL).state;
    expect(s).toEqual({ overruns: 0, worstNs: 0n, lastReportedAtMs: T0 });
  });

  it('the boundary is stated: exactly at the budget is WITHIN it', () => {
    expect(recordObserverCost('Edge', BUDGET, BUDGET, undefined, T0, INTERVAL).report).toBeNull();
    expect(recordObserverCost('Edge', BUDGET + 1n, BUDGET, undefined, T0, INTERVAL).report).not.toBeNull();
  });

  it('a negative cost cannot switch the measurement off', () => {
    // A monotonic clock cannot go backwards, but a caller subtracting two readings the wrong way round can —
    // and a negative cost sailing past the budget check would disable this silently.
    expect(recordObserverCost('Backwards', -5n, BUDGET, undefined, T0, INTERVAL).report).toBeNull();
  });

  it('a NON-POSITIVE budget falls back to the default instead of reporting everything', () => {
    // "Report everything" under load is a log flood aimed at the operator by whoever mis-set a config value.
    const v = recordObserverCost('X', 500_000n, 0n, undefined, T0, INTERVAL);
    expect(v.report).toBeNull();                                   // 0.5ms is inside the 1ms default
    expect(recordObserverCost('X', 5_000_000n, -1n, undefined, T0, INTERVAL).report).toContain('budget 1.0ms');
  });

  it('each subscriber is rate-limited on its OWN state — one noisy one never silences another', () => {
    const a = recordObserverCost('A', 9_000_000n, BUDGET, undefined, T0, INTERVAL);
    const b = recordObserverCost('B', 9_000_000n, BUDGET, undefined, T0, INTERVAL);
    expect(a.report).toContain('A');
    expect(b.report).toContain('B');
  });
});

describe('observerSyncBudgetNs', () => {
  it('reads a millisecond budget from configuration', () => {
    expect(observerSyncBudgetNs('5')).toBe(5_000_000n);
    expect(observerSyncBudgetNs('0.5')).toBe(500_000n);
  });

  it('every way of mis-setting it falls back to the default rather than unmeasuring the system', () => {
    // Absent · empty · not a number · zero · negative · infinite — each would otherwise turn a typo into a
    // silently unmeasured response path, which is the exact failure this module exists to make visible.
    // `0.0000001` is the one that is POSITIVE and still wrong: it rounds to zero nanoseconds, which would mean
    // "report every call" — the flood this function claims to refuse. Found by re-running the hostile table over
    // my own helper rather than by a failure; a downstream guard was covering for it, so nothing was observably
    // broken and the docblock was still making a false claim.
    for (const raw of [undefined, '', '   ', 'soon', '0', '-3', 'Infinity', 'NaN', '0.0000001', '1e-9']) {
      expect(observerSyncBudgetNs(raw)).toBe(DEFAULT_OBSERVER_SYNC_BUDGET_NS);
    }
  });
});

