import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMockFetch, resetMockState, setRole } from '@idlezero/web-mock';

/**
 * The BROWSER path through the mock — the one the demo and the visual harness use (2026-09-19).
 *
 * It used to pass only the pathname to the handlers, while every test called them with the query, so each route
 * that reads a query behaved differently in the browser than under test. Found by looking at the event-source
 * drawer: it listed another source's deliveries, because `endpointId` never arrived. These go through the
 * installed fetch, not through `handle`, because that is exactly the difference being pinned.
 */
describe('installMockFetch forwards the query string to the handlers', () => {
  const original = window.fetch;
  afterEach(() => { window.fetch = original; resetMockState(); vi.useRealTimers(); });

  it('an event source\'s delivery log contains ONLY that source\'s deliveries', async () => {
    setRole('admin');
    installMockFetch();
    const res = await window.fetch('/api/mt/event-sources/deliveries?endpointId=es_9c05e6ab27d1');
    const page = await res.json() as { rows: { endpointId: string }[]; sourceFiltered: boolean };
    expect(page.sourceFiltered).toBe(true);
    expect(page.rows.length).toBeGreaterThan(0);
    expect(page.rows.every((r) => r.endpointId === 'es_9c05e6ab27d1')).toBe(true);
  });

  it('a query value changes the answer (region), and a route still matches with one attached', async () => {
    installMockFetch();
    const east = await (await window.fetch('/api/mt/cost/sizes?region=eastus')).json();
    const west = await (await window.fetch('/api/mt/cost/sizes?region=westeurope')).json();
    expect(JSON.stringify(east)).not.toBe(JSON.stringify(west));
  });
});

/**
 * UI-F-016 — a 204 through the BROWSER path. Handlers answered 204 with a body (`null` → "null"), and a browser Response
 * refuses a body on a null-body status, so every such route failed in the running mock while `handle`-level tests stayed
 * green (account removal, idle-policy revert). The fix is in the one place that builds the Response.
 */
describe('installMockFetch answers a null-body status without a body (UI-F-016)', () => {
  const original = window.fetch;
  afterEach(() => { window.fetch = original; resetMockState(); });

  it('removing a cloud account answers 204 with an empty body, and the account is gone from the list', async () => {
    setRole('admin');
    installMockFetch();
    const res = await window.fetch('/api/mt/accounts/ac3', { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    const after = await (await window.fetch('/api/mt/accounts')).json() as { id: string }[];
    expect(after.map((a) => a.id)).not.toContain('ac3');
  });
});
