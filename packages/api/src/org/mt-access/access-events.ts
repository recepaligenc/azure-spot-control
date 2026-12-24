/**
 * The Access context async event emitter seam (§3.7/§3.8) — M10 is the PRODUCER of `access.*.v1`; the UI
 * notification center + the access card are the consumers.
 *
 * East-west stays async over the broker; this is the narrow named seam M10 publishes through (an in-process bus
 * stands in until the service is split — §3.8 modular-monolith; the versioned contracts make the later Kafka split a
 * deployment change). Events are partitioned by `orgId` in the CONTRACT (the in-process default does not — see `emit`). `access.drift-detected.v1` carries
 * `findingKinds` (CATEGORY enums ONLY — never raw NSG/source detail, so no cross-org leak, §6) + the observe `reason`
 * so a consumer knows whether the status is trustworthy. A `correlationId` threads every hop (§3.7).
 */
import type { AccessEventV1 } from '../../../../contracts/src/m10-access-modes';
import { BoundedEventSink } from '../../common/bounded-event-sink';

export interface AccessEvents {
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
  emit(event: AccessEventV1): void;
}

export const ACCESS_EVENTS = Symbol('ACCESS_EVENTS');

/** A default in-process emitter (the §3.8 modular-monolith bus stand-in). */
export class InProcessAccessEvents implements AccessEvents {
  private readonly sink: BoundedEventSink<AccessEventV1>;
  constructor(cap?: number) {
    // U6: bounded — the array-backed sink grew for the process lifetime and nothing drained it in production.
    this.sink = new BoundedEventSink<AccessEventV1>(cap);
  }
  emit(event: AccessEventV1): void {
    this.sink.push(event);
  }
  /** Drain the published events (diagnostics / tests). */
  drain(): AccessEventV1[] {
    return this.sink.drain();
  }
  /** Read without draining (assertions). */
  peek(): readonly AccessEventV1[] {
    return this.sink.peek();
  }

  /** How many were discarded to stay within the cap. Exposed so a truncated view can never read as
   *  complete (U6 — the count existed but was private, which made the 'callers can see the drops' claim false). */
  get droppedCount(): number {
    return this.sink.droppedCount;
  }
}
