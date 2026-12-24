import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

// The Cost section's Overview tab (UI redesign 2026-12, wave 5 — the approved Mock 2 `cost` frame): four figure cards,
// the last 30 days of spend beside "what it was spent on", and the monthly history. Every money figure states its scope.
vi.mock('../api', () => ({
  api: {
    mt: {
      cost: Object.assign(vi.fn(), { trend: vi.fn(), history: vi.fn(), forecast: vi.fn() }),
      budget: vi.fn(),
      observability: { exportCost: vi.fn() },
    },
  },
}));
import { api } from '../api';
import { SaasCost } from './SaasCost';
import { visibleSections } from './SaasSidebar';
import type { CostForecast, CostHistory, CostTrend, MtCost, MtOrgBudget } from '../api';

const mt = api.mt as unknown as {
  cost: ReturnType<typeof vi.fn> & { trend: ReturnType<typeof vi.fn>; history: ReturnType<typeof vi.fn>; forecast: ReturnType<typeof vi.fn> };
  budget: ReturnType<typeof vi.fn>;
};

const COST: MtCost = { mtdBilledUsd: 198, mtdBilledIsEstimate: false, savedUsd: 95, idlePerMonthUsd: 43, currency: 'USD', note: 'Billed lags ~2d.' };
const FORECAST: CostForecast = {
  spentSoFar: 198, projectedTotal: 460, naiveProjection: 480, currency: 'USD', basis: 'estimate', scheduleAware: true,
  assumptions: ['the estimate covers compute + disk + public IP — network egress and snapshots are NOT measured'], asOf: '2026-12-05T00:00:00Z',
};
// 31 days: the first is outside the 30-day window; day 20 is flagged; the last two are not billed yet.
const TREND: CostTrend = {
  currency: 'USD',
  points: Array.from({ length: 31 }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}`.replace('2026-11-31', '2026-12-01'),
    billed: i >= 29 ? null : 30 + (i % 5),
    estimate: 32 + (i % 5),
    ...(i === 20 ? { anomaly: true } : {}),
  })),
  anomalyNote: '1 day(s) spiked vs the trailing baseline — worth a look (eviction churn? a new VM?).',
};
const HISTORY: CostHistory = {
  currency: 'USD',
  points: [
    { monthKey: '2026-10', estimate: 445, billed: 459 },
    { monthKey: '2026-11', estimate: 470, billed: null },
  ],
  note: 'Covers retained cost snapshots only.',
};
// The org-wide budget (GET /mt/budget): $198 billed of $500 → 40%.
const ORG_BUDGET: MtOrgBudget = {
  target: 500, spent: 198, currency: 'USD', spentCurrency: 'USD', thresholdPct: 80, spentBasis: 'billed',
  currencyMismatch: false, comparable: true, over: false, nearLimit: false,
};

function seed(cost: Partial<MtCost> = {}, forecast: Partial<CostForecast> = {}, budget: Partial<MtOrgBudget> = {}) {
  mt.cost.mockResolvedValue({ ...COST, ...cost });
  mt.cost.trend.mockResolvedValue(TREND);
  mt.cost.history.mockResolvedValue(HISTORY);
  mt.cost.forecast.mockResolvedValue({ ...FORECAST, ...forecast });
  mt.budget.mockResolvedValue({ ...ORG_BUDGET, ...budget });
}
const show = () => render(<MantineProvider><SaasCost role="admin" /></MantineProvider>);
afterEach(() => vi.resetAllMocks());

describe('Cost Overview — the four figure cards say what each figure is', () => {
  it('billed, forecast, saving and budget, each with its scope', async () => {
    seed();
    show();
    expect(await screen.findByText('Billed this month')).toBeInTheDocument();
    expect(await screen.findByText('$198.00')).toBeInTheDocument();
    expect(screen.getByText('billed · machines we manage, Azure · every bill line incl. network · the last ~2 days are not in yet')).toBeInTheDocument();

    expect(screen.getByText('Month-end forecast')).toBeInTheDocument();
    expect(await screen.findAllByText('$460.00')).toHaveLength(2); // the figure card and the projection's details below
    expect(screen.getByText('estimate · machines we manage, Azure · compute + disk + IP · network excluded · if schedules stay the same')).toBeInTheDocument();

    expect(screen.getByText('Saving (estimate)')).toBeInTheDocument();
    expect(screen.getByText('$95.00')).toBeInTheDocument();
    expect(screen.getByText('estimate · compute not spent in off hours · machines we manage, Azure')).toBeInTheDocument();
    expect(screen.getByText(/An asleep box still bills disk \+ IP — not free: \$43\.00\/mo per asleep box/)).toBeInTheDocument();

    // The org budget: the percentage names the total it divides, and the spend says its basis.
    expect(screen.getByText('Budget')).toBeInTheDocument();
    expect(await screen.findByText('40%')).toBeInTheDocument();
    expect(screen.getByText('of $500.00 budget')).toBeInTheDocument();
    expect(screen.getByText('billed this month vs org budget')).toBeInTheDocument();
  });

  it('the Budget card is "—" with the reason when no organisation-wide budget is set — never a percentage', async () => {
    seed({}, {}, { target: 0 });
    show();
    expect(await screen.findByText('No organisation-wide budget is set · set one in the Budgets tab')).toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });

  it('the daily spend shows the last 30 days and marks the flagged day as a flag to review, not a verdict', async () => {
    seed();
    show();
    const chart = await screen.findByRole('img', { name: /^Daily spend 2026-11-02 to 2026-12-01/ });
    expect(chart.getAttribute('aria-label')).toMatch(/1 day marked for review/);
    expect(chart.children).toHaveLength(30);
    expect(screen.getByText(/Marked: 2026-11-21 — 1 day\(s\) spiked vs the trailing baseline.* A flag to review, not a verdict\./)).toBeInTheDocument();
  });

  it('"What it was spent on" names this month\'s bill and shows no share, because no billed split by component exists', async () => {
    seed();
    show();
    expect(await screen.findByText('Share of this month’s bill, $198.00 billed · machines we manage, Azure')).toBeInTheDocument();
    expect(screen.getByText(/Per-component billed data is not available/)).toBeInTheDocument();
    for (const name of ['Compute', 'Disk', 'Public IP', 'Snapshots', 'Network']) expect(screen.getByText(name)).toBeInTheDocument();
  });

  it('the monthly history shows estimate vs billed, and a month not billed yet as waiting (billing lag)', async () => {
    seed();
    show();
    expect(await screen.findByText('Monthly history')).toBeInTheDocument();
    expect(await screen.findByText('$459.00')).toBeInTheDocument();
    expect(screen.getByText('waiting (billing lag)')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Estimate (network excluded)' })).toBeInTheDocument();
  });
});

describe('Cost section tabs', () => {
  it('follow the approved mock order: Overview · Budgets · By account · AWS tagged cost (the export is part of Overview)', () => {
    const cost = visibleSections('admin', false).find((s) => s.id === 'cost');
    expect(cost?.tabs.map((t) => t.label)).toEqual(['Overview', 'Budgets', 'By account', 'AWS tagged cost']);
    expect(cost?.tabs.map((t) => t.key)).toEqual(['azure:cost', 'azure:budgets', 'azure:financials', 'aws:cost']);
  });
});
