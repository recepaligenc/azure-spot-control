import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

// The Budgets tab (UI redesign 2026-12, wave 5): the organisation-wide budget first, then the project rows, and the two
// "+ budget" buttons of the approved mock, wired to the real budget writes (PUT /mt/budget, POST /mt/budget/projects).
vi.mock('../api', () => ({
  api: {
    mt: {
      budgets: vi.fn(),
      budget: Object.assign(vi.fn(), { setOrg: vi.fn(), setProject: vi.fn(), setTag: vi.fn(), tags: vi.fn() }),
    },
  },
}));
import { api } from '../api';
import { SaasBudgets } from './SaasBudgets';
import type { MtOrgBudget } from '../api';

const mt = api.mt as unknown as {
  budgets: ReturnType<typeof vi.fn>;
  budget: ReturnType<typeof vi.fn> & { setOrg: ReturnType<typeof vi.fn>; setProject: ReturnType<typeof vi.fn>; tags: ReturnType<typeof vi.fn> };
};
const ORG = (target: number): MtOrgBudget => ({
  target, spent: 198, currency: 'USD', spentCurrency: 'USD', thresholdPct: 80, spentBasis: 'billed',
  currencyMismatch: false, comparable: true, over: false, nearLimit: false,
});
afterEach(() => vi.resetAllMocks());
beforeEach(() => { mt.budget.tags.mockResolvedValue([]); });
const show = () => render(<MantineProvider><SaasBudgets role="finops" /></MantineProvider>);

describe('Budgets tab', () => {
  it('lists the organisation budget first, with its billed spend and verdict', async () => {
    mt.budgets.mockResolvedValue([]);
    mt.budget.mockResolvedValue(ORG(500));
    show();
    expect(await screen.findByText('Whole organisation')).toBeInTheDocument();
    expect(screen.getByText('$500.00')).toBeInTheDocument();
    expect(screen.getByText('40% · OK')).toBeInTheDocument();
  });

  it('lists every saved tag budget, on every key, as "tag <key>=<value>" rows, with their basis and status', async () => {
    mt.budgets.mockResolvedValue([]);
    mt.budget.mockResolvedValue(ORG(0));
    const tagBudget = (tagKey: string, label: string, target: number, currencyMismatch: boolean) => ({
      id: `tag:${tagKey}:${label}`, scope: 'tag', project: label, tagKey, label, target, spent: 0,
      currency: 'USD', spentCurrency: 'USD', thresholdPct: 90, spentBasis: 'estimate', currencyMismatch, comparable: false, over: false, nearLimit: false,
    });
    mt.budget.tags.mockResolvedValue([tagBudget('project', 'portal', 400, true), tagBudget('team', 'platform', 300, false)]);
    show();
    const row = (await screen.findByText('tag project=portal')).closest('tr') as HTMLElement;
    expect(mt.budget.tags).toHaveBeenCalledWith();
    expect(within(row).getByText('$400.00')).toBeInTheDocument();
    expect(within(row).getByText('estimate · network excluded')).toBeInTheDocument();
    expect(within(row).getByText('cross-currency — no verdict')).toBeInTheDocument();
    // a key other than "project" is listed too (UI-F-006: it used to be saved but never shown)
    const team = screen.getByText('tag team=platform').closest('tr') as HTMLElement;
    expect(within(team).getByText('$300.00')).toBeInTheDocument();
    expect(within(team).getByText('estimate — no verdict')).toBeInTheDocument();
  });

  it('"+ Organisation budget" sets the org-wide budget, then the list is read again', async () => {
    mt.budgets.mockResolvedValue([]);
    mt.budget.mockResolvedValueOnce(ORG(0)).mockResolvedValue(ORG(500));
    mt.budget.setOrg.mockResolvedValue(ORG(500));
    show();
    await userEvent.click(await screen.findByRole('button', { name: '+ Organisation budget' }));
    const dialog = await screen.findByRole('dialog', { name: 'Organisation budget' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Monthly budget (USD)' }), '500');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save budget' }));
    expect(mt.budget.setOrg).toHaveBeenCalledWith({ target: 500, thresholdPct: 80 });
    expect(await screen.findByText('Organisation budget set: $500.00 a month, alert at 80%.')).toBeInTheDocument();
    expect(await screen.findByText('Whole organisation')).toBeInTheDocument();
  });

  it('"+ Project / tag budget" sets a project budget', async () => {
    mt.budgets.mockResolvedValue([]);
    mt.budget.mockResolvedValue(ORG(0));
    mt.budget.setProject.mockResolvedValue({ id: 'b1', scope: 'project', project: 'ml', label: 'ml', target: 800, spent: 0, currency: 'USD', thresholdPct: 90 });
    show();
    await userEvent.click(await screen.findByRole('button', { name: '+ Project / tag budget' }));
    const dialog = await screen.findByRole('dialog', { name: 'Project or tag budget' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Project' }), 'ml');
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Monthly budget/ }), '800');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save budget' }));
    expect(mt.budget.setProject).toHaveBeenCalledWith({ project: 'ml', target: 800, thresholdPct: 80 });
    expect(await screen.findByText('Budget set for project ml: $800.00 a month.')).toBeInTheDocument();
  });
});
