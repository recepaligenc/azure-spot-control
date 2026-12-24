import {
  Body, Controller, Headers, HttpCode, HttpException, Logger, Options, Param, Post, Req, Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/public.decorator';
import { MtEventsService, EventIngestError } from './mt-events.service';
import { IngestDeliveryRepo } from './ingest-delivery.repo';
import { markInboundRequest } from '../common/inbound-rejection.port';
import { INGEST_HANDLED } from './ingest-handled.mark';
import {
  redactHeaders, bodyPreview, endpointIdForLog, newDeliveryTrace, newCorrelationId, type DeliveryOutcome,
} from './ingest-delivery-log';
import type { IngestProvider } from '../../../contracts/src/m5-event-ingestion';

/**
 * The session-less lifecycle-event ingest edge (design §4.1). This is the ONE intentionally session-less route in
 * the system — it carries NO cookie/session, so it is `@Public()` (bypasses the global SessionAuthGuard) and is
 * CSRF-exempt by construction (no cookie to forge against). Its auth is SOLELY the per-source `authMode` material +
 * the endpoint binding (verified in the service, §4.1 / §5 T1). Every failure returns the single error envelope
 * (design §3.5) and leaks NOTHING about which endpoints exist (T7).
 *
 * The provider is a fixed path segment (azure | aws | gcp); only the Azure adapter is wired live — aws/gcp are
 * mocked seams that fail loudly if a delivery reaches them (design §3 / §9).
 */
@Controller('ingest')
export class EventIngestController {
  private readonly log = new Logger(EventIngestController.name);

  constructor(
    private readonly events: MtEventsService,
    private readonly deliveries: IngestDeliveryRepo,
  ) {}

  @Public()
  @Post(':provider/:endpointId')
  @HttpCode(200)
  async ingest(
    @Param('provider') provider: string,
    @Param('endpointId') endpointId: string,
    @Headers() headers: Record<string, string | undefined>,
    @Body() body: unknown,
    @Req() req: Request & { rawBody?: Buffer },
  ): Promise<unknown> {
    /**
     * THE DELIVERY LOG IS WRITTEN HERE, and this is the only place it can be written once.
     *
     * Every rejection inside the service THROWS — bad signature, unknown endpoint, rate limit, oversized body, stale
     * replay, subscription mismatch. A `finally` around the single call is therefore the one seam that sees all of
     * them plus the success path, without wrapping each gate in its own bookkeeping. Before this, a rejected
     * delivery left one `log.warn` carrying an opaque id, so "Azure says it is delivering — is anything arriving?"
     * had no answer inside the system.
     */
    const started = Date.now();
    const correlationId = newCorrelationId();
    const trace = newDeliveryTrace();
    const raw = req.rawBody ?? Buffer.from('');
    let httpStatus = 200;
    let outcome: DeliveryOutcome = 'accepted';
    let rejectCode: string | undefined;

    try {
      const result = await this.events.ingest(
        assertProvider(provider), endpointId, headers, body, raw, trace, correlationId,
      );
      if (result && typeof result === 'object' && 'validationResponse' in result) outcome = 'validated';
      return result;
    } catch (err) {
      const http = toHttp(err);
      httpStatus = http.getStatus();
      outcome = 'rejected';
      rejectCode = err instanceof EventIngestError ? err.code : 'INTERNAL';
      if (!(err instanceof EventIngestError)) outcome = 'error';
      throw http;
    } finally {
      /**
       * Never let logging change the RESPONSE — and that means guarding the whole block, not just the write.
       *
       * The first version wrapped only the returned promise in `.catch()`, which left everything that BUILDS the
       * row — header redaction, the body preview, reading the socket address — able to throw straight out of
       * `finally` and replace the real response. The existing controller tests caught it immediately (a fake
       * request with no `headers`), which is the useful lesson: the risk is not the database write, it is the
       * dozen small accessors around it. Event Grid retries a 500, so a throwing logger would manufacture
       * duplicate deliveries — strictly worse than the missing log line it was trying to record.
       */
      /**
       * MARK the request as logged. The only fact this handler uniquely holds is that IT RAN — and a delivery
       * refused before it (an unparseable body) is never recorded otherwise. The observer that closes that gap
       * cannot tell "the handler declined to log" from "the handler never ran", so the handler says so
       * (2026-08-31).
       */
      markInboundRequest(req, INGEST_HANDLED);
      try {
        void this.deliveries
          .record({
          _id: correlationId,
          orgId: trace.orgId,
          receivedAt: new Date(started),
          provider,
          endpointId: endpointIdForLog(endpointId, trace.resolved),
          sourceIp: clientIp(req),
          httpStatus,
          outcome,
          rejectCode,
            headers: redactHeaders(headers ?? {}),
          body: bodyPreview(raw),
          eventsTotal: trace.eventsTotal,
          accepted: trace.accepted,
          deduped: trace.deduped,
            actions: trace.actions,
            durationMs: Date.now() - started,
          })
          .catch((e: unknown) => this.log.error(`delivery-log write failed correlationId=${correlationId}: ${String(e)}`));
      } catch (e) {
        // Reported, never swallowed (§3.7) — but it can never reach the caller.
        this.log.error(`delivery-log build failed correlationId=${correlationId}: ${String(e)}`);
      }
    }
  }

  /**
   * The CloudEvents OPTIONS abuse-protection handshake (codex M6/R2-M2). Granted ONLY for a known+active endpoint
   * (the 128-bit URL endpointId IS the binding); an unknown endpoint → 404 with NO `WebHook-Allowed-Origin` echo
   * (T7 — no existence leak). The header echo is set on the raw response so it survives the 200/404 split.
   */
  @Public()
  @Options(':provider/:endpointId')
  async validateOptions(
    @Param('provider') provider: string,
    @Param('endpointId') endpointId: string,
    @Headers('webhook-request-origin') requestOrigin: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    // An unknown provider segment (assertProvider throws) MUST collapse to the SAME generic 404 as an unknown
    // endpoint — never an uncaught 500 via the global filter, which would be a differential existence signal (T7).
    let parsedProvider: IngestProvider;
    try {
      parsedProvider = assertProvider(provider);
    } catch {
      res.status(404).end(); // generic, no header echo — identical to an unknown endpoint
      return;
    }
    const grant = await this.events.optionsValidate(parsedProvider, endpointId, requestOrigin ?? '');
    if (!grant) {
      res.status(404).end(); // generic, no header echo — an attacker learns nothing about the endpoint (T7)
      return;
    }
    res.setHeader('WebHook-Allowed-Origin', grant.allowedOrigin);
    res.setHeader('WebHook-Allowed-Rate', String(grant.allowedRate));
    res.status(200).end();
  }
}

/**
 * The client address, for the delivery log.
 *
 * `x-forwarded-for` is only meaningful because this route sits behind our own edge; it is a diagnostic field and is
 * NEVER used for an authorization decision — a sender controls that header, so trusting it for anything but a log
 * line would be an authentication bypass. Only the FIRST hop is kept: the rest of the chain is attacker-appendable.
 */
function clientIp(req: Request): string | undefined {
  // Defensive on purpose: the guard around the log block would otherwise turn a missing field into a MISSING ROW,
  // and the whole point of this log is that it is there when something is off.
  const fwd = req?.headers?.['x-forwarded-for'];
  const first = Array.isArray(fwd) ? fwd[0] : fwd;
  if (first) return first.split(',')[0]?.trim().slice(0, 64);
  return req.socket?.remoteAddress?.slice(0, 64);
}

/** Map a path provider segment to the typed union (an unknown provider → a generic 404, no leak). */
function assertProvider(p: string): IngestProvider {
  if (p === 'azure' || p === 'aws' || p === 'gcp') return p;
  throw new EventIngestError('not found', 'UNKNOWN_ENDPOINT', 404);
}

/** Translate a typed EventIngestError → the single HTTP error envelope; never leak an internal/stack to the client. */
function toHttp(err: unknown): HttpException {
  if (err instanceof EventIngestError) {
    return new HttpException({ error: err.error, code: err.code }, err.httpStatus);
  }
  // an unexpected error → a generic 500 with no internal detail (§5.4 — never leak a stack/internal id)
  return new HttpException({ error: 'internal error', code: 'MALFORMED_PAYLOAD' }, 500);
}
