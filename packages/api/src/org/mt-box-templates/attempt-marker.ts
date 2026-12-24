import { HttpException } from '@nestjs/common';

/**
 * `attempt: 'none'` (design §3.2, R4-04/R5-03): the marker carried in the structured body of a rejection that happened
 * BEFORE any attempt row or reservation existed — a 400 validation error, a 402 cap, a 409 name taken. It is the ONLY signal
 * (besides a `failed-safely` answer) that ends the client's create journal: a body without it KEEPS the journal.
 *
 * It is applied ONLY by the create path's pre-reservation checks, never to a replay answer (a replay is about an attempt that
 * exists) and never to anything raised after the reservation. `withNoAttempt` returns a NEW exception with the same status;
 * a string or message-only body is lifted into the structured shape the filter expects.
 */
export function withNoAttempt(ex: HttpException): HttpException {
  const status = ex.getStatus();
  const raw = ex.getResponse();
  const body: Record<string, unknown> = typeof raw === 'string' ? { statusCode: status, message: raw } : { ...(raw as Record<string, unknown>) };
  return new HttpException({ ...body, attempt: 'none' }, status);
}

/** True when a thrown exception carries the pre-reservation marker. */
export function hasNoAttemptMarker(ex: unknown): boolean {
  if (!(ex instanceof HttpException)) return false;
  const raw = ex.getResponse();
  return typeof raw === 'object' && raw !== null && (raw as { attempt?: unknown }).attempt === 'none';
}
