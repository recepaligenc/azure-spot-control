import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Inject, Logger, Optional } from '@nestjs/common';
import { INBOUND_REJECTION_OBSERVERS, REJECTION_PUBLISHED, markInboundRequest, snapshotInboundMarks, type InboundRejection, type InboundRejectionObserver } from './inbound-rejection.port';
import { observerSyncBudgetNs, recordObserverCost, type ObserverCostState } from './observer-latency';
import type { Response } from 'express';
import { currentRequestId } from './request-context';
import { AzureOperationError, SafeAzureError } from '../azure/azure-error';

/**
 * AN AZURE REFUSAL THE OPERATOR MUST SEE, mapped once for every route (LIFE-1 review W23R2-01). A `SafeAzureError`
 * carries an already-safe message by contract ("not created by the app", "already exists — never overwritten",
 * "not owned by this organization", an actionable configuration error); an `AzureOperationError` also carries the
 * failed step and its category. Both used to fall through to "Internal server error" whenever a route did not map
 * them itself — which most did not, so a missing permission and a full quota looked identical. Any other error is
 * untouched and stays a generic 500.
 */
function azureErrorAsHttp(exception: unknown): unknown {
  if (exception instanceof AzureOperationError) {
    return new HttpException(
      { statusCode: HttpStatus.BAD_GATEWAY, message: exception.message, code: `azure-${exception.category}`, category: exception.category, step: exception.step },
      HttpStatus.BAD_GATEWAY,
    );
  }
  if (exception instanceof SafeAzureError) {
    return new HttpException({ statusCode: HttpStatus.CONFLICT, message: exception.message, code: 'azure-refused' }, HttpStatus.CONFLICT);
  }
  return exception;
}

/**
 * Global exception filter (§3.7 diagnosability): stamps the correlation/request id
 * into EVERY error response and the server log, so a client-side failure (it sees
 * `x-request-id` + `requestId` in the body) correlates to the exact server log line.
 * Preserves the existing error envelope; never leaks internals on a 500.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exception');

  /**
   * Whoever wants to know that a request was refused BEFORE its handler ran. Optional: with none injected this
   * filter behaves exactly as it did before, which is what keeps a shared surface safe to extend.
   *
   * The filter publishes; it does not interpret. It knows a request arrived, that parsing failed, and how the
   * failure was classified — nobody else knows all three — and it knows nothing about what that means to a
   * subsystem (review, 2026-08-31).
   */
  constructor(
    @Optional() @Inject(INBOUND_REJECTION_OBSERVERS)
    observers: InboundRejectionObserver[] = [],
  ) {
    // A FROZEN COPY. `readonly` protects this binding, not the array the DI provider still holds and could
    // mutate — so membership is fixed here, which is what makes the `static-table` accumulation declaration
    // true rather than merely plausible (review, 2026-08-31).
    this.observers = Object.freeze([...observers]);
  }

  private readonly observers: readonly InboundRejectionObserver[];

  /**
   * How many times each subscriber has failed, and when we last said so.
   *
   * Swallowing silently is not an operational contract — an observer broken for a week would be invisible. But
   * logging every failure is not one either: a permanently broken subscriber floods the log, costs money, and
   * can itself add the latency this dispatcher exists to avoid (review, 2026-08-31). So: a COUNT always, a
   * warning at most once a minute per subscriber, carrying how many were suppressed.
   *
   * Cardinality is bounded by construction — the observer list is frozen at construction, so this map can never
   * hold more entries than there are registered subscribers.
   */
  private readonly observerFailures = new Map<string, { count: number; lastLoggedAt: number }>();
  private static readonly OBSERVER_LOG_INTERVAL_MS = 60_000;

  /**
   * The SYNCHRONOUS cost of each subscriber, so the port's "MUST NOT block the event loop" stops being a sentence
   * nothing checks. The budget is read per INSTANCE rather than once per module, so it stays configurable and a
   * test can construct a filter with a different one.
   *
   * Cardinality is bounded exactly as `observerFailures` is: the observer list is frozen at construction, so this
   * map can never hold more entries than there are registered subscribers. Not driven by traffic or by tenants.
   */
  private readonly observerCosts = new Map<string, ObserverCostState>();
  private readonly syncBudgetNs = observerSyncBudgetNs(process.env.INBOUND_OBSERVER_SYNC_BUDGET_MS);

  /**
   * Report a subscriber that computed on the response path — MEASURED, never assumed.
   *
   * What is timed is the interval before the subscriber YIELDS, not its total duration: an async subscriber that
   * hands off a slow database write costs this loop almost nothing, and timing its completion would blame it for
   * latency it does not cause. The synchronous portion is the part that actually holds up every other request on
   * this loop (not this request's own response, which is already written (measured 2026-09-19, `all-exceptions.filter.latency.spec.ts`)).
   */
  private observerCost(observer: InboundRejectionObserver, elapsedNs: bigint): void {
    const name = observer.constructor?.name ?? 'anonymous observer';
    const v = recordObserverCost(
      name, elapsedNs, this.syncBudgetNs, this.observerCosts.get(name),
      Date.now(), AllExceptionsFilter.OBSERVER_LOG_INTERVAL_MS,
    );
    this.observerCosts.set(name, v.state);
    if (v.report) this.logger.warn(v.report);
  }

  private observerFailed(observer: InboundRejectionObserver, err: unknown): void {
    const name = observer.constructor?.name ?? 'anonymous observer';
    const state = this.observerFailures.get(name) ?? { count: 0, lastLoggedAt: 0 };
    state.count += 1;
    const now = Date.now();
    if (now - state.lastLoggedAt >= AllExceptionsFilter.OBSERVER_LOG_INTERVAL_MS) {
      // The error's MESSAGE only, never the rejection: the payload is a stranger's request and has no business
      // in our log a second time (§5.3). The suppressed count is what makes a rate limit honest.
      const suppressed = state.count - 1;
      this.logger.warn(
        `inbound-rejection observer ${name} failed${suppressed > 0 ? ` (${suppressed} more since the last report)` : ''}: `
        + `${err instanceof Error ? err.message : String(err)}`,
      );
      state.lastLoggedAt = now;
      state.count = 0;
    }
    this.observerFailures.set(name, state);
  }


  catch(original: unknown, host: ArgumentsHost): void {
    const exception = azureErrorAsHttp(original);
    const res = host.switchToHttp().getResponse<Response>();
    const requestId = currentRequestId();

    const isHttp = exception instanceof HttpException;
    // Honor a NON-Nest error's status+message ONLY when http-errors marked it
    // client-safe (`expose === true`) — covers the CSRF ForbiddenError and
    // body-parser's PayloadTooLargeError / parse errors (all http-errors, expose:true),
    // but NOT an internal/SDK error (no expose flag → stays a generic 500, so a real
    // failure can neither be downgraded to a 4xx nor leak its message).
    const e = exception as { status?: unknown; statusCode?: unknown; expose?: unknown; message?: unknown };
    const exposedStatus: number | undefined =
      e?.expose === true
        ? typeof e.status === 'number'
          ? e.status
          : typeof e.statusCode === 'number'
            ? e.statusCode
            : undefined
        : undefined;
    const status = isHttp ? exception.getStatus() : exposedStatus ?? HttpStatus.INTERNAL_SERVER_ERROR;

    /**
     * PUBLISH the rejection — after the status is known, and never in a way a subscriber can influence.
     *
     * A rejection observed here is the ONLY record that a request the handler never saw ever existed. But a
     * subscriber that throws or hangs must not turn a 400 into something worse, so this runs on a microtask,
     * each call is guarded, and every result is ignored. The filter publishes a fact; it does not wait for
     * anyone's opinion about it (review, 2026-08-31).
     */
    /**
     * NOTHING here runs when there is no subscriber — including reading the request.
     *
     * The first version fetched it unconditionally for the publish-once check, and broke two existing tests whose
     * fake host provides only `getResponse`: a filter that demands more of its host than it did before is a
     * behaviour change to every caller, not only to the new path (2026-08-31).
     *
     * PUBLISH AT MOST ONCE PER REQUEST. Two publications become two rows in any subscriber that writes one, and
     * each write mints its own id, so nothing downstream could deduplicate them. The mark means "dispatch
     * attempted" — never "persisted", which is a subscriber's own business.
     */
    const reqForMarks = this.observers.length > 0 ? (host.switchToHttp().getRequest<object>() ?? null) : null;
    const alreadyPublished = reqForMarks !== null && typeof reqForMarks === 'object'
      && snapshotInboundMarks(reqForMarks).includes(REJECTION_PUBLISHED);
    if (reqForMarks !== null && !alreadyPublished) {
      markInboundRequest(reqForMarks, REJECTION_PUBLISHED);
      const req = reqForMarks as { method?: string; originalUrl?: string; url?: string; headers?: Record<string, string | string[] | undefined> };
      const rejection: InboundRejection = {
        requestId,
        method: req?.method ?? '',
        url: req?.originalUrl ?? req?.url ?? '',
        status,
        // COPIES, values included. `Object.freeze({...headers})` froze only the outer object, leaving any
        // ARRAY value aliasing the live request — an observer mutating it would change the request too. Node
        // headers can legitimately be arrays, so each one is copied and frozen in turn.
        // A NULL-PROTOTYPE record, values copied and frozen in turn. `Object.freeze` is shallow by definition,
        // so the first version left array values aliasing the live request; a plain object also leaves its
        // prototype reachable and mutable through `Object.getPrototypeOf`. Neither is a snapshot.
        headers: Object.freeze(Object.assign(Object.create(null) as Record<string, unknown>, Object.fromEntries(
          Object.entries(req?.headers ?? {}).map(([k, v]) => [k, Array.isArray(v) ? Object.freeze([...v]) : v]),
        ))) as Readonly<Record<string, string | readonly string[] | undefined>>,
        marks: snapshotInboundMarks(req as object),
        at: new Date(),
      };
      queueMicrotask(() => {
        for (const o of this.observers) {
          try {
            // BOTH failure shapes. The `try` catches a synchronous throw; a subscriber may also hand back a
            // rejected promise, which the `void` return type used to let through unobserved — a warning at best
            // and, under some Node settings, a crash (review, 2026-08-31).
            //
            // AND the cost is MEASURED between these two clock reads, which is the subscriber's SYNCHRONOUS
            // portion — the interval before it yields, and exactly the part that holds up everything else on this
            // loop. (Not THIS response: it is written below, before this callback runs — measured in
            // all-exceptions.filter.latency.spec.ts.) Containing exceptions was never containing CPU; this is what
            // makes the port's "MUST NOT block the event loop" observable instead of merely written down. It REPORTS,
            // it does not PREVENT: preventing needs the work off this thread entirely (finding
            // `inbound-rejection-latency-isolation`, whose remaining half stays open and is recorded as open).
            //
            // WALL-CLOCK, deliberately (2026-09-22). Billing min(wall, CPU) was tried to keep a loaded process's
            // descheduling off the subscriber, and was withdrawn: a subscriber that WAITS synchronously — execSync,
            // a sync file read, Atomics.wait — holds the loop while using almost no CPU, and was hidden entirely
            // (measured: a 50ms Atomics.wait billed 0.1ms). A spurious warning under heavy load costs one
            // rate-limited log line; a hidden blocking subscriber costs every request on the loop.
            //
            // MEASURED IN `finally` (independent pass S-F4, 2026-09-24): the cost used to be read after the call, so a
            // subscriber that blocked and then THREW jumped over the measurement — its failure was logged, the twenty
            // milliseconds it held were not. The point of this bracket is the time held, which a throw does not give back.
            const startedNs = process.hrtime.bigint();
            try {
              const settled = Promise.resolve(o.onRejected(rejection));
              void settled.catch((e: unknown) => this.observerFailed(o, e));
            } finally {
              this.observerCost(o, process.hrtime.bigint() - startedNs);
            }
          } catch (e) { this.observerFailed(o, e); }
        }
      });
    }

    // Log the FULL error server-side (with the id); never return raw 5xx detail to the client.
    const raw = original instanceof Error ? original.stack ?? original.message : String(original); // the original, not the mapped answer
    const log = `[${requestId ?? 'no-req-id'}] ${status} ${raw}`;
    if (status >= 500) this.logger.error(log);
    else this.logger.warn(log);

    let envelope: string | object;
    if (isHttp) {
      envelope = exception.getResponse();
    } else if (exposedStatus !== undefined && typeof e.message === 'string') {
      envelope = e.message; // http-errors expose:true → message is client-safe
    } else {
      envelope = 'Internal server error'; // never leak a 5xx internal
    }
    const body = typeof envelope === 'string' ? { statusCode: status, message: envelope } : { ...(envelope as object) };
    res.status(status).json({ ...body, requestId });
  }
}
