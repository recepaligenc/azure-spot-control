import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { CloudConnectionV1, CloudInventoryV1 } from '@idlezero/contracts';

// Existing machines (UI redesign 2026-12, wave 5 — the approved Mock 2 `ext` frame): ONE page and ONE table for the
// unmanaged Azure VMs, the observed ones and — only after an explicit click — the AWS inventory.
vi.mock('../api', () => ({
  api: {
    mt: {
      governance: { report: vi.fn(), adopt: vi.fn() },
      vms: { list: vi.fn() },
      observe: Object.assign(vi.fn(), { cost: vi.fn(), release: vi.fn(), discover: vi.fn(), setScope: vi.fn(), start: vi.fn() }),
      accounts: vi.fn(),
    },
    cloudConnections: { list: vi.fn(), inventory: vi.fn() },
  },
}));
import { api } from '../api';
import { SaasGovernance } from './SaasGovernance';
import type { ObservedVmV1, UnmanagedReportV1 } from '../api';

const mt = api.mt as unknown as {
  governance: { report: ReturnType<typeof vi.fn> };
  vms: { list: ReturnType<typeof vi.fn> };
  observe: ReturnType<typeof vi.fn> & { cost: ReturnType<typeof vi.fn> };
};
const cc = api.cloudConnections as unknown as { list: ReturnType<typeof vi.fn>; inventory: ReturnType<typeof vi.fn> };

const VM = (name: string, isSpot: boolean) => ({
  accountId: 'a1', azureId: `/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${name}`,
  name, resourceGroup: 'rg', region: 'westeurope', size: 'Standard_D4s_v5', priority: isSpot ? 'Spot' : 'Regular', isSpot, powerState: 'running',
});
const REPORT: UnmanagedReportV1 = {
  vms: [VM('dev-old-spot', true), VM('erp-sql-01', false)],
  accounts: [{ accountId: 'a1', name: 'acme-prod', nameGeneration: 1, status: 'ok', vmCount: 2 }],
};
// erp-sql-01 is also observed: its row carries the billed cost read from Cost Management.
const OBSERVED: ObservedVmV1 = {
  v: 1, id: 'obs-erp', accountId: 'a1', canonicalResourceId: REPORT.vms[1].azureId.toUpperCase(), vmInstanceId: 'uuid-erp',
  attachedResources: [], observeStartAt: '2026-11-01T00:00:00Z', lastVerifiedMatchAt: '2026-12-05T00:00:00Z',
  name: 'erp-sql-01', size: 'Standard_D4s_v5', region: 'westeurope', priorityAsSeen: 'on-demand', state: 'observed-active', lastSeenAt: '2026-12-05T00:00:00Z',
};
const AWS: CloudConnectionV1 = {
  id: 'conn-aws', name: 'acme-aws', provider: 'aws', scopeId: '123456789012', regions: ['eu-central-1'], status: 'connected', generation: 3,
  createdAt: '2026-11-01T00:00:00Z', verifiedAt: '2026-11-01T00:00:00Z', firstInventoryAt: '2026-11-01T00:00:00Z', errorCode: null,
  capabilities: { inventory: true, power: false, cost: false, automation: false },
};
const INVENTORY: CloudInventoryV1 = {
  resources: [{ id: 'arn:aws:ec2:eu-central-1:123456789012:instance/i-1', name: 'bi-report', location: 'eu-central-1', state: 'stopped', spot: false }],
  complete: true, errors: [], asOf: '2026-12-05T00:00:00Z',
};

beforeEach(() => {
  mt.governance.report.mockResolvedValue(REPORT);
  mt.vms.list.mockResolvedValue([]);
  mt.observe.mockResolvedValue({ v: 1, observed: [OBSERVED], canManage: true });
  mt.observe.cost.mockResolvedValue({ v: 1, observedVmId: 'obs-erp', currency: 'USD', components: [], totalMonthToDate: 1120, disclosure: 'Cost Management actuals' });
  cc.list.mockResolvedValue([AWS]);
  cc.inventory.mockResolvedValue(INVENTORY);
});
afterEach(() => vi.resetAllMocks());

const show = () => render(<MantineProvider><SaasGovernance role="admin" onNavigate={vi.fn()} /></MantineProvider>);
const rowOf = (name: string) => screen.getByText(name, { selector: 'p' }).closest('tr') as HTMLElement;

describe('Existing machines — one page (wave 5)', () => {
  it('three figure cards: only observed, this month billed for them (never an estimate), cost not visible', async () => {
    show();
    expect(await screen.findByText('1 machine')).toBeInTheDocument();
    expect(screen.getByText('This month (Azure, billed)')).toBeInTheDocument();
    expect(screen.getByText('billed · the 1 machine observed · VM + disks + public IP, snapshots excluded · ~2 days behind')).toBeInTheDocument();
    expect(screen.getByText('not read yet — Read this month’s bills')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Read this month’s bills' }));
    // the card total and the row's figure are the same billed amount
    expect(await screen.findAllByText('$1120.00')).toHaveLength(2);
    expect(screen.getByText('Cost not visible')).toBeInTheDocument();
    expect(screen.getByText('AWS machines are counted after “Refresh AWS data”')).toBeInTheDocument();
  });

  it('the table has Machine · Cloud · State · This month, and each row its one action (spot, on-demand, AWS)', async () => {
    show();
    await screen.findByText('dev-old-spot');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Machine', 'Cloud', 'State', 'This month', 'Action']);
    await userEvent.click(screen.getByRole('button', { name: 'Refresh AWS data' }));
    await screen.findByText('bi-report');

    // Azure spot → "Take under management" (the existing adopt flow)
    const spot = rowOf('dev-old-spot');
    expect(within(spot).getByRole('button', { name: 'Take dev-old-spot under management' })).toBeEnabled();
    expect(within(spot).getByText('not observed · no bill read')).toBeInTheDocument();

    // Azure on-demand → "Observe only", disabled, with the reason; its This month is the billed figure, read on a click
    const onDemand = rowOf('erp-sql-01');
    await userEvent.click(within(onDemand).getByRole('button', { name: 'Read the bill of erp-sql-01' }));
    expect(await within(onDemand).findByText('$1120.00')).toBeInTheDocument();
    expect(within(onDemand).getByRole('button', { name: 'Observe only: erp-sql-01' })).toBeDisabled();
    expect(within(onDemand).getByText('only spot machines can be taken under management')).toBeInTheDocument();
    expect(within(onDemand).getByText('billed · VM + disks + IP')).toBeInTheDocument();

    // AWS → "How to manage?", explaining the control permission and the tag
    const awsRow = rowOf('bi-report');
    expect(within(awsRow).getByText('AWS')).toBeInTheDocument();
    expect(within(awsRow).getByText('—')).toBeInTheDocument();
    await userEvent.click(within(awsRow).getByRole('button', { name: 'How to manage bi-report?' }));
    const dialog = await screen.findByRole('dialog', { name: 'How to manage bi-report' });
    expect(within(dialog).getByText('control permission')).toBeInTheDocument();
    expect(within(dialog).getByText('ownership tag')).toBeInTheDocument();
    expect(within(dialog).queryByText('spotOrg')).toBeNull(); // no control permission yet, so the tag's name is not known here
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'How to manage bi-report' })).toBeNull());

    await userEvent.click(within(spot).getByRole('button', { name: 'Take dev-old-spot under management' }));
    expect(await screen.findByText(/managedBy=spot-gatekeeper/)).toBeInTheDocument();
  });

  it.each(['spotOrg', 'idlezeroOrg'] as const)('"How to manage?" names the ownership tag the connection itself uses (%s)', async (key) => {
    cc.list.mockResolvedValue([{ ...AWS, awsControl: { status: 'prepared', ownershipTag: { key, value: 'v' }, verifiedAt: null } }]);
    show();
    await screen.findByText('dev-old-spot');
    await userEvent.click(screen.getByRole('button', { name: 'Refresh AWS data' }));
    await userEvent.click(await screen.findByRole('button', { name: 'How to manage bi-report?' }));
    expect(within(await screen.findByRole('dialog', { name: 'How to manage bi-report' })).getByText(key)).toBeInTheDocument();
  });

  it('a bill (a live Cost Management read) is read only after a click, one observed machine at a time', async () => {
    show();
    await screen.findByText('erp-sql-01');
    expect(screen.getByText('1 machine')).toBeInTheDocument();
    expect(mt.observe.cost).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Read this month’s bills' }));
    expect(await screen.findAllByText('$1120.00')).toHaveLength(2);
    expect(mt.observe.cost).toHaveBeenCalledTimes(1);
    expect(mt.observe.cost).toHaveBeenCalledWith('obs-erp');
  });

  it('the AWS inventory (a live provider read) is not called until "Refresh AWS data" is clicked, then once per connection', async () => {
    show();
    await screen.findByText('dev-old-spot');
    expect(cc.list).not.toHaveBeenCalled();
    expect(cc.inventory).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh AWS data' }));
    expect(await screen.findByText('bi-report')).toBeInTheDocument();
    expect(cc.inventory).toHaveBeenCalledTimes(1);
    expect(cc.inventory).toHaveBeenCalledWith('conn-aws');
    expect(await screen.findByText('1 AWS machine')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh AWS data' }));
    await waitFor(() => expect(cc.inventory).toHaveBeenCalledTimes(2));
  });
});
