import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Correlation/request id (§3.7): one id per inbound request, threaded through the
 * request lifecycle via AsyncLocalStorage so any service/log/error handler can stamp
 * it without passing it around. Accepts a caller-supplied `x-request-id` (so a trace
 * spans hops) or mints one; always echoed back on the response.
 */
interface RequestContext {
  requestId: string;
}

const als = new AsyncLocalStorage<RequestContext>();

/** The current request's id, or undefined outside a request (e.g. the reconcile loop). */
export function currentRequestId(): string | undefined {
  return als.getStore()?.requestId;
}

const HEADER = 'x-request-id';

/** Express middleware: establish the id, echo it, and run the request inside the ALS scope. */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const supplied = req.headers[HEADER];
  // SANITIZE a caller-supplied id: bound the length and restrict the charset before it
  // is echoed/logged. This kills log-injection (control chars), unbounded reflection,
  // and a `setHeader` throw on a CRLF/NUL value (which would escape before the ALS scope).
  const raw = (Array.isArray(supplied) ? supplied[0] : supplied) ?? '';
  const requestId = raw.slice(0, 128).replace(/[^A-Za-z0-9._:-]/g, '') || randomUUID();
  res.setHeader(HEADER, requestId);
  als.run({ requestId }, () => next());
}
