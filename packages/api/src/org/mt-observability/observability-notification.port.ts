/**
 * The observability-notification emitter seam (§3.8) — the evaluator publishes the versioned
 * `ObservabilityNotificationV1` through this narrow named port; the existing feed maps its `kind` from the
 * shared, versioned contract (NOT an ad-hoc local MtNotification string edit). East-west stays async over the
 * broker; an in-process emitter stands in until the service is split (modular-monolith).
 *
 * WHAT THIS BOUNDARY ACTUALLY DOES (corrected 2026-07-27 — the previous header claimed two things the code does
 * not do, codex U6-r3):
 *   - It performs a SHAPE check: `v === 1`, a known `kind`, a non-empty `orgId`. It does NOT and cannot reject a
 *     "foreign" payload — nothing here knows which org the notification was SUPPOSED to be for, so there is no
 *     expected value to compare against. Calling a shape check an origin check is the more dangerous of the two
 *     errors, because it reads as a tenant control that does not exist.
 *   - It is NOT idempotent. There is no dedupe key and no seen-set; a duplicate or out-of-order arrival is
 *     appended like any other. Idempotency on (orgId, subject, transition) is a property the eventual CONSUMER
 *     must provide — it was never implemented here.
 */
import { Injectable, Logger } from '@nestjs/common';
import type { ObservabilityNotificationV1 } from '../../../../contracts/src/m11-observability';
import { BoundedEventSink } from '../../common/bounded-event-sink';

export const OBSERVABILITY_NOTIFICATIONS = Symbol('OBSERVABILITY_NOTIFICATIONS');

export interface ObservabilityNotifications {
  /**
   * Publish a versioned observability notification.
   *
   * ⚠ KEYING BY `orgId` IS NOT TENANT ISOLATION. A broker partition key gives ROUTING and PER-KEY ORDERING; a
   * consumer group still receives partitions carrying many orgs. Isolation comes from the consumer authorizing and
   * scoping EVERY operation by the envelope's `orgId` — or from per-tenant topics plus broker ACLs. The in-process
   * default keeps ONE buffer holding every org's notifications; it is safe only because nothing reads it.
   */
  emit(n: ObservabilityNotificationV1): void;
}

/** The default in-process emitter (the §3.8 modular-monolith bus stand-in) — boundary log, no swallow. */
@Injectable()
export class InProcessObservabilityNotifications implements ObservabilityNotifications {
  private readonly logger = new Logger(InProcessObservabilityNotifications.name);
  private readonly sink: BoundedEventSink<ObservabilityNotificationV1>;
  /**
   * U6 (2026-07-27) — this was `sink: ObservabilityNotificationV1[]`, a singleton array that only ever grew, with
   * `drain()` having no production caller. It is the SIXTH bus with that defect and the one the first two versions
   * of the U6 gate never saw: its class name does not end in `Events` and its file is not `*-events.ts`, so a gate
   * built on naming looked straight past it. Found only once the gate took bus identity from the DI registration
   * and the `emit` member instead. Bounded here for the same reason as the other five.
   */
  constructor(cap?: number) {
    this.sink = new BoundedEventSink<ObservabilityNotificationV1>(cap);
  }
  emit(n: ObservabilityNotificationV1): void {
    // versioned-shape guard at the boundary: reject a malformed/foreign payload (never a raw string edit). A
    // rejection is LOGGED, not silently swallowed (§1.1) — every obs-notification is internally constructed, so a
    // malformed one signals an evaluator/integration bug that must be visible, not dropped on the floor.
    if (n.v !== 1 || (n.kind !== 'slo' && n.kind !== 'drift') || !n.orgId) {
      this.logger.warn(`rejected a malformed observability notification (v=${(n as { v?: unknown }).v}, kind=${(n as { kind?: unknown }).kind}) — not emitted`);
      return;
    }
    this.sink.push(n);
  }
  /** Drain the published notifications (diagnostics / tests). */
  drain(): ObservabilityNotificationV1[] {
    return this.sink.drain();
  }

  /** How many were discarded to stay within the cap — a truncated view must never read as complete (§1.3). */
  get droppedCount(): number {
    return this.sink.droppedCount;
  }
}
