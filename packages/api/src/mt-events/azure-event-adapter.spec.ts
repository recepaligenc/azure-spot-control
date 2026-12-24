import { AzureEventAdapter } from './azure-event-adapter';


/**
 * The REAL Azure envelopes, verified against Azure's own topic-type registry (2026-08-08): there is no
 * `Microsoft.Compute` system topic, so a `.../virtualMachines/preempted` event type does not exist. These pin the two
 * shapes that DO arrive — the second of which the adapter used to discard as malformed.
 */
describe('the two envelopes Azure actually publishes', () => {
  const adapter = new AzureEventAdapter();
  const VM = '/subscriptions/0a0a0a02-1111-4111-8111-0a0a0a0a0a02/resourceGroups/spotctl-test-rg/providers/Microsoft.Compute/virtualMachines/spot-dev-01';

  it('shape 1 — the Activity-Log envelope still normalizes (no regression)', () => {
    const [ev] = adapter.normalizeBatch([{
      id: 'a1', subject: VM, eventType: 'Microsoft.Resources.ResourceActionSuccess',
      eventTime: '2026-08-08T17:00:00Z',
      data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded', claims: { appid: 'app-1' } },
    }]);
    expect(ev.malformed).toBeFalsy();
    expect(ev.boxResourceId).toBe(VM);
    expect(ev.operation).toBe('Microsoft.Compute/virtualMachines/deallocate/action');
    expect(ev.callerAppId).toBe('app-1');
    expect(ev.resourceHealth).toBeUndefined();
  });

  it('shape 2 — the HealthResources envelope is no longer DISCARDED as malformed', () => {
    // Its `subject` is the availability-status path, not the machine. Judged on `subject` alone this fails the VM-id
    // grammar and was thrown away before classification — silently killing webhook eviction detection entirely.
    const [ev] = adapter.normalizeBatch([{
      id: 'h1',
      subject: `${VM}/providers/Microsoft.ResourceHealth/availabilityStatuses/current`,
      eventType: 'Microsoft.ResourceNotifications.HealthResources.AvailabilityStatusChanged',
      eventTime: '2026-08-08T17:00:00Z',
      data: {
        resourceInfo: {
          name: 'current',
          properties: {
            targetResourceId: VM,
            targetResourceType: 'Microsoft.Compute/virtualMachines',
            previousAvailabilityState: 'Available',
            availabilityState: 'Unavailable',
            reasonType: 'Unplanned',
          },
        },
      },
    }]);
    expect(ev.malformed).toBeFalsy();
    expect(ev.boxResourceId).toBe(VM); // resolved from targetResourceId, NOT from subject
    expect(ev.subscriptionId).toBe('0a0a0a02-1111-4111-8111-0a0a0a0a0a02');
    expect(ev.resourceHealthReason).toBe('Unplanned'); // reaches the classifier instead of being lost
    expect(ev.resourceHealth).toEqual({ reason: null, reasonType: 'Unplanned', summary: null });
  });

  it('the flat reason still wins when both are present — no behaviour change for shape 1', () => {
    const [ev] = adapter.normalizeBatch([{
      id: 'b1', subject: VM, eventTime: '2026-08-08T17:00:00Z',
      data: { resourceHealthReason: 'preempted', resourceInfo: { properties: { reasonType: 'Unplanned' } } },
    }]);
    expect(ev.resourceHealthReason).toBe('preempted');
    expect(ev.resourceHealth).toEqual({ reason: 'preempted', reasonType: 'Unplanned', summary: null });
  });

  it('keeps reason/reasonType/summary separate and bounded, preserving the legacy flat compatibility value', () => {
    const [ev] = adapter.normalizeBatch([{
      id: 'separate', subject: VM, eventTime: '2026-08-08T17:00:00Z',
      data: { resourceInfo: { properties: { reason: 'maintenance', reasonType: 'preempted', summary: 'x'.repeat(300) + '\nsecret-control' } } },
    }]);
    expect(ev.resourceHealthReason).toBe('maintenance');
    expect(ev.resourceHealth).toEqual({ reason: 'maintenance', reasonType: 'preempted', summary: 'x'.repeat(256) });
    const [summaryOnly] = adapter.normalizeBatch([{ id: 'summary-only', subject: VM,
      data: { resourceInfo: { properties: { summary: 'preempted' } } } }]);
    expect(summaryOnly.resourceHealthReason).toBe('preempted'); // Compatibility only; durable cause must use the separate fields.
    expect(summaryOnly.resourceHealth).toEqual({ reason: null, reasonType: null, summary: 'preempted' });
  });

  it('a health envelope with NO target resource id is still malformed — no guessing', () => {
    const [ev] = adapter.normalizeBatch([{
      id: 'h2', subject: '/providers/Microsoft.ResourceHealth/availabilityStatuses/current',
      data: { resourceInfo: { properties: { availabilityState: 'Unavailable' } } },
    }]);
    expect(ev.malformed).toBe(true);
  });
});
