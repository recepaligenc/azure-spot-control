/**
 * MEASURE what the observer contract only ASSERTS: how long a subscriber holds the event loop.
 *
 * WHY THIS EXISTS (finding `inbound-rejection-latency-isolation`, closed here in the half that is actually
 * closeable). `inbound-rejection.port.ts` tells subscribers they "MUST NOT block the event loop" and then says,
 * honestly, that nothing enforces it: the dispatcher contains exceptions, it cannot contain CPU. A subscriber
 * that computes SYNCHRONOUSLY delays everything else on the loop — every other request — and today NOTHING would
 * say so. (Not the rejected request's own response, which is written before any subscriber runs (measured 2026-09-19, `all-exceptions.filter.latency.spec.ts`).)
 *
 * THE RECORDED CLOSURE CONDITION WAS WRONG, and correcting it is part of this change rather than a quiet
 * departure from it. The finding said this closes with "a fast enqueue to a bounded queue processed off the
 * response path". The port's own later analysis refutes that: *"an in-process queue would not supply it either —
 * draining one on the same event loop moves the stall rather than removing it."* Building the queue would have
 * been shared infrastructure with real failure modes (admission, overflow policy, shutdown drain) bought for no
 * latency gain. What the port asks for instead is *"a rule against synchronous subscribers that something
 * actually enforces"*, and that is what this is.
 *
 * WHAT IT DOES AND DOES NOT DO, said plainly so nobody reads it as more than it is. It MEASURES the synchronous
 * portion of each subscriber's call — the interval before it yields, which is exactly the part that steals the
 * loop — and reports a rate-limited warning naming the offender. It does NOT prevent the stall: a subscriber
 * that blocks for 200 ms still blocks for 200 ms and the operator learns about it afterwards. PREVENTING it
 * needs the work to leave this thread entirely (a worker thread), which is shared infrastructure and an owner
 * decision, not a change to make on the way past. That half stays open and is recorded as open.
 *
 * AND WHAT IT CANNOT SEE, stated rather than left to be discovered (independent pass S-F5, 2026-09-24): only the
 * FIRST synchronous stretch. A subscriber that awaits something and then blocks — `await null;` followed by a busy
 * loop — holds the loop exactly as hard and is measured as costing nothing, because the measurement ends where the
 * call yields. Closing that would need the loop itself watched (an event-loop-delay monitor attributing the stall
 * back to a subscriber), which is a different mechanism; this one is honest about its edge instead of implying it
 * catches every shape.
 *
 * PURE (§3.6): a function of (cost, budget, prior state, clock). No I/O and no timers, so the rate-limiting rule
 * is a test rather than a stopwatch — the flakiest thing to assert is elapsed time, and none of it is asserted
 * here.
 */

/**
 * One millisecond of SYNCHRONOUS work, in nanoseconds.
 *
 * Chosen against what the budget protects rather than as a round number: this runs while every OTHER request on
 * the loop waits, so the unit of harm is "a request visibly waited". A subscriber that builds a small object
 * and hands off an async write — the only one that exists today — spends microseconds; a millisecond is roughly
 * three orders of magnitude of headroom above that, so a breach means a subscriber is genuinely computing on the
 * response path rather than that the machine was briefly busy.
 */
export const DEFAULT_OBSERVER_SYNC_BUDGET_NS = 1_000_000n;

/** What is remembered per subscriber between reports. Bounded by the frozen observer list, never by traffic. */
export interface ObserverCostState {
  /** Budget overruns since the last report — what makes a rate-limited line honest instead of a sample. */
  overruns: number;
  /** The worst synchronous cost seen since the last report. Reporting the LAST one would understate a spike. */
  worstNs: bigint;
  /** When this subscriber was last reported. 0 means never, so a first breach is never silently swallowed. */
  lastReportedAtMs: number;
}

export interface ObserverCostVerdict {
  /** The state to store back. Always returned, so the caller never has to construct one. */
  state: ObserverCostState;
  /** The line to log, or null when nothing should be said this time. */
  report: string | null;
}

const ZERO: ObserverCostState = { overruns: 0, worstNs: 0n, lastReportedAtMs: 0 };

/** ns → a short human number of milliseconds. Integer nanoseconds, so the arithmetic stays exact until here. */
const ms = (ns: bigint): string => (Number(ns) / 1e6).toFixed(1);

/**
 * @param name       the subscriber's class name — the only thing an operator can act on
 * @param elapsedNs  the SYNCHRONOUS cost: the interval before the subscriber yielded, not its total duration
 * @param budgetNs   the allowance; a non-positive budget is refused rather than obeyed (see below)
 * @param prior      what was remembered for this subscriber, or undefined the first time
 * @param nowMs      the caller's clock
 * @param intervalMs the minimum gap between two reports about the SAME subscriber
 */
export function recordObserverCost(
  name: string,
  elapsedNs: bigint,
  budgetNs: bigint,
  prior: ObserverCostState | undefined,
  nowMs: number,
  intervalMs: number,
): ObserverCostVerdict {
  const state: ObserverCostState = prior ?? { ...ZERO };
  // A monotonic clock cannot go backwards, but a caller that subtracts two readings in the wrong order can — and
  // a negative cost silently passing the budget check would disable the whole measurement.
  const cost = elapsedNs > 0n ? elapsedNs : 0n;
  /**
   * A NON-POSITIVE budget means "report everything", which under load is a log flood aimed at the operator by
   * whoever mis-set a configuration value. Falling back to the default is the fail-SAFE direction here: the
   * measurement keeps working at a sane threshold instead of either flooding or silently switching itself off.
   */
  const budget = budgetNs > 0n ? budgetNs : DEFAULT_OBSERVER_SYNC_BUDGET_NS;

  if (cost <= budget) return { state, report: null };

  const overruns = state.overruns + 1;
  const worstNs = cost > state.worstNs ? cost : state.worstNs;
  if (nowMs - state.lastReportedAtMs < intervalMs) {
    // Counted, not reported — so the next line can say how many it stands for rather than pretending to be one.
    return { state: { overruns, worstNs, lastReportedAtMs: state.lastReportedAtMs }, report: null };
  }

  const suppressed = overruns - 1;
  return {
    state: { overruns: 0, worstNs: 0n, lastReportedAtMs: nowMs },
    report:
      `inbound-rejection observer ${name} held the event loop for ${ms(worstNs)}ms synchronously ` +
      `(budget ${ms(budget)}ms)` +
      (suppressed > 0 ? `; ${suppressed} more breach(es) since the last report` : '') +
      ' — a subscriber that computes on the response path delays every request on this loop',
  };
}

/**
 * Read the budget from configuration, refusing anything that would disable the measurement.
 *
 * Absent, empty, non-numeric, zero, negative and non-finite all fall back to the default, because each of them
 * would otherwise turn a mis-set variable into a silently unmeasured system — the failure this whole module
 * exists to make visible.
 */
export function observerSyncBudgetNs(raw: string | undefined): bigint {
  const millis = Number(raw);
  if (!raw || !Number.isFinite(millis) || millis <= 0) return DEFAULT_OBSERVER_SYNC_BUDGET_NS;
  const ns = BigInt(Math.round(millis * 1e6));
  /**
   * A POSITIVE value can still round to zero nanoseconds — `0.0000001` does, measured. Zero would mean "report
   * every call", which is the log flood this function claims to refuse, so returning it would make the sentence
   * above false while a downstream guard quietly covered for it. Refusing it here is what makes the contract true
   * on its own terms rather than true only because of the caller (author's-half rule 5).
   */
  return ns > 0n ? ns : DEFAULT_OBSERVER_SYNC_BUDGET_NS;
}
