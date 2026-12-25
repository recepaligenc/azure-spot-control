import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { CloudConnectionV1, CloudPowerResultV1 } from '@idlezero/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import { CloudPowerRequests } from './CloudPowerRequests';
vi.mock('../api', () => ({ api: { cloudConnections: { powerRequests: vi.fn(), powerResult: vi.fn(), resolvePower: vi.fn() } } }));
const connection: CloudConnectionV1 = { id: 'cc' + '1'.repeat(24), name: 'AWS', provider: 'aws', scopeId: '123456789012', regions: ['eu-west-1'], generation: 3, status: 'connected', createdAt: new Date().toISOString(), verifiedAt: null, firstInventoryAt: null, errorCode: null, capabilities: { inventory: true, power: true, cost: false, automation: false } };
const request: CloudPowerResultV1 = { requestId: 'a'.repeat(32), connectionId: connection.id, resourceId: 'arn:aws:ec2:eu-west-1:123456789012:instance/i-0123456789abcdef0', action: 'stop', status: 'outcome-unknown', code: 'power-outcome-unknown', observedState: null, at: new Date().toISOString(), powerVersion: 1 };
const view = (c = connection, canResolve = true) => <MantineProvider><CloudPowerRequests connection={c} canResolve={canResolve} /></MantineProvider>;
beforeEach(() => { vi.resetAllMocks(); vi.mocked(api.cloudConnections.powerRequests).mockResolvedValue([request]); });
describe('durable AWS power request journal', () => {
  it('allows readers to observe uncertainty without exposing mutation or resolution controls', async () => {
    render(view(connection, false)); const user = userEvent.setup();
    await screen.findByText(/Status: outcome-unknown/);
    expect(screen.queryByRole('button', { name: 'Resolve after AWS investigation' })).not.toBeInTheDocument();
    vi.mocked(api.cloudConnections.powerResult).mockResolvedValue(request);
    await user.click(screen.getByRole('button', { name: 'Observe outcome' }));
    await waitFor(() => expect(api.cloudConnections.powerResult).toHaveBeenCalledWith(connection.id, request.requestId));
    expect(api.cloudConnections.resolvePower).not.toHaveBeenCalled();
  });
  it('requires settlement and explanation before generation-bound admin attestation', async () => {
    render(view()); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Resolve after AWS investigation' }));
    const close = screen.getByRole('button', { name: 'Close with operator attestation' });
    expect(close).toBeDisabled();
    await user.type(screen.getByLabelText('Resolution explanation'), 'Confirmed the request has finished in AWS.');
    expect(close).toBeDisabled();
    await user.click(screen.getByLabelText('I verified the prior AWS request has settled'));
    vi.mocked(api.cloudConnections.resolvePower).mockResolvedValue({ ...request, status: 'operator-closed' });
    vi.mocked(api.cloudConnections.powerRequests).mockResolvedValue([{ ...request, status: 'operator-closed' }]);
    await user.click(close);
    expect(api.cloudConnections.resolvePower).toHaveBeenCalledWith(connection.id, request.requestId, { expectedGeneration: 3, providerSettled: true, reason: 'Confirmed the request has finished in AWS.' });
    expect(await screen.findByText(/Closed by operator attestation/)).toBeInTheDocument();
  });
  it('preserves uncertainty on observation failure and never retries automatically', async () => {
    render(view()); const user = userEvent.setup();
    vi.mocked(api.cloudConnections.powerResult).mockRejectedValue(new Error('Observation unavailable'));
    await user.click(await screen.findByRole('button', { name: 'Observe outcome' }));
    expect(await screen.findByText('Observation unavailable')).toBeInTheDocument();
    expect(screen.getByText(/Status: outcome-unknown/)).toBeInTheDocument();
    expect(api.cloudConnections.powerResult).toHaveBeenCalledTimes(1);
    expect(api.cloudConnections.resolvePower).not.toHaveBeenCalled();
  });
  it('rejects a journal response for another connection', async () => {
    vi.mocked(api.cloudConnections.powerRequests).mockResolvedValue([{ ...request, connectionId: 'cc' + '2'.repeat(24) }]);
    render(view());
    expect(await screen.findByText('Power request scope changed')).toBeInTheDocument();
    expect(screen.queryByText(/Status: outcome-unknown/)).not.toBeInTheDocument();
  });
  it('keeps history visible after disconnect', async () => {
    render(view({ ...connection, status: 'disconnected', capabilities: { ...connection.capabilities, power: false } }, false));
    expect(await screen.findByText(/Status: outcome-unknown/)).toBeInTheDocument();
    expect(screen.getByText(/Application access is disconnected/)).toBeInTheDocument();
    expect(api.cloudConnections.powerResult).not.toHaveBeenCalled();
  });
  it('ignores an older connection response after switching workspace scope', async () => {
    let finish!: (rows: CloudPowerResultV1[]) => void;
    vi.mocked(api.cloudConnections.powerRequests).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue([]);
    const ui = render(view());
    const next = { ...connection, id: 'cc' + '2'.repeat(24) };
    ui.rerender(view(next));
    await screen.findByText('No power requests recorded for this connection.');
    await act(async () => { finish([request]); });
    expect(screen.queryByText(/Status: outcome-unknown/)).not.toBeInTheDocument();
  });
});
