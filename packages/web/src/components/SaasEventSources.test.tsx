import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications, cleanNotifications } from '@mantine/notifications';
import { VERIFIABLE_INGEST_AUTH_MODES, type EventDeliveryRowV1, type EventSourceView } from '@idlezero/contracts';

vi.mock('../api', () => ({
  api: {
    mt: {
      accounts: vi.fn(),
      eventSources: { list: vi.fn(), deliveries: vi.fn(), prerequisites: vi.fn(), create: vi.fn(), rotateKey: vi.fn(), disable: vi.fn() },
    },
  },
}));
import { api } from '../api';
import { SaasEventSources } from './SaasEventSources';

const mt = api.mt as unknown as {
  accounts: ReturnType<typeof vi.fn>;
  eventSources: Record<'list' | 'deliveries' | 'prerequisites' | 'create' | 'rotateKey' | 'disable', ReturnType<typeof vi.fn>>;
};
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const src = (endpointId: string, accountId: string, over: Partial<EventSourceView> = {}): EventSourceView => ({
  v: 1, endpointId, orgId: 'o1', accountId, provider: 'azure', subscriptionId: 's', authMode: 'eventgrid-secret',
  expectedSubscriptionName: null, status: 'active', createdAt: ago(600), lastDeliveryAt: ago(3), lastValidatedAt: ago(500),
  webhookPath: `/ingest/azure/${endpointId}`, ...over,
});
const row = (id: string, minutesAgo: number, over: Partial<EventDeliveryRowV1> = {}): EventDeliveryRowV1 => ({
  _id: id, receivedAt: ago(minutesAgo), provider: 'azure', endpointId: 'es1', httpStatus: 200, outcome: 'accepted',
  headers: { values: { 'content-type': 'application/json' }, present: { 'x-spot-secret': true }, droppedCount: 1 },
  body: { text: '[]', truncated: false, bytes: 2 }, actions: [{ action: 'evicted', vmAzureId: '/x/y/virtualMachines/box-a' }], durationMs: 12,
  eventsTotal: 1, accepted: 1, deduped: 0, ...over,
});

function renderAs(role: 'admin' | 'operator' = 'admin') {
  return render(<MantineProvider><Notifications /><SaasEventSources role={role} /></MantineProvider>);
}

beforeEach(() => {
  mt.accounts.mockResolvedValue([{ id: 'ac1', name: 'fabrikam' }, { id: 'ac2', name: 'dev-sandbox' }, { id: 'ac3', name: 'fresh-account' }]);
  mt.eventSources.list.mockResolvedValue([
    src('es1', 'ac1'),
    src('es2', 'ac2', { lastDeliveryAt: null }), // endpoint validated, nothing ever arrived — the quiet case
    src('es3', 'ac2', { status: 'disabled' }),
  ]);
  mt.eventSources.deliveries.mockResolvedValue({ rows: [row('evt-000000000000000000000001', 2)], hasMore: false, scope: 'tenant-attributed', sourceFiltered: true });
  mt.eventSources.prerequisites.mockResolvedValue({ v: 1, provider: 'Microsoft.EventGrid', accountId: 'ac3', verdict: 'registered', action: null, reason: null, failure: null, observedAt: ago(1) });
});
afterEach(() => { vi.clearAllMocks(); cleanNotifications(); });

describe('SaasEventSources — concept B (list + detail drawer)', () => {
  it('lists every source without treating endpoint validation as proof of both Azure subscriptions', async () => {
    renderAs();
    const quiet = (await screen.findAllByText('dev-sandbox'))[0].closest('tr')!;
    expect(within(quiet).getByText('Endpoint validated')).toBeTruthy();
    expect(within(quiet).getByText('none yet')).toBeTruthy();
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.getByText('Azure setup has two subscriptions')).toBeTruthy();
    expect(screen.getByText(/Endpoint validation alone does not prove/)).toBeTruthy();
    expect(screen.getByText(/information, not a health signal/)).toBeTruthy();
    // two sources on one account are two DIFFERENT accessible names
    const names = screen.getAllByRole('button', { name: /^Open event source for dev-sandbox/ }).map((b) => b.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(names.length);
  });

  it('with no cloud account there is nothing to add a source to — the button says so instead of opening an empty form', async () => {
    mt.accounts.mockResolvedValue([]);
    mt.eventSources.list.mockResolvedValue([]);
    renderAs('admin');
    expect(await screen.findByText(/No cloud accounts yet/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add source' })).toBeDisabled();
  });

  it('first run is a row per account without a source, with the next step on it (admin) or who can take it', async () => {
    const { unmount } = renderAs('admin');
    expect(await screen.findByRole('button', { name: 'Connect events for fresh-account' })).toBeTruthy();
    unmount();
    renderAs('operator');
    const r = (await screen.findByText('fresh-account')).closest('tr')!;
    expect(within(r).getByText('needs org-admin')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add source' })).toBeDisabled();
  });

  it('a MEMBER opens a source and sees why the log is closed — the log is never requested', async () => {
    renderAs('operator');
    await userEvent.click(await screen.findByRole('button', { name: /^Open event source for fabrikam \(/ }));
    expect(await screen.findByText(/delivery log needs org-admin/)).toBeTruthy();
    expect(mt.eventSources.deliveries).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Rotate key' })).toBeNull();
  });

  it('an ADMIN sees this source\'s log, and "Load older" pages with BOTH halves of the cursor from the last row', async () => {
    mt.eventSources.deliveries.mockResolvedValueOnce({ rows: [row('evt-000000000000000000000001', 2), row('evt-000000000000000000000002', 9)], hasMore: true, scope: 'tenant-attributed', sourceFiltered: true });
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: /^Open event source for fabrikam \(/ }));
    expect(await screen.findByText('Azure subscriptions require separate verification')).toBeTruthy();
    await waitFor(() => expect(mt.eventSources.deliveries).toHaveBeenCalledWith('es1', undefined));
    await userEvent.click(await screen.findByRole('button', { name: 'Load older' }));
    const last = mt.eventSources.deliveries.mock.calls[0];
    expect(last[0]).toBe('es1');
    await waitFor(() => expect(mt.eventSources.deliveries).toHaveBeenLastCalledWith('es1', { before: expect.any(String), beforeId: 'evt-000000000000000000000002' }));
  });

  it('a refused delivery says why in words, and its detail says nothing was acted on', async () => {
    mt.eventSources.deliveries.mockResolvedValueOnce({ rows: [row('evt-000000000000000000000003', 1, { outcome: 'rejected', httpStatus: 401, rejectCode: 'BAD_AUTH', actions: [], eventsTotal: undefined })], hasMore: false, scope: 'tenant-attributed', sourceFiltered: true });
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: /^Open event source for fabrikam \(/ }));
    expect(await screen.findByText('the key or token did not match')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Show details of the delivery/ }));
    expect(screen.getByText(/refused before any event was read/)).toBeTruthy();
    expect(screen.getByText(/sent \(value not kept\)/)).toBeTruthy(); // a secret header's VALUE is never shown
  });

  it('an Entra source says every delivery to it is refused, and offers no key rotation', async () => {
    mt.eventSources.list.mockResolvedValue([src('es9', 'ac1', { authMode: 'eventgrid-entra', lastValidatedAt: null, lastDeliveryAt: null })]);
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: /^Open event source for fabrikam \(/ }));
    expect(await screen.findByText('Deliveries to this source are refused')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Rotate key' })).toBeNull();
  });

  it('rotating a shared-secret key shows the new key once, and says the old one still works until the next rotation', async () => {
    mt.eventSources.rotateKey.mockResolvedValue({ v: 1, source: src('es1', 'ac1'), oneTimeSecret: 'NEW-KEY-123' });
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: /^Open event source for fabrikam \(/ }));
    expect(await screen.findByText(/previous one keeps being accepted until you rotate again/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Rotate key' }));
    expect(await screen.findByText('NEW-KEY-123')).toBeTruthy();
    expect(screen.getByText(/shown once/)).toBeTruthy();
  });

  it('disabling needs the account name typed, and states that there is no re-enable', async () => {
    mt.eventSources.disable.mockResolvedValue(undefined);
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: /^Open event source for fabrikam \(/ }));
    expect(await screen.findByText(/There is no re-enable/)).toBeTruthy();
    const btn = screen.getByRole('button', { name: 'Disable source' });
    expect(btn).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Type “fabrikam” to confirm/), 'fabrikam');
    await userEvent.click(btn);
    await waitFor(() => expect(mt.eventSources.disable).toHaveBeenCalledWith('es1'));
  });

  it('creating offers ONLY the modes this build can verify; the rest are shown disabled with the reason', async () => {
    mt.eventSources.create.mockResolvedValue({ v: 1, source: src('esN', 'ac3', { lastValidatedAt: null, lastDeliveryAt: null }), oneTimeSecret: 'ONE-TIME-XYZ' });
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'Connect events for fresh-account' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Event Grid is registered on this subscription.')).toBeTruthy();
    // the enabled radios are EXACTLY the verifiable ones (parity with the server's list)
    const enabled = within(dialog).getAllByRole('radio').filter((r) => !(r as HTMLInputElement).disabled).map((r) => (r as HTMLInputElement).value);
    expect(enabled.sort()).toEqual(VERIFIABLE_INGEST_AUTH_MODES.filter((m) => m !== 'hmac-relay').slice().sort());
    expect(within(dialog).getByText(/Not available in this deployment yet/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create source' }));
    await waitFor(() => expect(mt.eventSources.create).toHaveBeenCalledWith({ accountId: 'ac3', authMode: 'eventgrid-secret' }));
    expect(await within(dialog).findByText('ONE-TIME-XYZ')).toBeTruthy();
    expect(within(dialog).getByText(`${window.location.origin}/ingest/azure/esN`)).toBeTruthy();
    expect(within(dialog).getByText(/Set up both Microsoft.Resources and Microsoft.ResourceNotifications.HealthResources subscriptions/)).toBeTruthy();
  });

  it('a subscription name outside the route\'s grammar is refused before sending', async () => {
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'Connect events for fresh-account' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/VM operations subscription name/), 'bad name!');
    expect(within(dialog).getByText(/Letters, digits, dot, dash and underscore only/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Create source' })).toBeDisabled();
  });

  it('submits distinct operations and health names so the second Azure validation is accepted', async () => {
    mt.eventSources.create.mockResolvedValue({ v: 1, source: src('esN', 'ac3', {
      expectedSubscriptionName: 'spot-operations', expectedSubscriptionNames: ['spot-health'],
    }), oneTimeSecret: 'ONE-TIME-XYZ' });
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'Connect events for fresh-account' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/VM operations subscription name/), 'spot-operations');
    await userEvent.type(within(dialog).getByLabelText(/VM health subscription name/), 'spot-health');
    expect(within(dialog).queryByText(/Only one subscription name is pinned/)).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create source' }));
    await waitFor(() => expect(mt.eventSources.create).toHaveBeenCalledWith({
      accountId: 'ac3', authMode: 'eventgrid-secret',
      expectedSubscriptionName: 'spot-operations', expectedSubscriptionNames: ['spot-health'],
    }));
  });

  it('refuses the same name for both subscriptions and warns when only one is pinned', async () => {
    renderAs('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'Connect events for fresh-account' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/VM operations subscription name/), 'spot-operations');
    expect(within(dialog).getByText(/Only one subscription name is pinned/)).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText(/VM health subscription name/), 'SPOT-OPERATIONS');
    expect(within(dialog).getByText('Use a different name for the health subscription')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Create source' })).toBeDisabled();
    expect(mt.eventSources.create).not.toHaveBeenCalled();
  });
});
