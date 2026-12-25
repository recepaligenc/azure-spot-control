import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { BoxOperationV1, KeptDiskV1 } from '@idlezero/contracts';
import type { MtVm } from '../api';

vi.mock('../api', () => ({
  api: {
    mt: {
      vms: { list: vi.fn(), start: vi.fn(), stop: vi.fn() },
      boxOperations: { list: vi.fn() },
      disks: { kept: vi.fn() },
    },
  },
}));
import { api } from '../api';
import { SaasBoxes } from './SaasBoxes';

const m = api.mt as unknown as { vms: { list: ReturnType<typeof vi.fn> }; boxOperations: { list: ReturnType<typeof vi.fn> }; disks: { kept: ReturnType<typeof vi.fn> } };
const finished: BoxOperationV1 = {
  id: 'op_1', kind: 'delete', boxId: 'gone', boxName: 'gone-box', state: 'completed', choices: { dataDisks: 'keep' }, steps: [],
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), acknowledged: false, seenAt: null,
  autoRetry: { count: 0, nextAt: null, stoppedReason: null }, allowed: { resume: false, cancel: false, acknowledge: false }, summary: 'Deleted gone-box.',
};
const kept: KeptDiskV1 = {
  id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/d1', name: 'gone-box-data-0', instanceId: 'u1', accountId: 'ac1',
  accountName: 'acme', sizeGiB: 64, sku: 'StandardSSD_LRS', region: 'eastus', zones: [], monthlyCost: 4.8, currency: 'USD',
  fromBox: { name: 'gone-box', operationId: 'op_1' }, keptSince: null, deleting: false,
};
afterEach(() => vi.resetAllMocks());
const renderAs = (role: 'admin' | 'operator') => render(<MantineProvider><SaasBoxes role={role} /></MantineProvider>);

describe('LIFE-1 W6 reachability — the Boxes page carries Box operations and Kept disks for org-admins', () => {
  it('org-admin: both cards render — also with ZERO boxes left (a deleted box\'s result and its kept disk outlive it)', async () => {
    m.vms.list.mockResolvedValue([]);
    m.boxOperations.list.mockResolvedValue([finished]);
    m.disks.kept.mockResolvedValue({ disks: [kept], unavailable: [] });
    renderAs('admin');
    expect(await screen.findByRole('heading', { name: 'Operations in progress and finished' })).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Kept disks' })).toBeTruthy();
    expect(screen.getByText(/no boxes yet/i)).toBeTruthy();
  });

  it('operator: neither card, and their org-admin routes are never called', async () => {
    m.vms.list.mockResolvedValue([]);
    renderAs('operator');
    await waitFor(() => expect(m.vms.list).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Operations in progress and finished' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Kept disks' })).toBeNull();
    expect(m.boxOperations.list).not.toHaveBeenCalled();
    expect(m.disks.kept).not.toHaveBeenCalled();
  });

  it('operator: a held disk\'s way out (Release this hold / I deleted it in Azure) is never reachable — the card is org-admin only (REQ-BOX-TEMPLATE T7)', async () => {
    m.vms.list.mockResolvedValue([]);
    m.disks.kept.mockResolvedValue({ disks: [{ ...kept, heldBy: { purpose: 'attach', since: '2026-10-27T20:40:00Z', operatorAction: 'release' } }], unavailable: [] });
    renderAs('operator');
    await waitFor(() => expect(m.vms.list).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /release this hold/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /i deleted it in azure/i })).toBeNull();
    expect(m.disks.kept).not.toHaveBeenCalled();
  });
});

describe('REQ-BOX-TEMPLATE — unresolved create attempts are listed on the Boxes page (design §3.3)', () => {
  const row = (over: Partial<MtVm>): MtVm => ({
    id: 'v-a', azureId: 'pending:v-a', accountId: 'ac1', name: 'build-retry', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
    powerState: 'creating', desiredState: 'running', project: null, ...over,
  });
  beforeEach(() => localStorage.clear());

  it('a create that left parts in Azure shows its EXACT parts and the way to look (Azure / Kept disks), for every role that reads the list', async () => {
    m.vms.list.mockResolvedValue([row({
      createRequestId: 'req-1', createState: 'compensation-unresolved',
      createLeftovers: [
        { kind: 'data-disk', id: '/d/1', name: 'build-retry-data-0', status: 'unknown' },
        { kind: 'public-ip', id: '/ip/1', name: 'build-retry-ip', status: 'failed' },
      ],
    })]);
    renderAs('operator');
    const region = await screen.findByLabelText('Unresolved create attempts');
    expect(within(region).getByText('Create of build-retry left parts in Azure')).toBeTruthy();
    expect(within(region).getByText(/data-disk/)).toBeTruthy();
    expect(region.textContent).toContain('build-retry-data-0');
    expect(region.textContent).toContain('not confirmed');
    expect(region.textContent).toContain('build-retry-ip');
    expect(region.textContent).toContain('removal failed');
    expect(region.textContent).toContain('check them in Azure or under Kept disks');
  });

  it('a box that landed without a part you asked for says it exists and can be used, and which part is not confirmed', async () => {
    m.vms.list.mockResolvedValue([row({
      id: 'v-b', name: 'web-retry', azureId: '/x/v-b', powerState: 'running', createRequestId: 'req-2', createState: 'landed-incomplete',
      createLeftovers: [{ kind: 'data-disk', id: '', name: 'web-retry-data-0', status: 'unknown' }],
    })]);
    renderAs('admin');
    const region = await screen.findByLabelText('Unresolved create attempts');
    expect(within(region).getByText('web-retry was created, but not everything you asked for is confirmed')).toBeTruthy();
    expect(region.textContent).toContain('The box exists and can be used.');
  });

  it('Dismiss hides the line in THIS browser only (it is kept in storage and does not touch the box row); an ordinary list shows no such region', async () => {
    m.vms.list.mockResolvedValue([row({ createRequestId: 'req-1', createState: 'compensation-unresolved', createLeftovers: [] })]);
    const { unmount } = renderAs('admin');
    const region = await screen.findByLabelText('Unresolved create attempts');
    await userEvent.click(within(region).getByRole('button', { name: 'Dismiss this message' }));
    await waitFor(() => expect(screen.queryByLabelText('Unresolved create attempts')).toBeNull());
    expect(localStorage.getItem('idlezero.templates.dismissedAttempts.v1')).toContain('req-1:compensation-unresolved');
    expect(screen.getByText('build-retry')).toBeTruthy(); // the box row itself is still listed
    unmount();
    m.vms.list.mockResolvedValue([row({ id: 'v-ok', name: 'fine', azureId: '/x/v-ok', powerState: 'running' })]);
    renderAs('admin');
    await screen.findByText('fine');
    expect(screen.queryByLabelText('Unresolved create attempts')).toBeNull();
  });
});
