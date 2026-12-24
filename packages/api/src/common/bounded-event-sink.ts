/**
 * BOUNDED EVENT SINK — the one retention policy for every in-process event bus (U6, 2026-07-27).
 *
 * WHAT THE AUDIT FOUND. SIX §3.8 modular-monolith stand-in buses (`domain-events`, `wake-events`,
 * `onboarding-events`, `access-events`, `idle-events`, and `observability-notification.port`) each kept a plain
 * `sink: T[]` and only ever `push`ed to it. All six are registered as SINGLETON providers, and **nothing drains
 * them in production** — `drain()`/`peek()` have zero non-test callers. (The audit first reported FIVE. The sixth
 * was found only when the gate stopped identifying buses by NAME — its class is not `*Events` and its file is not
 * `*-events.ts` — which is why the gate's identity rule matters more than its retention rule.) So each array grew for the lifetime of the process, holding every org's event
 * payloads. Two consequences:
 *   1. **Unbounded memory growth** — a slow leak proportional to platform activity, invisible until it isn't.
 *   2. **Cross-org accumulation** — `DomainEvents.emit` is documented "partitioned by orgId — never cross-org",
 *      but the default implementation put every org's events in ONE array. Nothing reads it in production today,
 *      so there is no current disclosure path; the CLAIM was simply broader than the code.
 *
 * WHY ONE SHARED IMPLEMENTATION. Six copies of a retention rule is the same drift shape as GW-2/GW-6: they can
 * diverge and nothing would notice. This is the single place the policy lives.
 *
 * THE POLICY. At `cap`, the OLDEST entry is discarded (a bounded window over the tail — NOT a ring buffer; it is a
 * plain array with `shift()`, and calling it a ring would imply an O(1) structure this is not). Diagnostics keep
 * their value (the most recent events are the ones an operator wants) while growth is bounded. **Dropping is
 * COUNTED, never silent** (§1.3 — a cap that hides what it discarded reads as "we kept everything"):
 * `droppedCount` is on the surface of the sink AND re-exposed by every bus, so a caller that sees 200 events can
 * also see that 1 900 were dropped.
 *
 * ⚠ DROP-OLDEST IS CORRECT *ONLY* BECAUSE THIS IS A DIAGNOSTIC BUFFER. Silently discarding the oldest entry is a
 * data-loss policy; it is acceptable here solely because no consumer depends on these events. **Do not grow this
 * into delivery infrastructure.** The moment anything consumes a bus for correctness — a projection, a webhook, a
 * billing counter — this policy becomes silent event loss, and the answer is the durable outbox plus a real relay
 * (back-pressure or explicit failure), never a bigger cap. A consumer added on top of drop-oldest would be the
 * §1.1 symptom-patch in its most expensive form: undetectable in tests, lossy only under load.
 */

/** The default retention. Large enough to be useful for diagnostics, small enough to be irrelevant to memory. */
export const DEFAULT_EVENT_SINK_CAP = 200;

export class BoundedEventSink<T> {
  private readonly items: T[] = [];
  private dropped = 0;

  constructor(private readonly cap: number = DEFAULT_EVENT_SINK_CAP) {
    if (!Number.isInteger(cap) || cap < 1) throw new Error('bounded event sink: cap must be a positive integer');
  }

  /** Record an event, discarding the OLDEST when full (diagnostics only — see the warning above). */
  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.cap) {
      this.items.shift();
      this.dropped++;
    }
  }

  /** Take everything currently retained, emptying the sink (diagnostics / tests). */
  drain(): T[] {
    return this.items.splice(0, this.items.length);
  }

  /** Read without draining (assertions). */
  peek(): readonly T[] {
    return this.items;
  }

  /** How many were discarded to stay within the cap. NEVER let a caller mistake a truncated view for the whole. */
  get droppedCount(): number {
    return this.dropped;
  }

  get capacity(): number {
    return this.cap;
  }
}
