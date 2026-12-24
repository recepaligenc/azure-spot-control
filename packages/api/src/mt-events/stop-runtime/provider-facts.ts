import type { NormalizedProviderEvent } from '../provider-event-adapter';
import { causeDigest, normalizedCause, type CauseFacts } from './normalization';

export interface AzureCauseFacts {
  facts: CauseFacts[];
  sourceDigest: string;
  limitations: ('legacy-health-fields-unseparated' | 'invalid-occurrence-or-facts' | 'no-supported-cause')[];
}
/** Pure translation ONLY. The caller must first verify the bound source/account/nonce and resolve the principal. */
export function factsFromAzureEvent(event: NormalizedProviderEvent, caller: 'app' | 'customer' | 'absent'): AzureCauseFacts {
  const facts: CauseFacts[] = [], limitations: AzureCauseFacts['limitations'] = [];
  const sourceDigest = causeDigest(event);
  if (typeof event.operation === 'string' && event.operation.length) {
    const operation = event.operation.toLowerCase();
    const verb = operation.endsWith('/deallocate/action') ? 'deallocate' : operation.endsWith('/poweroff/action') ? 'powerOff'
      : operation.endsWith('/start/action') ? 'start' : operation.endsWith('/delete') ? 'delete' : 'other';
    const rawStatus = typeof event.status === 'string' ? event.status.toLowerCase() : '';
    const status = rawStatus === 'succeeded' ? 'Succeeded' : rawStatus === 'failed' ? 'Failed' : 'other';
    facts.push({ kind: 'operation', occurredAt: event.eventTime, operation: { verb, status, caller } });
  }
  if (event.resourceHealth !== undefined) facts.push({ kind: 'health', occurredAt: event.eventTime, health: event.resourceHealth });
  else if (event.resourceHealthReason) limitations.push('legacy-health-fields-unseparated');
  if (!facts.length) return { facts: [], sourceDigest, limitations: [...limitations, 'no-supported-cause'] };
  try {
    return { facts: facts.map(fact => {
      const checked = normalizedCause({ ...fact, evidenceKey: 'provider-validation', ingestSeq: 1,
        ingestedAt: '9999-12-31T23:59:59.999Z', ownership: 'unknown', priority: null }, { status: 'unresolved', reason: 'provider-validation' });
      return { kind: checked.kind, occurredAt: checked.occurredAt, ...(checked.operation ? { operation: checked.operation } : {}),
        ...(checked.health ? { health: checked.health } : {}), ...(checked.worker ? { worker: checked.worker } : {}) };
    }), sourceDigest, limitations };
  } catch {
    return { facts: [], sourceDigest, limitations: [...limitations, 'invalid-occurrence-or-facts'] };
  }
}
