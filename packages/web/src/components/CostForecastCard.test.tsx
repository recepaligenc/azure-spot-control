import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({ api: { mt: { cost: Object.assign(() => {}, { forecast: vi.fn() }) } } }));
import { api } from '../api';
import { CostForecastCard } from './CostForecastCard';

const forecast = (api.mt.cost as unknown as { forecast: ReturnType<typeof vi.fn> }).forecast;
const show = () => render(<MantineProvider><CostForecastCard /></MantineProvider>);
afterEach(() => vi.clearAllMocks());

const f = (over: Partial<Record<string, unknown>> = {}) => ({
  spentSoFar: 120, projectedTotal: 180, naiveProjection: 240, currency: 'USD',
  basis: 'estimate', scheduleAware: true, asOf: '2026-09-19T00:00:00.000Z',
  assumptions: ['schedule holds', 'the estimate covers compute + disk + public IP — network egress and snapshots are NOT measured'],
  ...over,
});

describe('CostForecastCard — the projection nothing had ever rendered (D13 group A)', () => {
  it('shows the projection AND this month\'s pace — two honest figures, neither a "saving"', async () => {
    forecast.mockResolvedValue(f());
    show();
    expect(await screen.findByText('$180.00')).toBeInTheDocument();
    expect(screen.getByText('$240.00')).toBeInTheDocument();
    expect(screen.getByText("at this month's pace so far")).toBeInTheDocument();
    expect(screen.queryByText('without the schedule')).toBeNull(); // DA1: that label claimed a saving that did not exist
    // The pace is a CHECK on the projection (a big gap means the schedule ahead differs from how the boxes ran so far).
    expect(screen.getByText('if the schedules hold')).toBeInTheDocument();
  });

  it('renders the SERVER’s caveats verbatim, including what the estimate never measured', async () => {
    forecast.mockResolvedValue(f());
    show();
    expect(await screen.findByText(/network egress and snapshots are NOT measured/)).toBeInTheDocument();
    expect(screen.getByText(/· schedule holds/)).toBeInTheDocument();
  });

  it('every caveat is listed separately — none is dropped when there are several', async () => {
    const many = ['schedule holds', 'no eviction or rate change', 'from MTD estimate over 19/30 days', 'a fourth caveat'];
    forecast.mockResolvedValue(f({ assumptions: many }));
    show();
    for (const a of many) expect(await screen.findByText(`· ${a}`)).toBeInTheDocument();
  });

  it('states the BASIS, because a projection off our estimate is a different claim from one off the bill', async () => {
    forecast.mockResolvedValue(f({ basis: 'billed' }));
    const { unmount } = show();
    expect(await screen.findByText('from billed')).toBeInTheDocument();
    unmount();
    forecast.mockResolvedValue(f({ basis: 'estimate' }));
    show();
    expect(await screen.findByText('from estimate')).toBeInTheDocument();
  });

  it('never presents the number as a bill', async () => {
    forecast.mockResolvedValue(f());
    show();
    expect(await screen.findByText('A projection, not a bill.')).toBeInTheDocument();
  });

  it('a failing projection is a candid line, not a crashed Cost screen', async () => {
    forecast.mockRejectedValue(new Error('boom'));
    show();
    expect(await screen.findByText('The projection is unavailable right now.')).toBeInTheDocument();
  });
});
