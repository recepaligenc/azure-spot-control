/**
 * Spec for AzureEventSource (the Azure realization of the ProviderEventAdapter seam under providers/azure). It WRAPS
 * the EXISTING `mt-events/azure-event-adapter.ts` normalization (unchanged) so a seam consumer reaches the whole
 * provider seam from one module, mirroring the AWS/GCP adapters. It must preserve the existing adapter's
 * hostile-safe behavior verbatim: never throw on a garbage body, mark a grammar-invalid id malformed, never follow
 * a URL (SSRF), never let __proto__ pollute, and surface the subscription-validation handshake code.
 */
import { AzureEventSource } from './azure-event-source';

const SUB = '11111111-1111-1111-1111-111111111111';
const VM_ID = `/subscriptions/${SUB}/resourceGroups/rg-dev/providers/Microsoft.Compute/virtualMachines/box-1`;

const evt = (over: Record<string, unknown> = {}) => ({
  id: 'evid-1',
  eventTime: '2026-06-29T12:00:00Z',
  subject: VM_ID,
  data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded' },
  ...over,
});

describe('AzureEventSource.normalizeBatch — delegate to the existing Azure adapter (one seam surface)', () => {
  it('normalizes a well-formed Event Grid batch into the v1+v2 id fields', () => {
    const out = new AzureEventSource().normalizeBatch([evt()]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      providerEventId: 'evid-1',
      boxResourceId: VM_ID,
      accountScopeId: SUB,
      vmAzureId: VM_ID,
      subscriptionId: SUB,
    });
    expect(out[0].malformed).toBeUndefined();
  });

  it('marks a grammar-invalid id malformed (T6 — traversal/free-form never reaches the store)', () => {
    const out = new AzureEventSource().normalizeBatch([evt({ subject: '../../etc/passwd' })]);
    expect(out[0].malformed).toBe(true);
  });

  it('is hostile-safe: a non-array body → [] (no throw)', () => {
    expect(new AzureEventSource().normalizeBatch({ not: 'an array' })).toEqual([]);
    expect(new AzureEventSource().normalizeBatch('garbage')).toEqual([]);
    expect(new AzureEventSource().normalizeBatch(null)).toEqual([]);
  });

  it('never lets a __proto__ key in the payload pollute the prototype (T6)', () => {
    const malicious = JSON.parse('[{"id":"x","subject":"y","data":{"__proto__":{"polluted":true}}}]');
    new AzureEventSource().normalizeBatch(malicious);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('AzureEventSource.extractValidationCode — the Event Grid subscription-validation handshake', () => {
  it('returns the validationCode for a SubscriptionValidationEvent (never fetches validationUrl — SSRF)', () => {
    const batch = [
      {
        eventType: 'Microsoft.EventGrid.SubscriptionValidationEvent',
        data: { validationCode: 'abc-123', validationUrl: 'https://evil.example/x' },
      },
    ];
    expect(new AzureEventSource().extractValidationCode(batch)).toBe('abc-123');
  });

  it('returns null for an ordinary lifecycle batch (no handshake)', () => {
    expect(new AzureEventSource().extractValidationCode([evt()])).toBeNull();
  });
});
