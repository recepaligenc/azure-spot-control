import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { beforeEach, expect, it, vi } from 'vitest';
import type { CloudConnectionV1, CloudVmDetailsV1 } from '@idlezero/contracts';
import { api } from '../api';
import { AwsVirtualMachines, awsWhyLine } from './AwsVirtualMachines';
vi.mock('../api', () => ({ api: { cloudConnections: { list: vi.fn(), inventory: vi.fn(), vm: vi.fn(), pendingPower: vi.fn() } } }));
const connection: CloudConnectionV1 = { id: 'cc1', name: 'AWS Frankfurt', provider: 'aws', scopeId: '444455556666', regions: ['eu-central-1'], status: 'connected', generation: 1, createdAt: '', verifiedAt: '', firstInventoryAt: '', errorCode: null, capabilities: { inventory: true, power: false, cost: false, automation: false } };
const vm: CloudVmDetailsV1 = { connectionId: 'cc1', generation: 1, provider: 'aws', id: 'arn:vm1', name: 'tailspin.example', location: 'eu-central-1', state: 'running', machineType: 't3.micro', provisioning: 'regular', rootStorage: 'persistent', localStorage: 'absent', asOf: '2026-11-06', management: { power: 'not-enabled', eligibility: 'not-assessed' } };
const id = JSON.stringify({ connectionId: 'cc1', resourceId: vm.id });
const mount = (detailId: string | null = null, onSelect = vi.fn()) => render(<MantineProvider><AwsVirtualMachines detailId={detailId} onSelect={onSelect} /></MantineProvider>);
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.cloudConnections.list).mockResolvedValue([connection]);
  vi.mocked(api.cloudConnections.inventory).mockResolvedValue({ resources: [{ id: vm.id, name: vm.name, location: vm.location, state: vm.state, spot: false }], complete: true, errors: [], asOf: vm.asOf });
  vi.mocked(api.cloudConnections.vm).mockResolvedValue(vm);
});
it('opens a scoped refresh-safe detail link from the inventory', async () => {
  const onSelect = vi.fn(); mount(null, onSelect);
  await userEvent.click(await screen.findByRole('button', { name: 'tailspin.example' }));
  expect(onSelect).toHaveBeenCalledWith(id);
  expect(api.cloudConnections.inventory).toHaveBeenCalledWith('cc1');
  expect(api.cloudConnections.vm).not.toHaveBeenCalled();
});
it('loads bookmarked OnDemand details read-only without power or cost APIs', async () => {
  mount(id);
  expect(await screen.findByText(/OnDemand VM: Spot power/)).toBeVisible();
  await screen.findByRole('region', { name: 'AWS VM power' });
  await screen.findByText(/Scheduling is unavailable/);
  expect(screen.getByText('Machine type: t3.micro')).toBeVisible();
  expect(api.cloudConnections.vm).toHaveBeenCalledWith('cc1', vm.id);
  expect(screen.queryByRole('button', { name: /start|stop/i })).toBeNull();
});
it('does not request inventory or detail for another organization connection', async () => {
  mount(JSON.stringify({ connectionId: 'foreign', resourceId: vm.id }));
  expect(await screen.findByText(/unavailable in the current organization/)).toBeVisible();
  expect(api.cloudConnections.vm).not.toHaveBeenCalled();
  expect(api.cloudConnections.inventory).not.toHaveBeenCalled();
});
it('refuses a detail response with a different generation', async () => {
  vi.mocked(api.cloudConnections.vm).mockResolvedValue({ ...vm, generation: 2 }); mount(id);
  expect(await screen.findByText(/connection or VM changed/)).toBeVisible();
  expect(screen.queryByText('Machine type: t3.micro')).toBeNull();
});
it('discards a late detail response after returning to the list', async () => {
  let resolve!: (value: CloudVmDetailsV1) => void;
  vi.mocked(api.cloudConnections.vm).mockReturnValue(new Promise(r => { resolve = r; }));
  const view = mount(id); await screen.findByText('Loading VM details…');
  view.rerender(<MantineProvider><AwsVirtualMachines detailId={null} onSelect={vi.fn()} /></MantineProvider>);
  await act(async () => resolve(vm));
  expect(await screen.findByRole('button', { name: 'tailspin.example' })).toBeVisible();
  expect(screen.queryByText('Machine type: t3.micro')).toBeNull();
});
it('shows partial inventory and permission errors without claiming there are no VMs', async () => {
  vi.mocked(api.cloudConnections.inventory).mockResolvedValue({ resources: [], complete: false, errors: [{ scope: 'eu-central-1', code: 'AccessDenied' }], asOf: vm.asOf }); mount();
  expect(await screen.findByText(/Inventory is incomplete/)).toHaveTextContent('AccessDenied');
  expect(screen.queryByText('No AWS VMs found.')).toBeNull();
});

it('rejects malformed bookmarks without requesting VM details', async () => {
  mount('not-json');
  expect(await screen.findByText('Invalid VM link.')).toBeVisible();
  expect(api.cloudConnections.vm).not.toHaveBeenCalled();
});

it('refreshes VM details without a competing connection inventory read', async () => {
  let checking = false;
  vi.mocked(api.cloudConnections.inventory).mockImplementation(async () => {
    checking = true; throw new Error('An inventory request would hold the connection check');
  });
  vi.mocked(api.cloudConnections.vm).mockImplementation(async () => {
    if (checking) throw new Error('A connection check is already running; retry shortly');
    return vm;
  });
  mount(id); await screen.findByText('Machine type: t3.micro');
  await userEvent.click(screen.getByRole('button', { name: 'Refresh AWS data' }));
  await waitFor(() => expect(api.cloudConnections.vm).toHaveBeenCalledTimes(2));
  expect(await screen.findByText('Machine type: t3.micro')).toBeVisible();
  expect(api.cloudConnections.inventory).not.toHaveBeenCalled();
});
it('blocks another refresh while the current detail observation is unresolved', async () => {
  let resolve!: (value: CloudVmDetailsV1) => void;
  vi.mocked(api.cloudConnections.vm).mockImplementationOnce(async () => vm).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  mount(id); await screen.findByText('Machine type: t3.micro');
  const refresh = screen.getByRole('button', { name: 'Refresh AWS data' });
  await userEvent.dblClick(refresh); expect(api.cloudConnections.vm).toHaveBeenCalledTimes(2); expect(refresh).toBeDisabled();
  await act(async () => resolve(vm)); await waitFor(() => expect(refresh).toBeEnabled());
  expect(api.cloudConnections.inventory).not.toHaveBeenCalled();
});

it('waits for the prior inventory lease before opening details during fast navigation', async () => {
  let release!: () => void, checking = false;
  vi.mocked(api.cloudConnections.inventory).mockImplementationOnce(() => {
    checking = true;
    return new Promise(resolve => { release = () => { checking = false; resolve({ resources: [], complete: true, errors: [], asOf: '' }); }; });
  });
  vi.mocked(api.cloudConnections.vm).mockImplementation(async () => {
    if (checking) throw new Error('A connection check is already running; retry shortly');
    return vm;
  });
  const view = mount(); await waitFor(() => expect(api.cloudConnections.inventory).toHaveBeenCalledTimes(1));
  view.rerender(<MantineProvider><AwsVirtualMachines detailId={id} onSelect={vi.fn()} /></MantineProvider>);
  expect(api.cloudConnections.vm).not.toHaveBeenCalled();
  await act(async () => release()); expect(await screen.findByText('Machine type: t3.micro')).toBeVisible();
  expect(api.cloudConnections.vm).toHaveBeenCalledTimes(1);
});
it('drains a rejected read across remounts and skips stale queued navigation', async () => {
  let reject!: (error: Error) => void;
  vi.mocked(api.cloudConnections.vm).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; })).mockResolvedValue(vm);
  const first = mount(id); await waitFor(() => expect(api.cloudConnections.vm).toHaveBeenCalledTimes(1)); first.unmount();
  const queued = mount(); queued.unmount();
  mount(id); expect(api.cloudConnections.vm).toHaveBeenCalledTimes(1);
  await act(async () => reject(new Error('prior read failed')));
  expect(await screen.findByText('Machine type: t3.micro')).toBeVisible();
  expect(api.cloudConnections.inventory).not.toHaveBeenCalled(); expect(api.cloudConnections.vm).toHaveBeenCalledTimes(2);
});

it('never reuses old VM facts when returning to the same detail selection', async () => {
  let finish!: (value: CloudVmDetailsV1) => void;
  vi.mocked(api.cloudConnections.vm).mockResolvedValueOnce(vm).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = mount(id); await screen.findByText('Machine type: t3.micro');
  view.rerender(<MantineProvider><AwsVirtualMachines detailId={null} onSelect={vi.fn()} /></MantineProvider>);
  await screen.findByRole('button', { name: 'tailspin.example' });
  view.rerender(<MantineProvider><AwsVirtualMachines detailId={id} onSelect={vi.fn()} /></MantineProvider>);
  await waitFor(() => expect(api.cloudConnections.vm).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Machine type: t3.micro')).toBeNull();
  expect(screen.getByText('Loading VM details…')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Refresh AWS data' })).toBeDisabled();
  await act(async () => finish({ ...vm, state: 'stopped', asOf: 'fresh-return-observation' }));
  expect(await screen.findByText('State: stopped · Region: eu-central-1')).toBeVisible();
});

// ── UI-P1-003-W4: the AWS VM detail in Mock 2's shape — header, why line, and only the tabs AWS supports ──
it('shows the Mock 2 header and only the AWS tabs (no Spot, Data and delete, Clone); the why line is on the Overview', async () => {
  mount(id);
  expect(await screen.findByRole('heading', { name: 'tailspin.example' })).toBeVisible();
  expect(screen.getByText('AWS')).toBeVisible();
  expect(screen.getByText('eu-central-1 · t3.micro · On-demand')).toBeVisible();
  expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Overview', 'Schedule']);
  for (const name of ['Spot', 'Data and delete', 'Clone', 'Access']) expect(screen.queryByRole('tab', { name })).toBeNull();
  expect(screen.getByTestId('aws-why-line')).toHaveTextContent('It is an on-demand VM, so the app only lists it: it does not start, stop or schedule it.');
  expect(screen.getByRole('region', { name: 'Cost' })).toHaveTextContent('AWS tagged cost is per account, on the Cost page');
  await userEvent.click(screen.getByRole('tab', { name: 'Schedule' }));
  expect(screen.queryByTestId('aws-why-line')).toBeNull();
  expect(screen.getByText(/Scheduling is unavailable/)).toBeVisible();
});

it('offers the primary power action in the header for an eligible stopped Spot VM; it leads to the confirm-gated power controls', async () => {
  const powered: CloudConnectionV1 = { ...connection, capabilities: { ...connection.capabilities, power: true }, awsControl: { status: 'verified', ownershipTag: { key: 'spotOrg', value: 'org-1' }, verifiedAt: '2026-12-01T00:00:00Z' } };
  const spot: CloudVmDetailsV1 = { ...vm, name: 'build-01', state: 'stopped', machineType: 'm6i.xlarge', provisioning: 'spot', management: { power: 'enabled', eligibility: 'not-assessed' },
    awsPowerFacts: { spotRequestType: 'persistent', spotRequestState: 'disabled', stopProtection: 'disabled' } } as CloudVmDetailsV1;
  vi.mocked(api.cloudConnections.list).mockResolvedValue([powered]);
  vi.mocked(api.cloudConnections.vm).mockResolvedValue(spot);
  vi.mocked(api.cloudConnections.pendingPower).mockResolvedValue({ version: 0, pending: null } as never);
  render(<MantineProvider><AwsVirtualMachines detailId={id} onSelect={vi.fn()} canOperate /></MantineProvider>);
  expect(await screen.findByText('Machine type: m6i.xlarge')).toBeVisible();
  expect(screen.getByTestId('aws-why-line')).toHaveTextContent('Compute is off; its root volume is kept and still bills.');
  await userEvent.click(screen.getByRole('tab', { name: 'Schedule' }));
  await userEvent.click(screen.getByRole('button', { name: 'Start…' }));
  expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  const power = await screen.findByRole('region', { name: 'AWS VM power' });
  // the start itself still needs the charge acknowledgement in the power panel
  expect(await within(power).findByRole('button', { name: 'Check and start VM' })).toBeDisabled();
});

it('the AWS why line never speaks of idle sleep or eviction', () => {
  for (const state of ['running', 'stopped', 'pending']) {
    expect(awsWhyLine({ ...vm, state, provisioning: 'spot', awsPowerFacts: { spotRequestType: 'persistent', spotRequestState: state === 'running' ? 'active' : 'disabled', stopProtection: 'disabled' } } as CloudVmDetailsV1)).not.toMatch(/idle|evict|interrupt/i);
  }
});
