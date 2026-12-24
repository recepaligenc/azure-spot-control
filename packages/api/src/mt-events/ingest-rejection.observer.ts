import { Injectable, Logger } from '@nestjs/common';
import type { InboundRejection, InboundRejectionObserver } from '../common/inbound-rejection.port';
import { IngestDeliveryRepo } from './ingest-delivery.repo';
import { endpointIdForLog, newCorrelationId, redactHeaders } from './ingest-delivery-log';
import { INGEST_HANDLED } from './ingest-handled.mark';

/**
 * `/api/ingest/<provider>/<endpointId>` and NOTHING ELSE — end-anchored on purpose.
 *
 * The first version was not anchored, so `/api/ingest/azure/<id>/anything` matched, and it checked no method, so
 * a `GET` probe became a delivery row. Neither is a delivery; recording them would make the log answer a question
 * nobody asked while the operator is reading it to find a real one (review, 2026-08-31).
 */
const INGEST_PATH = /^\/api\/ingest\/([A-Za-z0-9_-]{1,32})\/([^/?#]{1,256})(?:[?#]|$)/;

/** The endpoint only ever accepts a POST; anything else was never a delivery attempt. */
const DELIVERY_METHOD = 'POST';

/**
 * A rate-limited request is NOT written down, and that is a deliberate refusal rather than an oversight.
 *
 * Every other pre-handler refusal is one a sender caused once. A 429 is one an attacker can cause as fast as it
 * can open sockets, and a row per refusal turns our own audit log into the amplifier — attacker-chosen writes to
 * our database, at their rate. The limiter already counts what it refused; that count is the honest record, and
 * this log would only be a more expensive copy of it.
 */
const RATE_LIMITED = 429;

/**
 * A DELIVERY THE PARSER REFUSED IS STILL A DELIVERY.
 *
 * The delivery log promises "every delivery, including ones rejected before any event record existed", and it had
 * a MEASURED hole: a body the framework cannot parse is refused before the ingest handler runs, so nothing was
 * written — `400`, zero rows, while the same endpoint with valid JSON is recorded as `UNKNOWN_ENDPOINT`. An
 * operator debugging "my webhook does nothing" then sees an empty log while the sender IS hitting the endpoint:
 * the exact false-empty this subsystem exists to prevent, one layer further out (2026-08-31).
 *
 * WHAT THIS ROW IS WORTH, held to the dispatcher's real guarantee rather than to a hope. Delivery is BEST-EFFORT,
 * AT-MOST-ONCE ATTEMPT: a crash writes nothing, a throw here loses this row, and nothing retries. So the row is a
 * DIAGNOSTIC BREADCRUMB, not an audit record — an operator may use it to see that traffic arrived and was
 * refused, and may not treat its absence as proof that nothing arrived.
 *
 * It is still strictly better than what it replaced, which recorded NONE of these, and that is the honest bar it
 * meets: a best-effort row beats a guaranteed blank. Making it authoritative would need the durable handoff the
 * port describes — atomic persistence, a stable id with a uniqueness constraint, retry, per-subscriber state —
 * and that is recorded as not done rather than implied by the row existing (review, 2026-08-31).
 *
 * THIS is where the policy lives, not in the global filter. The filter observes that a request was refused before
 * its handler; deciding that such a refusal on an ingest path belongs in the delivery log is an ingest decision,
 * and putting it in a shared diagnosability filter would be borrowing someone else's surface for it.
 *
 * WHAT IT KEYS ON, and why not the error type: by the time an exception reaches the filter, a body-parser
 * `SyntaxError` has already become a Nest `BadRequestException` with no `cause` — measured, so the filter cannot
 * honestly classify it and a message match would couple correctness to copy. What IS knowable is that the
 * handler marks the request when it runs, and it records every delivery it sees. The gap is therefore exactly
 * the UNMARKED rejections on an ingest path, whatever refused them — and recording a marked one would make the
 * log lie in the other direction, one delivery with two rows.
 */
@Injectable()
export class IngestRejectionObserver implements InboundRejectionObserver {
  private readonly logger = new Logger(IngestRejectionObserver.name);

  constructor(private readonly deliveries: IngestDeliveryRepo) {}

  onRejected(r: InboundRejection): void {
    // The handler records every delivery IT sees and marks the request when it does. So the gap is exactly the
    // unmarked ones: refused before the handler ran. Not a guess about the error type — a fact each layer owns.
    if (r.marks.includes(INGEST_HANDLED)) return;  // the handler ran and recorded it itself
    if (r.method !== DELIVERY_METHOD) return;      // a probe on this path is not a delivery
    if (r.status === RATE_LIMITED) return;         // see above: our log must not become the amplifier
    const m = INGEST_PATH.exec(r.url);
    if (!m) return;

    void this.deliveries
      .record({
        // The request id would collide across the two records if a handler also logged this request; it cannot
        // here (the handler never ran), but a minted id keeps the delivery log's own key rule intact.
        _id: newCorrelationId(),
        receivedAt: r.at,
        provider: m[1],
        // A DIGEST, never the raw id: this delivery resolved to no source, and a stored raw id would turn an
        // unmatched row into a way to confirm which endpoint ids exist (T7 — no existence leak).
        endpointId: endpointIdForLog(m[2], false),
        httpStatus: r.status,
        outcome: 'rejected',
        rejectCode: 'REFUSED_BEFORE_HANDLER', // deliberately not 'UNPARSEABLE': the filter cannot tell us WHY
        headers: redactHeaders(r.headers as Record<string, string | undefined>),
        // The bytes never parsed. Keeping them would store attacker-chosen content for no diagnostic gain the
        // headers and the reject code do not already give.
        body: '',
      } as never)
      .catch((err: unknown) => {
        // Reported, never swallowed (§3.7) — and never rethrown: this runs after the response is decided.
        this.logger.warn(`could not record an unparseable ingest delivery: ${String(err)}`);
      });
  }
}
