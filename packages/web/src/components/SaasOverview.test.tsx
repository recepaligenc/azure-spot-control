import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { AlertsView, CostForecast, CostTrend, MtAccount, MtCost, MtEviction, MtVm } from '../api';

// Every read the Overview makes, answered from fixtures shaped like the approved mock's story.
vi.mock('../api', () => ({
  api: {
    cloudConnections: { list: vi.fn(), inventory: vi.fn() },
    mt: {
      vms: { list: vi.fn() },
      accounts: vi.fn(),
      alerts: vi.fn(),
      eviction: vi.fn(),
      cost: Object.assign(vi.fn(), { forecast: vi.fn(), trend: vi.fn() }),
    },
  },
}));
import { api } from '../api';
import { SaasOverview } from './SaasOverview';

type Fn = ReturnType<typeof vi.fn>;
const m = api.mt as unknown as {
  vms: { list: Fn }; accounts: Fn; alerts: Fn; eviction: Fn; cost: Fn & { forecast: Fn; trend: Fn };
};
const cc = api.cloudConnections as unknown as { list: Fn; inventory: Fn };

const vm = (id: string, over: Partial<MtVm> = {}): MtVm => ({
  id, azureId: `/x/${id}`, accountId: 'acc1', name: id, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
  powerState: 'running', desiredState: 'running', project: null, ...over,
});

function answer() {
  m.vms.list.mockResolvedValue([
    vm('dev-a'),
    vm('build-01', { powerState: 'deallocated', desiredState: 'stopped' }),
    vm('gpu-train', { powerState: 'deallocated', capacityBlocked: true }),
    vm('ci-runner', { powerState: 'deallocated', lastStartError: 'spot_price_too_low' }),
  ]);
  cc.list.mockResolvedValue([
    { id: 'c1', name: 'aws-prod', provider: 'aws', status: 'connected' },
    { id: 'c2', name: 'aws-staging', provider: 'aws', status: 'error', errorCode: 'provider-refused' },
  ]);
  m.accounts.mockResolvedValue([
    { id: 'contoso', cloud: 'azure', name: 'contoso-dev', identity: 'SP', health: 'down', healthStatus: 'secret-expired', healthDetail: 'SP credential expired 2d ago — re-key it', tier: '—' },
  ] satisfies MtAccount[]);
  m.alerts.mockResolvedValue({ asOf: '2026-12-05T08:00:00Z', alerts: [], notCovered: [] } satisfies AlertsView);
  m.eviction.mockResolvedValue({
    evictions30d: 3, capacityBlockedNow: 1, quotaBlockedNow: 0, perSku: [],
    causeCoverage: { from: '', to: '', provenance: 'durable', coverage: 'retained', confirmed: 3, provisional: 1, limited: 0, groups: 3, pendingGroups: 0 },
  } satisfies MtEviction);
  m.cost.mockResolvedValue({ mtdBilledUsd: 198, mtdBilledIsEstimate: false, savedUsd: 95, idlePerMonthUsd: 43, currency: 'USD', note: '' } satisfies MtCost);
  m.cost.forecast.mockResolvedValue({
    spentSoFar: 198, projectedTotal: 460, naiveProjection: 500, currency: 'USD', basis: 'estimate', scheduleAware: true, assumptions: [], asOf: '',
  } satisfies CostForecast);
  m.cost.trend.mockResolvedValue({
    currency: 'USD',
    points: Array.from({ length: 90 }, (_, i) => ({ date: `d${i}`, billed: i >= 88 ? null : 40, estimate: 44 })),
  } satisfies CostTrend);
}

function renderOverview(role: 'admin' | 'operator') {
  const onOpenBox = vi.fn();
  const onOpenView = vi.fn();
  render(
    <MantineProvider>
      <SaasOverview role={role} canOpen={() => true} onOpenBox={onOpenBox} onOpenAccount={vi.fn()} onOpenView={onOpenView} />
    </MantineProvider>,
  );
  return { onOpenBox, onOpenView };
}

describe('SaasOverview', () => {
  it('shows the four figure cards, the spend chart, one attention row per problem and the four spot counters', async () => {
    answer();
    const { onOpenBox, onOpenView } = renderOverview('admin');

    // Machines: the Azure boxes (fleetCounts); AWS only as its connected accounts — no inventory (provider) read
    expect(await screen.findByText('1 running')).toBeInTheDocument();
    expect(await screen.findByText(/1 asleep · 2 need attention · Azure · AWS: 1 connected account — see Machines/)).toBeInTheDocument();
    expect(cc.inventory).not.toHaveBeenCalled();
    // Money: billed with its scope, the forecast saying it is an estimate without network
    expect(await screen.findByText('$198.00')).toBeInTheDocument();
    expect(screen.getByText(/Azure, billed this month · month-end forecast \$460.00 \(estimate, network excluded\)/)).toBeInTheDocument();
    expect(screen.getByText('$95.00')).toBeInTheDocument();
    expect(screen.getByText(/compute not spent while asleep — disk and IP still bill/)).toBeInTheDocument();
    // Problems: two boxes + an Azure account + an AWS connection in error, each cause named once
    expect(await screen.findByText('4 problems')).toBeInTheDocument();
    expect(screen.getByText('capacity · max price · account')).toBeInTheDocument();

    expect(screen.getByRole('heading', { name: 'Last 30 days spend' })).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: /Billed \$1120.00 over 28 days; estimate \$88.00 over the last 2 days/ })).toBeInTheDocument();

    const attention = screen.getByRole('heading', { name: 'Needs attention' }).closest('.mantine-Card-root') as HTMLElement;
    expect(within(attention).getAllByRole('listitem')).toHaveLength(4);
    expect(within(attention).getByText('Secret expired')).toBeInTheDocument();
    await userEvent.click(within(attention).getByRole('button', { name: 'Open machine gpu-train' }));
    expect(onOpenBox).toHaveBeenCalledWith('gpu-train');
    await userEvent.click(within(attention).getByRole('button', { name: 'Open account aws-staging' }));
    expect(onOpenView).toHaveBeenCalledWith('accounts', 'aws');

    const spot = screen.getByRole('heading', { name: 'Spot status (last 30 days)' }).closest('.mantine-Card-root') as HTMLElement;
    expect(within(spot).getByText('Azure spot')).toBeInTheDocument();
    for (const label of ['Evictions', 'Capacity blocked now', 'Quota blocked now', 'Above max price now']) {
      expect(within(spot).getByText(label)).toBeInTheDocument();
    }
    expect(within(spot).getByText('confirmed only · 1 provisional not counted')).toBeInTheDocument();
  });

  it("shows the server's cost disclosure (billing lag, idle = disk + IP, approximate) under the figure cards", async () => {
    answer();
    const note = 'Billed lags ~2d. Idle = disk + IP — these bill 24/7 even while a box sleeps (not free).';
    m.cost.mockResolvedValue({ mtdBilledUsd: 198, mtdBilledIsEstimate: false, savedUsd: 95, idlePerMonthUsd: 43, currency: 'USD', note } satisfies MtCost);
    renderOverview('admin');
    expect(await screen.findByTestId('overview-cost-note')).toHaveTextContent(note);
  });
  it('a role the cost routes refuse sees no money cards and no spend chart — and nothing reads cost', async () => {
    vi.clearAllMocks();
    answer();
    renderOverview('operator');
    expect(await screen.findByText('4 problems')).toBeInTheDocument();
    expect(screen.getByText('Machines')).toBeInTheDocument();
    expect(screen.queryByText('Billed this month')).toBeNull();
    expect(screen.queryByText('Saved by sleeping')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Last 30 days spend' })).toBeNull();
    expect(m.cost).not.toHaveBeenCalled();
    expect(m.cost.forecast).not.toHaveBeenCalled();
    expect(m.cost.trend).not.toHaveBeenCalled();
  });
});
