import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { CloudConnectionV1, CloudIntentResultV1, CloudScheduleViewV1 } from '@idlezero/contracts';
import { api, ApiError } from '../api';
import { CloudSchedulePanel } from './CloudSchedulePanel';
vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, api: { cloudConnections: { schedule: vi.fn(), saveSchedule: vi.fn(), scheduleOverride: vi.fn(), scheduleResult: vi.fn(), resolveSchedule: vi.fn() } } };
});
const connection: CloudConnectionV1 = { id: 'cc' + '1'.repeat(24), generation: 3, name: 'AWS', provider: 'aws', scopeId: '123456789012', regions: ['eu-west-1'], status: 'connected',
  createdAt: new Date().toISOString(), verifiedAt: null, firstInventoryAt: null, errorCode: null, capabilities: { inventory: true, power: true, cost: false, automation: true },
  awsSchedule: { status: 'verified', ownershipTag: { key: 'spotOrg', value: 'n' + 'a'.repeat(24) }, verifiedAt: new Date().toISOString() } };
const resourceId = 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc';
const snapshot = (c = connection): CloudScheduleViewV1 => ({ connectionId: c.id, generation: c.generation, resourceId, commandVersion: 0, available: true, code: null,
  revision: '1'.repeat(64), schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' },
  manualOverride: 'none', manualOverrideUntil: null, authority: 'approved', pending: null, observedAt: new Date().toISOString() });
const busy = vi.fn(), settled = vi.fn();
const view = (c = connection, canOperate = true) => <MantineProvider><CloudSchedulePanel connection={c} resourceId={resourceId} canOperate={canOperate} canResolve={canOperate}
  onBusyChange={busy} onSettled={settled} /></MantineProvider>;
beforeEach(() => { vi.resetAllMocks(); sessionStorage.clear(); vi.mocked(api.cloudConnections.schedule).mockResolvedValue(snapshot()); });
afterEach(() => vi.restoreAllMocks());
describe('AWS active hours — actual component with controlled API fixtures', () => {
  it('reports an existing server intent as busy before any new user mutation', async () => {
    vi.mocked(api.cloudConnections.schedule).mockResolvedValue({ ...snapshot(), pending: { requestId: 'a'.repeat(32), connectionId: connection.id, resourceId, action: 'schedule', status: 'outcome-unknown', code: null, at: '', commandVersion: 1, intentRevision: null } });
    render(view()); await screen.findByText('Schedule request: outcome-unknown');
    expect(busy).toHaveBeenLastCalledWith(true);
    expect(api.cloudConnections.saveSchedule).not.toHaveBeenCalled();
  });
  it('lets readers inspect the saved window but exposes no mutation or financial consent', async () => {
    render(view(connection, false)); expect(await screen.findByLabelText('Starts at')).toHaveValue('08:00');
    expect(screen.getByLabelText('Starts at')).toBeDisabled(); expect(screen.queryByRole('button', { name: 'Save active hours' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/I allow automatic starts/)).not.toBeInTheDocument(); expect(api.cloudConnections.saveSchedule).not.toHaveBeenCalled();
  });
  it('binds consent to edited hours and sends one stable request even on a double click', async () => {
    let finish!: (value: CloudIntentResultV1) => void;
    vi.mocked(api.cloudConnections.saveSchedule).mockImplementation(() => new Promise(r => { finish = r; }));
    const ui = render(view()), user = userEvent.setup(); await screen.findByLabelText('Starts at');
    const save = screen.getByRole('button', { name: 'Save active hours' }); expect(save).toBeDisabled();
    await user.click(screen.getByLabelText(/I allow automatic starts/)); expect(save).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Time zone'), { target: { value: 'UTC' } }); expect(save).toBeDisabled();
    await user.click(screen.getByLabelText(/I allow automatic starts/)); fireEvent.click(save); fireEvent.click(save);
    await waitFor(() => expect(api.cloudConnections.saveSchedule).toHaveBeenCalledTimes(1));
    const input = vi.mocked(api.cloudConnections.saveSchedule).mock.calls[0][1];
    expect(input).toMatchObject({ expectedGeneration: 3, expectedCommandVersion: 0, expectedRevision: '1'.repeat(64), acknowledgeComputeCharges: true, schedule: { tz: 'UTC' } });
    expect(input.requestId).toMatch(/^[a-f0-9]{32}$/);
    await act(async () => { finish({ requestId: input.requestId, connectionId: connection.id, resourceId, action: 'schedule', status: 'accepted', code: null, at: new Date().toISOString(), commandVersion: 1, intentRevision: '2'.repeat(64) }); });
    ui.unmount(); render(view()); await screen.findByText('Schedule request: accepted'); expect(api.cloudConnections.saveSchedule).toHaveBeenCalledTimes(1);
    vi.mocked(api.cloudConnections.scheduleResult).mockResolvedValue({ requestId: input.requestId, connectionId: connection.id, resourceId, action: 'schedule', status: 'observed', code: null, at: new Date().toISOString(), commandVersion: 1, intentRevision: '2'.repeat(64) });
    vi.mocked(api.cloudConnections.schedule).mockResolvedValue({ ...snapshot(), commandVersion: 1, revision: '2'.repeat(64) });
    await user.click(screen.getByRole('button', { name: 'Refresh schedule outcome' })); await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(api.cloudConnections.saveSchedule).toHaveBeenCalledTimes(1); expect(sessionStorage.length).toBe(0);
  });
  it('retains an unknown response across remount and never resubmits on observation failure', async () => {
    vi.mocked(api.cloudConnections.saveSchedule).mockRejectedValue(new Error('Response lost'));
    const ui = render(view()), user = userEvent.setup(); await screen.findByLabelText('Starts at');
    await user.click(screen.getByLabelText(/I allow automatic starts/)); await user.click(screen.getByRole('button', { name: 'Save active hours' }));
    await screen.findByText('Schedule request: outcome-unknown'); ui.unmount(); render(view()); await screen.findByText('Schedule request: outcome-unknown');
    vi.mocked(api.cloudConnections.scheduleResult).mockRejectedValue(new Error('Observation unavailable'));
    await user.click(screen.getByRole('button', { name: 'Refresh schedule outcome' })); await screen.findByText('Observation unavailable');
    expect(api.cloudConnections.saveSchedule).toHaveBeenCalledTimes(1); expect(sessionStorage.length).toBe(1);
    expect(screen.getByRole('button', { name: 'Save active hours' })).toBeDisabled();
  });
  it('ignores a late schedule response after changing the connection generation', async () => {
    let finish!: (value: CloudScheduleViewV1) => void;
    const next = { ...connection, generation: 4 };
    vi.mocked(api.cloudConnections.schedule).mockImplementationOnce(() => new Promise(r => { finish = r; })).mockResolvedValue({ ...snapshot(next), available: false });
    const ui = render(view()); ui.rerender(view(next)); await screen.findByText(/Scheduling is disabled or separate/);
    await act(async () => { finish(snapshot()); }); expect(screen.queryByRole('button', { name: 'Save active hours' })).not.toBeInTheDocument();
  });
  it('does not send a mutation if its recovery reference cannot be stored', async () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith('cloud-intent:')) throw new Error('quota'); return original.call(this, key, value);
    });
    render(view()); const user = userEvent.setup(); await screen.findByLabelText('Starts at'); await user.click(screen.getByLabelText(/I allow automatic starts/));
    await user.click(screen.getByRole('button', { name: 'Save active hours' })); await screen.findByText('Browser request storage is unavailable. No request was sent.');
    expect(api.cloudConnections.saveSchedule).not.toHaveBeenCalled();
  });
  it('keeps a definitive input refusal separate from an unknown provider outcome', async () => {
    vi.mocked(api.cloudConnections.saveSchedule).mockRejectedValue(new ApiError(400, 'Invalid time zone'));
    render(view()); const user = userEvent.setup(); await screen.findByLabelText('Starts at'); await user.click(screen.getByLabelText(/I allow automatic starts/));
    await user.click(screen.getByRole('button', { name: 'Save active hours' })); await screen.findByText('Invalid time zone');
    expect(screen.queryByText('Schedule request: outcome-unknown')).not.toBeInTheDocument(); expect(sessionStorage.length).toBe(0);
  });
});
