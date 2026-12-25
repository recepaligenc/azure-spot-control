import type { EventSourceView, IngestAuthMode, DeliveryOutcomeV1 } from '@idlezero/contracts';

/**
 * How the event-source screen names a source's state (owner decision D4 = concept B, 2026-09-09).
 *
 * Three states, from the two facts the server keeps — `status` and `lastValidatedAt` — and nothing else. Validation
 * proves only that Azure reached this webhook. It does not prove both required Azure subscriptions exist, or that
 * either will deliver an eviction. The last DELIVERY time is deliberately NOT part of the state: a quiet source
 * may have nothing to report. It is shown beside the state as information.
 */
export interface SourceState { label: string; color: 'green' | 'yellow' | 'gray'; detail: string }

export function sourceState(s: Pick<EventSourceView, 'status' | 'lastValidatedAt'>): SourceState {
  if (s.status === 'disabled') {
    return { label: 'Disabled', color: 'gray', detail: 'Deliveries to this endpoint are refused.' };
  }
  if (!s.lastValidatedAt) {
    return {
      label: 'Awaiting validation',
      color: 'yellow',
      detail: 'Webhook created, but Azure has not validated this endpoint. Create the Event Grid subscriptions that point at it.',
    };
  }
  return { label: 'Endpoint validated', color: 'green', detail: 'Azure validated this webhook. The app has not verified that both required Azure event subscriptions are installed.' };
}

/** The authentication mode in the customer's words. */
export function authLabel(mode: IngestAuthMode): string {
  switch (mode) {
    case 'eventgrid-entra': return 'Entra token';
    case 'eventgrid-secret': return 'Shared secret';
    case 'hmac-relay': return 'Signed relay';
  }
}

/** Whether a source carries a key that can be rotated — an Entra source has none (the token IS the proof). */
export const hasRotatableKey = (mode: IngestAuthMode): boolean => mode !== 'eventgrid-entra';

export function outcomeLabel(o: DeliveryOutcomeV1): { label: string; color: 'green' | 'blue' | 'red' | 'orange' } {
  switch (o) {
    case 'accepted': return { label: 'Accepted', color: 'green' };
    case 'validated': return { label: 'Validation', color: 'blue' };
    case 'rejected': return { label: 'Refused', color: 'red' };
    case 'error': return { label: 'Error', color: 'orange' };
  }
}

/** Plain words for the refusal codes the ingest route returns; an unknown code is shown as itself, never hidden. */
const REJECT_WORDS: Record<string, string> = {
  BAD_AUTH: 'the key or token did not match',
  RATE_LIMITED: 'too many deliveries — slowed down',
  UNKNOWN_ENDPOINT: 'no such endpoint',
  BODY_TOO_LARGE: 'the delivery was too large',
  REPLAY_STALE: 'the delivery was too old to accept',
  SUB_MISMATCH: 'sent by an Event Grid subscription this source does not accept',
};
export const rejectWords = (code: string | undefined): string | null => (code ? REJECT_WORDS[code] ?? code : null);
