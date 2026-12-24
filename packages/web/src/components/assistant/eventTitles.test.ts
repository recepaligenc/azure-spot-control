import { describe, expect, it } from 'vitest';
import { ORGANISATION_TITLE, historyEventTitle, notificationTitle, type EventMachine } from './eventTitles';

// UI-F-007 (kept): every Events row is titled by the machine it is about, or "Organisation" — never by its category and
// never "A machine". The category is a separate label, so it must not leak into the title.

const web: EventMachine = { id: 'vm-1', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/web-01', name: 'Web box' };
const web2: EventMachine = { id: 'vm-2', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/web-01-gpu', name: 'web-01-gpu' };
const byAzureId = new Map([web, web2].map((v) => [v.azureId, v]));

describe('Events row title rule', () => {
  it('an eviction-history event: the listed machine by name, else the name the event carries, else Organisation', () => {
    expect(historyEventTitle(web.azureId, byAzureId)).toEqual({ title: 'Web box', vmId: 'vm-1' });
    const gone = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/old-runner';
    expect(historyEventTitle(gone, byAzureId)).toEqual({ title: 'old-runner', vmId: null });
    expect(historyEventTitle(null, byAzureId)).toEqual({ title: ORGANISATION_TITLE, vmId: null });
    expect(historyEventTitle(undefined, byAzureId)).toEqual({ title: ORGANISATION_TITLE, vmId: null });
  });

  it('a notification: the listed machine its sentence starts with (whole name, longest wins), else Organisation', () => {
    // The server starts a machine notice with the Azure name; the title is the machine's platform name.
    expect(notificationTitle('web-01: stop classified as evicted (final).', [web, web2])).toEqual({ title: 'Web box', vmId: 'vm-1' });
    expect(notificationTitle('web-01-gpu is capacity-blocked (no spot capacity) — retrying', [web, web2])).toEqual({ title: 'web-01-gpu', vmId: 'vm-2' });
    expect(notificationTitle('Web box will sleep in 5 min (idle) — keep awake?', [web])).toEqual({ title: 'Web box', vmId: 'vm-1' });
    // Budgets, cost spikes and account notices concern no single machine — and an account name is not a machine name.
    for (const text of ['Budget exceeded — spend is 1,240 of the 1,000 USD target.', 'Cost spike — daily spend jumped',
      'acme-eu: Cost Management Reader missing — cost degraded', 'web-010: a different machine']) {
      expect(notificationTitle(text, [web, web2])).toEqual({ title: ORGANISATION_TITLE, vmId: null });
    }
    expect(notificationTitle('web-01: evicted', [])).toEqual({ title: ORGANISATION_TITLE, vmId: null });
  });

  it('a notification that names its machine (UI-F-010): the field wins over the sentence, listed or not', () => {
    // Listed: its listed name and platform id, even though the sentence starts with another listed machine's name.
    expect(notificationTitle('web-01-gpu: evicted', [web, web2], { vmId: 'vm-1', vmName: 'Web box' })).toEqual({ title: 'Web box', vmId: 'vm-1' });
    // Not in the list: the name the notification carries — no longer "Organisation".
    expect(notificationTitle('ci-runner: legacy eviction report; cause unverified', [web, web2], { vmName: 'ci-runner' }))
      .toEqual({ title: 'ci-runner', vmId: null });
  });
});
