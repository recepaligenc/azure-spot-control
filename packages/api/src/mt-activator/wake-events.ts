/**
 * The wake context's async event emitter seam (design §3.3, §3.8). East-west stays async over the broker; this
 * is the narrow named seam the service publishes through — an in-process bus standing in for the broker until the
 * service is split (§3.8 modular-monolith). Every envelope is versioned (`wake.*.v1`) and carries a threaded
 * correlationId; consumers are idempotent + out-of-order safe, so swapping a real broker in is a deployment
 * change, not a rewrite.
 */
import type {
  WakeRequestedEventV1,
  WakeDedupedEventV1,
  WakeStartedEventV1,
  WakeReadyEventV1,
  WakeBlockedEventV1,
  WakeExpiredEventV1,
} from '../../../contracts/src/m6-activator';
import { BoundedEventSink } from '../common/bounded-event-sink';

export type WakeEvent =
  | { type: 'wake.requested.v1'; payload: WakeRequestedEventV1 }
  | { type: 'wake.deduped.v1'; payload: WakeDedupedEventV1 }
  | { type: 'wake.started.v1'; payload: WakeStartedEventV1 }
  | { type: 'wake.ready.v1'; payload: WakeReadyEventV1 }
  | { type: 'wake.blocked.v1'; payload: WakeBlockedEventV1 }
  | { type: 'wake.expired.v1'; payload: WakeExpiredEventV1 };

export interface WakeEvents {
  /**
   * Publish a versioned event.
   *
   * ⚠ KEYING BY `orgId` IS NOT TENANT ISOLATION (corrected 2026-07-27 — the previous wording claimed it was). A
   * broker partition key gives ROUTING and PER-KEY ORDERING; a consumer group still receives partitions carrying
   * many orgs. Isolation comes from the consumer authorizing and scoping EVERY operation by the envelope's `orgId`
   * — or from genuinely per-tenant topics plus broker ACLs. Treating the key as a boundary is how a consumer ends
   * up trusting a stream it never checked.
   *
   * The in-process stand-in does NOT partition (U6, 2026-07-27): it keeps ONE bounded diagnostic buffer holding every
   * org's events. That is not a disclosure today because nothing reads the buffer in production, but the guarantee
   * belongs to the broker implementation, not to this default — so any future reader must filter by `orgId` itself
   * rather than trusting the buffer to be single-org.
   */
  emit(event: WakeEvent): void;
}

export const WAKE_EVENTS = Symbol('WAKE_EVENTS');

/** The default in-process emitter (the §3.8 modular-monolith bus stand-in) — never swallows, drainable for tests. */
export class InProcessWakeEvents implements WakeEvents {
  // U6: bounded — see BoundedEventSink. The array-backed version grew unbounded with no production drain.
  private readonly sink = new BoundedEventSink<WakeEvent>();
  emit(event: WakeEvent): void {
    this.sink.push(event);
  }
  /** Drain the published events (diagnostics / tests). */
  drain(): WakeEvent[] {
    return this.sink.drain();
  }

  /** How many were discarded to stay within the cap. Exposed so a truncated view can never read as
   *  complete (U6 — the count existed but was private, which made the 'callers can see the drops' claim false). */
  get droppedCount(): number {
    return this.sink.droppedCount;
  }
}
