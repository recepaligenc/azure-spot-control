import { AzureEventAdapter } from './azure-event-adapter';
import {
  AwsEventAdapter,
  GcpEventAdapter,
  boxResourceIdOf,
  accountScopeIdOf,
  type NormalizedProviderEvent,
} from './provider-event-adapter';

describe('AzureEventAdapter — normalize a raw Event Grid / Activity-Log batch into N events (design §3 provider seam)', () => {
  const adapter = new AzureEventAdapter();

  it('extracts the provider event id, vmAzureId, subscriptionId, eventTime, operation, status', () => {
    const out = adapter.normalizeBatch([
      {
        id: 'eg-evt-1',
        eventTime: '2026-06-29T12:00:00Z',
        subject: '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box',
        data: {
          operationName: 'Microsoft.Compute/virtualMachines/deallocate/action',
          status: 'Succeeded',
          resourceHealthReason: 'Preempted',
          claims: { appid: 'caller-app' },
        },
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      providerEventId: 'eg-evt-1',
      subscriptionId: 'sub-1',
      vmAzureId: '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box',
      operation: 'Microsoft.Compute/virtualMachines/deallocate/action',
      status: 'Succeeded',
      resourceHealthReason: 'Preempted',
    });
    expect(out[0].eventTime).toBe('2026-06-29T12:00:00Z');
  });

  // v2 CONTRACT (M5.3, design F1): the Azure adapter populates BOTH the cloud-agnostic `boxResourceId`/`accountScopeId`
  // AND the v1 Azure aliases `vmAzureId`/`subscriptionId` (the SAME values) during the compat-shim window — so an
  // existing Azure consumer reading `vmAzureId` keeps working byte-for-byte while new consumers read the v2 names.
  it('populates BOTH the v2 cloud-agnostic fields AND the v1 Azure aliases (additive, back-compat)', () => {
    const vmId = '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
    const out = adapter.normalizeBatch([
      { id: 'eg-evt-1', eventTime: '2026-06-29T12:00:00Z', subject: vmId, data: { operationName: 'op', status: 'Succeeded' } },
    ]);
    const ev = out[0];
    expect(ev.boxResourceId).toBe(vmId);
    expect(ev.accountScopeId).toBe('sub-1');
    // the v1 aliases carry the identical values (back-compat)
    expect(ev.vmAzureId).toBe(vmId);
    expect(ev.subscriptionId).toBe('sub-1');
    // the accessors resolve the v2 field
    expect(boxResourceIdOf(ev)).toBe(vmId);
    expect(accountScopeIdOf(ev)).toBe('sub-1');
  });

  it('the accessors fall back to the v1 alias when only the v1 field is set (compat-shim window)', () => {
    // a synthetic pre-migration event that carries ONLY the v1 names (no v2 field) — the accessor still resolves it.
    const v1Only = { vmAzureId: 'arm-id', subscriptionId: 'sub-x' } as unknown as NormalizedProviderEvent;
    expect(boxResourceIdOf(v1Only)).toBe('arm-id');
    expect(accountScopeIdOf(v1Only)).toBe('sub-x');
  });

  it('fans out a BATCH into N independent normalized events (codex M10 — per-event processing)', () => {
    const out = adapter.normalizeBatch([
      { id: 'a', subject: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/x', data: { operationName: 'op', status: 'Succeeded' } },
      { id: 'b', subject: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/y', data: { operationName: 'op', status: 'Succeeded' } },
    ]);
    expect(out.map((e) => e.providerEventId)).toEqual(['a', 'b']);
  });

  it('marks an event with a MISSING id or subject as malformed (validated, not silently passed)', () => {
    const out = adapter.normalizeBatch([{ id: '', data: {} }, { subject: '/subscriptions/s/...', data: {} }]);
    expect(out.every((e) => e.malformed)).toBe(true);
  });

  it('marks a NON-EMPTY but GRAMMAR-INVALID vmAzureId as malformed (T6 — not merely "non-empty")', () => {
    const out = adapter.normalizeBatch([
      { id: 'a', subject: '../../etc/passwd', data: { operationName: 'op', status: 'Succeeded' } }, // traversal
      { id: 'b', subject: 'just-a-word', data: { operationName: 'op', status: 'Succeeded' } }, // free-form
      { id: 'c', subject: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/blobs/x', data: { operationName: 'op', status: 'Succeeded' } }, // not a VM id
    ]);
    expect(out.map((e) => e.malformed)).toEqual([true, true, true]);
  });

  it('accepts a WELL-FORMED Microsoft.Compute/virtualMachines id (the grammar gate passes the real shape)', () => {
    const out = adapter.normalizeBatch([
      { id: 'ok', subject: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box', data: { operationName: 'op', status: 'Succeeded' } },
    ]);
    expect(out[0].malformed).toBeUndefined();
  });

  it('rejects a non-array batch body without throwing (returns empty)', () => {
    expect(adapter.normalizeBatch(null as never)).toEqual([]);
    expect(adapter.normalizeBatch({} as never)).toEqual([]);
  });

  it('does NOT crash or pollute the prototype on a __proto__-laden payload (T6)', () => {
    const out = adapter.normalizeBatch([
      { id: 'p', subject: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/z', data: { operationName: 'op', status: 'Succeeded', __proto__: { polluted: true } } as never },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(out).toHaveLength(1);
  });

  it('detects a SubscriptionValidationEvent in the batch (the Event-Grid-schema validation handshake)', () => {
    const code = adapter.extractValidationCode([
      { id: 'v', eventType: 'Microsoft.EventGrid.SubscriptionValidationEvent', data: { validationCode: 'the-code', validationUrl: 'https://evil/validate' } },
    ]);
    expect(code).toBe('the-code');
  });

  it('extractValidationCode returns null for a normal (non-validation) batch', () => {
    const code = adapter.extractValidationCode([{ id: 'n', eventType: 'Notification', data: {} }]);
    expect(code).toBeNull();
  });
});

describe('AwsEventAdapter / GcpEventAdapter — MOCKED seams, not wired live (design §3 / §9)', () => {
  it('AWS adapter is explicitly not-wired-live and throws if invoked (a guard, not a silent stub)', () => {
    expect(() => new AwsEventAdapter().normalizeBatch([])).toThrow(/not wired live/i);
  });

  it('GCP adapter is explicitly not-wired-live and throws if invoked (a guard, not a silent stub)', () => {
    expect(() => new GcpEventAdapter().normalizeBatch([])).toThrow(/not wired live/i);
  });
});
