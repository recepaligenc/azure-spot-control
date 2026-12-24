import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

// api.mt.observe is a CALLABLE (list) carrying .discover/.setScope/.start/.release/.cost; api.mt.accounts is callable.
// UI redesign wave 5: the observed VMs are rows of the one Existing machines page (`SaasGovernance`), so these tests
// render that page; its other reads (the unmanaged report, the managed count) answer empty here.
vi.mock('../api', () => ({
  api: {
    mt: {
      observe: Object.assign(vi.fn(), { discover: vi.fn(), setScope: vi.fn(), start: vi.fn(), release: vi.fn(), cost: vi.fn() }),
      accounts: vi.fn(),
      governance: { report: vi.fn(), adopt: vi.fn() },
      vms: { list: vi.fn() },
    },
    cloudConnections: { list: vi.fn(), inventory: vi.fn() },
  },
}));
import { api } from '../api';
import { SaasGovernance } from './SaasGovernance';
import type { ObservedVmListV1, ObservedVmV1 } from '../api';

const observe = api.mt.observe as unknown as ReturnType<typeof vi.fn> & Record<'discover' | 'setScope' | 'start' | 'release' | 'cost', ReturnType<typeof vi.fn>>;
const accounts = api.mt.accounts as unknown as ReturnType<typeof vi.fn>;
const report = api.mt.governance.report as unknown as ReturnType<typeof vi.fn>;
const vmsList = api.mt.vms.list as unknown as ReturnType<typeof vi.fn>;

const row = (over: Partial<ObservedVmV1> = {}): ObservedVmV1 => ({
  v: 1, id: 'obs1', accountId: 'acc1', canonicalResourceId: '/vm/legacy', vmInstanceId: 'uuid-1',
  attachedResources: [{ resourceId: '/vm/legacy', kind: 'vm-compute', attachedFrom: '2026-07-01T00:00:00Z' }],
  observeStartAt: '2026-07-01T00:00:00Z', lastVerifiedMatchAt: '2026-07-11T00:00:00Z',
  name: 'legacy-db', size: 'Standard_D4s_v3', region: 'eastus', priorityAsSeen: 'on-demand', state: 'observed-active', lastSeenAt: '2026-07-11T00:00:00Z', ...over,
});
const list = (over: Partial<ObservedVmListV1> = {}): ObservedVmListV1 => ({ v: 1, observed: [row()], canManage: true, ...over });

function renderObserve(roleName: 'admin' | 'finops' = 'admin') {
  return render(<MantineProvider><SaasGovernance role={roleName} /></MantineProvider>);
}

beforeEach(() => {
  report.mockResolvedValue({ vms: [], accounts: [] });
  vmsList.mockResolvedValue([]);
  observe.cost.mockReturnValue(new Promise(() => {})); // a test about the cost says what it returns
});
afterEach(() => vi.clearAllMocks());

describe('SaasObserve (C2 observe-for-cost)', () => {
  it('shows a loader while the list loads (a11y label)', () => {
    observe.mockReturnValue(new Promise(() => {})); // never resolves
    accounts.mockReturnValue(new Promise(() => {})); // pending too → no post-teardown state update
    report.mockReturnValue(new Promise(() => {}));
    vmsList.mockReturnValue(new Promise(() => {}));
    renderObserve();
    expect(screen.getByLabelText('Loading observed VMs')).toBeInTheDocument();
  });

  it('renders observed VMs with their state, and the read-only explainer', async () => {
    observe.mockResolvedValue(list());
    accounts.mockResolvedValue([]);
    renderObserve();
    expect(await screen.findByText('legacy-db')).toBeInTheDocument();
    expect(screen.getByText('Tracking')).toBeInTheDocument();
    expect(screen.getByText(/never started, stopped, tagged, or changed/i)).toBeInTheDocument();
  });

  it('empty state when nothing is observed', async () => {
    observe.mockResolvedValue(list({ observed: [] }));
    accounts.mockResolvedValue([]);
    renderObserve();
    expect(await screen.findByText(/No VMs are being observed yet/i)).toBeInTheDocument();
  });

  it('error state on load failure', async () => {
    observe.mockRejectedValue(new Error('boom'));
    accounts.mockResolvedValue([]);
    renderObserve();
    expect(await screen.findByText(/Couldn’t load observed VMs/i)).toBeInTheDocument();
  });

  it('a non-admin (finops) sees NO manage affordances (no Stop, no add flow)', async () => {
    observe.mockResolvedValue(list({ canManage: false }));
    accounts.mockResolvedValue([]);
    renderObserve('finops');
    await screen.findByText('legacy-db');
    expect(screen.queryByRole('button', { name: /Stop observing/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Track a new VM')).not.toBeInTheDocument();
    expect(screen.getByText(/Only an org-admin can start or stop observing/i)).toBeInTheDocument();
  });

  it('an admin can reveal a KNOWN cost (real total) for a row', async () => {
    observe.mockResolvedValue(list());
    accounts.mockResolvedValue([]);
    observe.cost.mockResolvedValue({ v: 1, observedVmId: 'obs1', currency: 'USD', components: [], totalMonthToDate: 64.5, disclosure: 'x' });
    renderObserve();
    await screen.findByText('legacy-db');
    await userEvent.click(screen.getByRole('button', { name: 'Read the bill of legacy-db' }));
    // the row's billed figure and the page's billed total (one observed VM) — both the same known amount
    expect(await screen.findAllByText('$64.50')).toHaveLength(2);
    expect(observe.cost).toHaveBeenCalledWith('obs1');
  });

  it('a cost-UNAVAILABLE row shows “— unavailable”, never $0 (honesty)', async () => {
    observe.mockResolvedValue(list());
    accounts.mockResolvedValue([]);
    observe.cost.mockResolvedValue({ v: 1, observedVmId: 'obs1', currency: null, components: [], totalMonthToDate: null, disclosure: 'reason' });
    renderObserve();
    await screen.findByText('legacy-db');
    await userEvent.click(screen.getByRole('button', { name: 'Read the bill of legacy-db' }));
    expect(await screen.findByText(/unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
  });

  it('the discover flow offers the EXCLUSIVE declaration when the account isn’t marked exclusive (403)', async () => {
    observe.mockResolvedValue(list({ observed: [] }));
    accounts.mockResolvedValue([{ id: 'acc1', name: 'orion-dev' }]);
    observe.discover.mockRejectedValueOnce(new Error('this account is not marked exclusive — mark it exclusive to observe'));
    renderObserve();
    // the add flow opens from the page's "Observe a machine" action (UI redesign wave 5)
    await userEvent.click(await screen.findByRole('button', { name: 'Observe a machine' }));
    await screen.findByText('Track a new VM');
    // pick the account
    await userEvent.click(screen.getByRole('textbox', { name: /Connected account/i }));
    await userEvent.click(await screen.findByText('orion-dev'));
    await userEvent.click(screen.getByRole('button', { name: /^Discover VMs$/i }));
    expect(await screen.findByText(/Mark this account’s subscription as exclusive\?/i)).toBeInTheDocument();
    // confirming marks exclusive then discovers
    observe.setScope.mockResolvedValue({ ok: true, scope: 'exclusive' });
    observe.discover.mockResolvedValueOnce({ candidates: [{ v: 1, azureVmId: '/vm/report', vmInstanceId: 'u2', name: 'reporting-vm', size: 'D2s', region: 'eastus', priorityAsSeen: 'on-demand', powerStateAsSeen: 'running', managedByThisOrg: false, managedByOtherOrg: false }] });
    await userEvent.click(screen.getByRole('button', { name: /Mark exclusive & discover/i }));
    expect(observe.setScope).toHaveBeenCalledWith('acc1', 'exclusive');
    expect(await screen.findByText('reporting-vm')).toBeInTheDocument();
  });
});
