/** PLAT-P2-001 clarification: producer state/outbox atomicity is implemented in MtDomainsService transactions.
 * The pre-fix gap described below is historical. In-process delivery remains diagnostic; optional Kafka relay owns broker acknowledgement. */
/**
 * The Domains context async event emitter seam (§3.7/§3.8) — M8 is the PRODUCER of `domain.*.v1`; M6 is the consumer.
 *
 * East-west stays async over the broker; this is the narrow named seam M8 publishes through (an in-process bus stands
 * in until the service is split — §3.8 modular-monolith; the versioned contracts make the later Kafka split a
 * deployment change). Every event carries `eventId` (the at-least-once dedupe id) + `ownershipEpoch` (+ per-host
 * `mappingRevision` on the box events) so M6 applies the ordering rule (design §3.3). A `correlationId` threads every
 * hop (§3.7).
 *
 * WHAT THIS BUS IS *NOT* (corrected U6, 2026-07-27 — the previous wording overclaimed three separate things):
 *   - It is NOT dispatch. The default implementation records into a BOUNDED DIAGNOSTIC BUFFER with no production
 *     reader. Nothing is delivered anywhere. `MtDomainsService` therefore leaves the outbox row `pending`.
 *   - The outbox write is NOT in the "same step" as the state change — they are separate operations, not one
 *     transaction. A crash between them loses the event outright. **A relay cannot close this gap** — it can only
 *     deliver rows that exist, and this one was never inserted. Closing it needs PRODUCER-SIDE atomicity (the
 *     state change and the outbox insert in one transaction) or a reconciler that can re-derive the missing
 *     event from state. Recorded in PLAN.md; do not let the relay's arrival read as a fix for it.
 *   - "At-least-once" describes the CONTRACT a broker-backed relay will honour (hence `eventId` for dedupe), not
 *     behaviour present today.
 */
import type { DomainEventV1 } from '../../../../contracts/src/m8-domains';
import { BoundedEventSink } from '../../common/bounded-event-sink';

export interface DomainEvents {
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
  emit(event: DomainEventV1): void;
}

export const DOMAIN_EVENTS = Symbol('DOMAIN_EVENTS');

/** A default in-process emitter (the §3.8 modular-monolith bus stand-in). */
export class InProcessDomainEvents implements DomainEvents {
  private readonly sink: BoundedEventSink<DomainEventV1>;
  constructor(cap?: number) {
    // U6: bounded — the array-backed sink grew for the process lifetime and nothing drained it in production.
    this.sink = new BoundedEventSink<DomainEventV1>(cap);
  }
  emit(event: DomainEventV1): void {
    this.sink.push(event);
  }
  /** Drain the published events (diagnostics / tests). */
  drain(): DomainEventV1[] {
    return this.sink.drain();
  }
  /** Read without draining (assertions). */
  peek(): readonly DomainEventV1[] {
    return this.sink.peek();
  }

  /** How many were discarded to stay within the cap. Exposed so a truncated view can never read as
   *  complete (U6 — the count existed but was private, which made the 'callers can see the drops' claim false). */
  get droppedCount(): number {
    return this.sink.droppedCount;
  }
}
