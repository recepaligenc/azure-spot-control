import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { beforeEach, expect, it, vi } from 'vitest';
import type { CloudConnectionV1, CloudPowerResultV1, CloudVmDetailsV1 } from '@idlezero/contracts';
import { api } from '../api';
import { AwsVmPower } from './AwsVmPower';
vi.mock('../api', () => ({ api: { cloudConnections: { pendingPower: vi.fn(), power: vi.fn(), powerResult: vi.fn() } } }));
const connection: CloudConnectionV1 = { id: 'cc1', name: 'AWS', provider: 'aws', scopeId: '123456789012', regions: ['eu-central-1'], status: 'connected', generation: 1, createdAt: '', verifiedAt: '', firstInventoryAt: '', errorCode: null, capabilities: { inventory: true, power: true, cost: false, automation: false }, awsControl: { status: 'verified', ownershipTag: { key: 'spotOrg', value: 'nonce' }, verifiedAt: '' } };
const vm: CloudVmDetailsV1 = { connectionId: 'cc1', generation: 1, provider: 'aws', id: 'arn:test-vm', name: 'Test Spot', location: 'eu-central-1', state: 'stopped', machineType: 't3.micro', provisioning: 'spot', rootStorage: 'persistent', localStorage: 'absent', asOf: '2026-11-06', management: { power: 'enabled', eligibility: 'not-assessed' }, awsPowerFacts: { spotRequestType: 'persistent', spotRequestState: 'disabled', stopProtection: 'disabled' } };
const result = (id: string): CloudPowerResultV1 => ({ requestId: id, connectionId: 'cc1', resourceId: vm.id, action: 'start', status: 'accepted', code: null, observedState: null, at: '', powerVersion: 4 });
const mount = (v = vm, c = connection, canOperate = true) => render(<MantineProvider><AwsVmPower connection={c} vm={v} canOperate={canOperate} /></MantineProvider>);
beforeEach(() => { vi.resetAllMocks(); vi.mocked(api.cloudConnections.pendingPower).mockResolvedValue({ version: 3, pending: null }); vi.mocked(api.cloudConnections.power).mockImplementation(async (_id, input) => result(input.requestId)); });
it('never reads pending or dispatches commands for the existing OnDemand VM', async () => {
  mount({ ...vm, id: 'i-0a1b2c3d4e5f60708', provisioning: 'regular' });
  expect(screen.getByText(/OnDemand and unknown VMs remain read-only/)).toBeVisible();
  expect(api.cloudConnections.pendingPower).not.toHaveBeenCalled(); expect(api.cloudConnections.power).not.toHaveBeenCalled();
});
it('explains disabled power and does not probe permissions with a write', () => {
  mount(vm, { ...connection, capabilities: { ...connection.capabilities, power: false } });
  expect(screen.getByText(/Complete power setup and live acceptance/)).toBeVisible();
  expect(api.cloudConnections.pendingPower).not.toHaveBeenCalled(); expect(api.cloudConnections.power).not.toHaveBeenCalled();
});
it('keeps read roles out of power APIs', () => {
  mount(vm, connection, false); expect(screen.getByText(/role cannot start or stop/)).toBeVisible();
  expect(api.cloudConnections.pendingPower).not.toHaveBeenCalled();
});
it('requires charge acknowledgement and sends exactly one fenced request on double click', async () => {
  mount(); const start = screen.getByRole('button', { name: 'Check and start VM' });
  await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled()); expect(start).toBeDisabled();
  await userEvent.click(screen.getByRole('checkbox')); await userEvent.dblClick(start);
  expect(api.cloudConnections.power).toHaveBeenCalledTimes(1);
  expect(vi.mocked(api.cloudConnections.power).mock.calls[0][1]).toMatchObject({ expectedGeneration: 1, expectedPowerVersion: 3, resourceId: vm.id, action: 'start', acknowledgeComputeCharges: true });
  expect(await screen.findByText(/Power request: accepted/)).toBeVisible(); expect(start).toBeDisabled();
});
it('retains uncertain request identity and observes it without redispatch', async () => {
  vi.mocked(api.cloudConnections.power).mockRejectedValue(new Error('Network lost'));
  mount(); await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled()); await userEvent.click(screen.getByRole('checkbox')); await userEvent.click(screen.getByRole('button', { name: 'Check and start VM' }));
  await screen.findByText(/Power request: outcome-unknown/); const input = vi.mocked(api.cloudConnections.power).mock.calls[0][1];
  vi.mocked(api.cloudConnections.powerResult).mockResolvedValue({ ...result(input.requestId), status: 'observed' });
  await userEvent.click(screen.getByRole('button', { name: 'Observe power outcome' }));
  expect(await screen.findByText(/Power request: observed/)).toBeVisible(); expect(api.cloudConnections.power).toHaveBeenCalledTimes(1);
  expect(api.cloudConnections.powerResult).toHaveBeenCalledWith('cc1', input.requestId);
});
it('blocks power when a scheduling command is pending', async () => {
  vi.mocked(api.cloudConnections.pendingPower).mockResolvedValue({ version: 3, pending: null, intentBlocker: { requestId: 'x', action: 'schedule', status: 'outcome-unknown' } });
  mount({ ...vm, state: 'running' }); expect(await screen.findByText(/schedule change is pending/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Check and stop VM' })).toBeDisabled(); expect(api.cloudConnections.power).not.toHaveBeenCalled();
});
it('rejects foreign pending responses', async () => {
  vi.mocked(api.cloudConnections.pendingPower).mockResolvedValue({ version: 3, pending: { ...result('a'.repeat(32)), connectionId: 'foreign' } });
  mount(); expect(await screen.findByText(/Power request scope changed/)).toBeVisible(); expect(screen.getByRole('checkbox')).toBeDisabled();
});
it('discards a late command receipt after unmount', async () => {
  let resolve!: (v: CloudPowerResultV1) => void; vi.mocked(api.cloudConnections.power).mockReturnValue(new Promise(r => { resolve = r; }));
  const view = mount(); await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled()); await userEvent.click(screen.getByRole('checkbox')); await userEvent.click(screen.getByRole('button', { name: 'Check and start VM' }));
  const input = vi.mocked(api.cloudConnections.power).mock.calls[0][1]; view.unmount(); await act(async () => resolve(result(input.requestId)));
  expect(api.cloudConnections.power).toHaveBeenCalledTimes(1);
});

it('blocks a new power command while a sibling schedule intent is pending', async () => {
  render(<MantineProvider><AwsVmPower connection={connection} vm={{ ...vm, state: 'running' }} canOperate intentBusy /></MantineProvider>);
  expect(await screen.findByText(/schedule change is pending/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Check and stop VM' })).toBeDisabled();
  expect(api.cloudConnections.power).not.toHaveBeenCalled();
});

it.each(['active', 'open', 'cancelled', 'closed', 'failed', 'unknown'] as const)('does not start a stopped VM before its Spot request is disabled (%s)', async requestState => {
  mount({ ...vm, awsPowerFacts: { ...vm.awsPowerFacts!, spotRequestState: requestState } });
  expect(screen.getByText(/Spot request is not ready/)).toBeVisible();
  await waitFor(() => expect(api.cloudConnections.pendingPower).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('button', { name: 'Check and start VM' })).toBeDisabled();
  expect(screen.getByRole('checkbox')).toBeDisabled();
  expect(api.cloudConnections.power).not.toHaveBeenCalled();
});
it('keeps pending command observation available while Spot state is settling', async () => {
  const pending = { ...result('a'.repeat(32)), action: 'stop' as const };
  vi.mocked(api.cloudConnections.pendingPower).mockResolvedValue({ version: 4, pending });
  vi.mocked(api.cloudConnections.powerResult).mockResolvedValue({ ...pending, status: 'observed', observedState: 'stopped' });
  mount({ ...vm, awsPowerFacts: { ...vm.awsPowerFacts!, spotRequestState: 'active' } });
  await userEvent.click(await screen.findByRole('button', { name: 'Observe power outcome' }));
  expect(await screen.findByText(/Power request: observed/)).toBeVisible();
  expect(api.cloudConnections.powerResult).toHaveBeenCalledWith('cc1', pending.requestId);
  expect(api.cloudConnections.power).not.toHaveBeenCalled();
});
it('requires a fresh charge acknowledgement when refreshed details become start-ready', async () => {
  const view = mount({ ...vm, awsPowerFacts: { ...vm.awsPowerFacts!, spotRequestState: 'active' } });
  await waitFor(() => expect(api.cloudConnections.pendingPower).toHaveBeenCalledTimes(1));
  view.rerender(<MantineProvider><AwsVmPower connection={connection} vm={{ ...vm, asOf: '2026-11-06T16:00:00Z' }} canOperate /></MantineProvider>);
  await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled());
  expect(screen.queryByText(/Spot request is not ready/)).not.toBeInTheDocument();
  const start = screen.getByRole('button', { name: 'Check and start VM' });expect(start).toBeDisabled();
  await userEvent.click(screen.getByRole('checkbox'));await userEvent.click(start);
  expect(api.cloudConnections.power).toHaveBeenCalledTimes(1);
});
it('does not stop a running VM until the persistent Spot request is active', async () => {
  mount({ ...vm, state: 'running' });
  expect(screen.getByText(/Spot request is not ready/)).toBeVisible();
  await waitFor(() => expect(api.cloudConnections.pendingPower).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('button', { name: 'Check and stop VM' })).toBeDisabled();
  expect(api.cloudConnections.power).not.toHaveBeenCalled();
});
