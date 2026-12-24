import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

// `api.mt.cost` is a CALLABLE with a `.trend` method (SaasCost calls both) — mock it as a fn carrying `.trend`.
// The Cost screen now also renders the month-end projection and the export control (D13 groups A and D).
vi.mock('../api', () => ({
  api: {
    mt: {
      cost: Object.assign(vi.fn(), { trend: vi.fn(), history: vi.fn(), forecast: vi.fn(() => Promise.reject(new Error('not under test here'))) }),
      observability: { exportCost: vi.fn() },
      budgets: vi.fn(),
      financials: vi.fn(),
    },
  },
}));
import { api } from '../api';
import { SaasCost } from './SaasCost';
import { SaasBudgets } from './SaasBudgets';
import { SaasFinancials } from './SaasFinancials';

const mt = api.mt as unknown as { cost: ReturnType<typeof vi.fn> & { trend: ReturnType<typeof vi.fn>; history: ReturnType<typeof vi.fn> }; budgets: ReturnType<typeof vi.fn>; financials: ReturnType<typeof vi.fn> };
const emptyHistory = { currency: 'USD', points: [], note: 'Billed is the last-recorded month-to-date. Covers retained cost snapshots only.' };
const render1 = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
afterEach(() => vi.clearAllMocks());

describe('SaasCost (cost-honest)', () => {
  it('shows MTD billed + savings, and is honest that idle still bills disk+IP', async () => {
    mt.cost.mockResolvedValueOnce({ mtdBilledUsd: 1284, savedUsd: 612, idlePerMonthUsd: 43, currency: 'USD', note: 'Billed lags ~2d; idle = disk + IP, not free.' });
    mt.cost.trend.mockResolvedValueOnce({ currency: 'USD', points: [{ date: '2026-06-30', billed: null, estimate: 80 }], anomalyNote: null });
    mt.cost.history.mockResolvedValueOnce(emptyHistory);
    render1(<SaasCost role="admin" />);
    expect(await screen.findByText('$1284.00')).toBeTruthy(); // formatMoney(_, currency) — currency-aware, not a hardcoded $
    expect(screen.getByText(/disk \+ IP — not free/i)).toBeTruthy();
    expect(screen.getByText(/Billed lags/i)).toBeTruthy();
  });
  it('error state', async () => {
    mt.cost.mockRejectedValueOnce(new Error('x'));
    mt.cost.trend.mockResolvedValueOnce({ currency: 'USD', points: [], anomalyNote: null });
    mt.cost.history.mockResolvedValueOnce(emptyHistory);
    render1(<SaasCost role="admin" />);
    expect(await screen.findByText(/Couldn’t load cost/i)).toBeTruthy();
  });
});

describe('SaasBudgets', () => {
  it('distinguishes "At threshold" (≥threshold, <100%) from "Over budget" (≥100%)', async () => {
    mt.budgets.mockResolvedValueOnce([
      { scope: 'Engineering', budgetUsd: 3000, spentUsd: 2700, thresholdPct: 80, currency: 'USD' }, // 90% → at threshold
      { scope: 'ml', budgetUsd: 800, spentUsd: 960, thresholdPct: 90, currency: 'USD' }, // 120% → over budget
    ]);
    render1(<SaasBudgets role="finops" />);
    expect(await screen.findByText(/90% · At threshold/)).toBeTruthy();
    expect(screen.getByText(/120% · Over budget/)).toBeTruthy();
  });
  it('empty state', async () => {
    mt.budgets.mockResolvedValueOnce([]);
    render1(<SaasBudgets role="finops" />);
    expect(await screen.findByText(/No budgets set/i)).toBeTruthy();
  });
  it('COST GATE: no confident verdict on estimate/unbudgeted rows, and excluded cross-currency spend never reads as $0', async () => {
    mt.budgets.mockResolvedValueOnce([
      { scope: 'Project: ml', budgetUsd: 800, spentUsd: 540, thresholdPct: 90, currency: 'USD', spentBasis: 'estimate', comparable: false }, // estimate → no verdict
      { scope: 'Unallocated (untagged)', budgetUsd: 0, spentUsd: 0, thresholdPct: 0, currency: 'EUR', spentBasis: 'estimate', comparable: false, currencyMismatch: true, unbudgeted: true },
    ]);
    render1(<SaasBudgets role="finops" />);
    expect(await screen.findByText(/estimate — no verdict/)).toBeTruthy();
    expect(screen.getByText(/cross-currency — no verdict/)).toBeTruthy();
    expect(screen.getByText(/other currency/)).toBeTruthy(); // excluded foreign spend shown as "— (other currency)", not "$0.00"
    expect(screen.queryByText(/% · OK/)).toBeNull(); // never a false confident "under budget" on a non-comparable row
  });
});

describe('SaasFinancials', () => {
  it('shows whole-sub vs managed slice, and honestly renders forbidden access as —', async () => {
    mt.financials.mockResolvedValueOnce([
      { account: 'acme-eu', cloud: 'azure', wholeSubMtdUsd: null, managedSliceUsd: null, access: 'forbidden' },
    ]);
    render1(<SaasFinancials />);
    expect(await screen.findByText('acme-eu')).toBeTruthy();
    expect(screen.getByText('forbidden')).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2); // both spend cols dash when forbidden
  });
});
