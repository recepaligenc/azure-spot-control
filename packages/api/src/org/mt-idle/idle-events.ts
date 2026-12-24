/**
 * The Idle context's async event emitter seam + typed error taxonomy (§3.7/§3.8).
 *
 * East-west stays async over the broker; this is the narrow named seam the service publishes through (an
 * in-process bus stands in until the service is split — §3.8 modular-monolith). Every `idle.*` envelope carries a
 * `correlationId` (threaded from the request / worker tick) and the per-VM `idleStateVersion` (the ONLY ordering
 * key the UI trusts — finding #10).
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { IdleEventEnvelopeV1 } from './contracts';
import { BoundedEventSink } from '../../common/bounded-event-sink';

export interface IdleEvents {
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
  emit(envelope: IdleEventEnvelopeV1): void;
}

export const IDLE_EVENTS = Symbol('IDLE_EVENTS');

/** A default in-process emitter (the §3.8 modular-monolith bus stand-in) — structured boundary log, no swallow. */
export class InProcessIdleEvents implements IdleEvents {
  private readonly sink: BoundedEventSink<IdleEventEnvelopeV1>;
  constructor(cap?: number) {
    // U6: bounded — the array-backed sink grew for the process lifetime and nothing drained it in production.
    this.sink = new BoundedEventSink<IdleEventEnvelopeV1>(cap);
  }
  emit(envelope: IdleEventEnvelopeV1): void {
    this.sink.push(envelope);
  }
  /** Drain the published events (diagnostics / tests). */
  drain(): IdleEventEnvelopeV1[] {
    return this.sink.drain();
  }

  /** How many were discarded to stay within the cap. Exposed so a truncated view can never read as
   *  complete (U6 — the count existed but was private, which made the 'callers can see the drops' claim false). */
  get droppedCount(): number {
    return this.sink.droppedCount;
  }
}

/** Typed error category for the Idle context — carries op + ids, sanitized (no secrets, no cross-org names). */
export type IdleErrorCategory =
  | 'agent-auth' // unsigned / wrong token-cert
  | 'claim-mismatch' // body spotOrgNonce/vmResourceId ≠ the authenticated claim (finding #3)
  | 'replay' // a seen nonce / lower seq
  | 'org-gate' // the VM is not a managed server of this org
  | 'rate-limit'
  | 'validation'
  | 'coarse-fetch'
  | 'not-found';

/** The client-facing HTTP status per category (sanitized — the body never leaks ids/secrets, design §2.2/§4). */
const STATUS_BY_CATEGORY: Record<IdleErrorCategory, HttpStatus> = {
  'agent-auth': HttpStatus.UNAUTHORIZED, // 401 — unsigned / wrong cert-token
  'claim-mismatch': HttpStatus.UNAUTHORIZED, // 401 — body ≠ verified claim (generic, no existence leak — finding #3)
  replay: HttpStatus.OK, // a replay is a benign no-op at the boundary (handled before throw); kept for completeness
  'org-gate': HttpStatus.NOT_FOUND, // 404-not-403 — a VM not this org's is "not found", never confirmed to exist
  'rate-limit': HttpStatus.TOO_MANY_REQUESTS, // 429
  validation: HttpStatus.BAD_REQUEST, // 400
  'coarse-fetch': HttpStatus.BAD_GATEWAY, // 502 — an upstream metrics pull failed
  'not-found': HttpStatus.NOT_FOUND, // 404
};

/**
 * A typed Idle error carrying the operation + ids (re-thrown WITH context, never swallowed — §1.1/§3.7). It IS an
 * `HttpException` so that when the ingest boundary surfaces it through Nest it maps to the correct client status
 * (401/400/404/429), NOT a generic 500. The PUBLIC message is sanitized; the diagnostic ids stay on the instance
 * for structured boundary logs (never sent to the client).
 */
export class IdleError extends HttpException {
  constructor(
    readonly category: IdleErrorCategory,
    readonly op: string,
    readonly ids: { vmId?: string; orgId?: string } = {},
    message?: string,
  ) {
    // the client sees a generic per-category message; the verbose `message` is for logs only
    super({ error: STATUS_BY_CATEGORY[category] >= 500 ? 'idle ingest failed' : `idle ${category}` }, STATUS_BY_CATEGORY[category]);
    this.name = 'IdleError';
    // keep the verbose diagnostic on the instance (sanitized — no secrets) for the boundary log
    if (message) (this as { detail?: string }).detail = message;
  }
}
