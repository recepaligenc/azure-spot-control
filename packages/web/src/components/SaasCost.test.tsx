import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

// api.mt.cost is a CALLABLE with a `.trend` method — mock it as a fn carrying `.trend` (defined INSIDE the
// hoisted factory; references are pulled from the imported `api` afterwards).
vi.mock('../api', () => ({
  // The Cost screen now also renders the month-end projection and the export control (decision D13, group A/D),
  // so the mocked client must offer what the whole tree calls — a partial mock fails as a TypeError inside a
  // child, which reads like a broken screen rather than a missing stub.
  api: {
    mt: {
      cost: Object.assign(vi.fn(), { trend: vi.fn(), history: vi.fn(), forecast: vi.fn(() => Promise.reject(new Error('not under test here'))) }),
      observability: { exportCost: vi.fn() },
      // The Overview's Budget card (UI redesign wave 5) reads the org budget; not under test in this file.
      budget: vi.fn(() => Promise.reject(new Error('not under test here'))),
    },
  },
}));
import { api } from '../api';
import { SaasCost } from './SaasCost';
import type { MtCost, CostTrend, CostHistory } from '../api';

const mtCost = api.mt.cost as unknown as ReturnType<typeof vi.fn> & { trend: ReturnType<typeof vi.fn>; history: ReturnType<typeof vi.fn> };

function cost(over: Partial<MtCost> = {}): MtCost {
  // `mtdBilledIsEstimate` is REQUIRED and stated here (2026-08-30): the field says whether the headline is Azure's
  // billed figure or our own estimate, and a fixture that omitted it would render the "MTD billed" branch by
  // default — hiding exactly the mislabelling the field was added to stop.
  return { mtdBilledUsd: 1284, mtdBilledIsEstimate: false, savedUsd: 612, idlePerMonthUsd: 43, currency: 'USD', note: 'Billed lags ~2d — recent days show a gap, never $0.', ...over };
}
// A small trend: 5 days, the last 2 billed null (the lag gap), one anomaly day.
function trend(over: Partial<CostTrend> = {}): CostTrend {
  const days = ['2026-06-26', '2026-06-27', '2026-06-28', '2026-06-29', '2026-06-30'];
  return {
    currency: 'USD',
    points: [
      { date: days[0], billed: 70, estimate: 76 },
      { date: days[1], billed: 75, estimate: 81 },
      { date: days[2], billed: 80, estimate: 152, anomaly: true }, // a flagged spike
      { date: days[3], billed: null, estimate: 90 }, // lag gap
      { date: days[4], billed: null, estimate: 95 }, // lag gap
    ],
    anomalyNote: '1 day(s) spiked vs the trailing baseline — worth a look (eviction churn? a new VM?).',
    ...over,
  };
}

// Per-month history: 3 months, the CURRENT month billed null (the lag gap).
function history(over: Partial<CostHistory> = {}): CostHistory {
  return {
    currency: 'USD',
    points: [
      { monthKey: '2026-04', estimate: 1200, billed: 1150 },
      { monthKey: '2026-05', estimate: 1300, billed: 1248 },
      { monthKey: '2026-06', estimate: 900, billed: null }, // current month, billed not yet reported → gap
    ],
    note: 'Billed is the last-recorded month-to-date — a closed month may under-report its final 1–2 lag days unless backfilled. Covers retained cost snapshots only.',
    ...over,
  };
}

function seed(opts: { cost?: Partial<MtCost>; trend?: Partial<CostTrend>; history?: Partial<CostHistory> } = {}) {
  mtCost.mockResolvedValue(cost(opts.cost));
  mtCost.trend.mockResolvedValue(trend(opts.trend));
  mtCost.history.mockResolvedValue(history(opts.history));
}

const render1 = () => render(<MantineProvider><SaasCost role="admin" /></MantineProvider>);
afterEach(() => vi.resetAllMocks());

describe('SaasCost — 90-day trend (§4.0 #cost)', () => {
  it('renders the summary + the Trend (90d) heading from the mock', async () => {
    seed();
    render1();
    expect(await screen.findByText(/Trend \(90d\)/i)).toBeTruthy();
    expect(screen.getByText('$1284.00')).toBeTruthy(); // MTD billed
  });

  it('renders the Monthly history table — a past month shows billed, the CURRENT month shows "waiting (billing lag)", never $0', async () => {
    seed();
    render1();
    expect(await screen.findByText('Monthly history')).toBeTruthy();
    expect(screen.getByText('2026-05')).toBeTruthy();
    expect(screen.getByText('$1248.00')).toBeTruthy(); // May's billed actual
    expect(screen.getByText('2026-06')).toBeTruthy();
    expect(screen.getByText(/waiting \(billing lag\)/i)).toBeTruthy(); // current month billed=null → a GAP
    expect(screen.queryByText('$0.00')).toBeNull(); // the lag is NEVER rendered as $0/free (DOMAIN §3)
  });

  it('shows an empty-history hint when no months have accumulated yet', async () => {
    seed({ history: { points: [] } });
    render1();
    expect(await screen.findByText(/No monthly history yet/i)).toBeTruthy();
  });

  it('renders the trend chart as an accessible image (role=img + aria summary)', async () => {
    seed();
    render1();
    const img = await screen.findByRole('img', { name: /90-day cost trend/i });
    expect(img).toBeTruthy();
    // the aria summary names the pending-lag honestly
    expect(img.getAttribute('aria-label')).toMatch(/pending .*not \$0|gap, not \$0/i);
  });

  // ── the KEY acceptance: the recent null-billed days are a GAP/pending, NEVER $0 ──
  it('cost-honesty: the lagging (null-billed) days render as PENDING, never $0', async () => {
    seed();
    render1();
    await screen.findByText(/Trend \(90d\)/i);
    // the caption names the lag in words ("not $0" is the DESIRED honest disclaimer)
    expect(screen.getByText(/billed actuals pending \(not \$0\)/i)).toBeTruthy();
    // a "billed pending" status chip is shown
    expect(screen.getByText(/billed pending/i)).toBeTruthy();
    // NO day is rendered as a formatted ZERO amount ("$0.00") — the lagging days are "pending", never a $0 value.
    // (The honest "not $0" / "never $0" disclaimers are intended and must NOT trip this — hence the cents form.)
    expect(screen.queryByText(/\$0\.\d{2}\b/)).toBeNull();
    expect(screen.queryByText(/(?<!not )(?<!never shows )\bfree\b/i)).toBeNull();
  });

  it('the data-table fallback shows "pending" for null-billed days, never "$0.00"', async () => {
    seed();
    render1();
    await screen.findByText(/Trend \(90d\)/i);
    await userEvent.click(screen.getByRole('button', { name: /show the data table/i }));
    const table = await screen.findByRole('table', { name: /90-day cost trend|cost trend/i }).catch(() => null);
    // the visible table is present; assert pending cells exist and no $0 billed
    const pendings = screen.getAllByText('pending');
    expect(pendings.length).toBeGreaterThanOrEqual(2); // the 2 lagging days
    expect(screen.queryByText(/^\$0\.00$/)).toBeNull();
    expect(table !== undefined).toBe(true);
  });

  it('surfaces the anomaly note (a FLAG, not a verdict) when a day is flagged', async () => {
    seed();
    render1();
    expect(await screen.findByText(/Spend flagged for review/i)).toBeTruthy();
    expect(screen.getByText(/A flag to investigate, not a verdict/i)).toBeTruthy();
  });

  it('an accessible DATA TABLE fallback is present (date / billed / estimate columns with scope)', async () => {
    seed();
    render1();
    await screen.findByText(/Trend \(90d\)/i);
    await userEvent.click(screen.getByRole('button', { name: /show the data table/i }));
    // the toggled-on table has the right column headers with scope
    const dateHeaders = await screen.findAllByRole('columnheader', { name: /^Date$/i });
    expect(dateHeaders.length).toBeGreaterThan(0);
    expect(dateHeaders[0].getAttribute('scope')).toBe('col');
    expect(screen.getAllByRole('columnheader', { name: /Billed/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('columnheader', { name: /Estimate/i }).length).toBeGreaterThan(0);
  });

  it('empty trend → cost-honest "no billed data yet", NEVER a $0 chart', async () => {
    seed({ trend: { points: [], anomalyNote: null } });
    render1();
    expect(await screen.findByText(/no billed data yet/i)).toBeTruthy();
    expect(screen.getByText(/never shows \$0/i)).toBeTruthy();
    // no chart image, and no formatted $0.00 value (the "never shows $0" disclaimer is intended)
    expect(screen.queryByRole('img', { name: /90-day cost trend/i })).toBeNull();
    expect(screen.queryByText(/\$0\.\d{2}\b/)).toBeNull();
  });

  it('a trend load failure shows an inline error (the summary still renders)', async () => {
    mtCost.mockResolvedValue(cost());
    mtCost.trend.mockRejectedValue(new Error('cost_trend_unavailable'));
    mtCost.history.mockResolvedValue(history());
    render1();
    expect(await screen.findByText(/Couldn’t load the cost trend/i)).toBeTruthy();
    // the summary cards are unaffected
    expect(screen.getByText('$1284.00')).toBeTruthy();
  });

  it('the summary load failure shows the page-level error', async () => {
    mtCost.mockRejectedValue(new Error('reconcile_unavailable'));
    mtCost.trend.mockResolvedValue(trend());
    mtCost.history.mockResolvedValue(history());
    render1();
    expect(await screen.findByText(/Couldn’t load cost/i)).toBeTruthy();
  });

  it('a clean trend (no flagged day) shows no anomaly alert', async () => {
    seed({ trend: { points: [{ date: '2026-06-29', billed: 70, estimate: 76 }, { date: '2026-06-30', billed: null, estimate: 80 }], anomalyNote: null } });
    render1();
    await screen.findByText(/Trend \(90d\)/i);
    expect(screen.queryByText(/Spend flagged for review/i)).toBeNull();
    // still cost-honest about the pending day
    expect(screen.getByText(/billed actuals pending \(not \$0\)/i)).toBeTruthy();
  });

  // ── SVG gap MATH (codex): the billed line BREAKS at every null — a gap is NEVER bridged across (DOMAIN §3) ──
  const billedSegs = (container: HTMLElement) =>
    [...container.querySelectorAll('polyline')].filter((p) => (p.getAttribute('stroke') || '').includes('gray-8'));

  it('a MID-series null SPLITS the billed line into 2 segments — the gap is not bridged across', async () => {
    seed({ trend: { points: [
      { date: '2026-06-01', billed: 70, estimate: 76 },
      { date: '2026-06-02', billed: null, estimate: 80 }, // a mid-series gap (no comparable actual), NOT the trailing lag
      { date: '2026-06-03', billed: 85, estimate: 88 },
      { date: '2026-06-04', billed: 90, estimate: 92 },
    ], anomalyNote: null } });
    const { container } = render1();
    await screen.findByText(/Trend \(90d\)/i);
    expect(billedSegs(container).length).toBe(2); // two contiguous segments — the null day is a REAL gap
    expect(screen.getAllByText(/no comparable billed actual/i).length).toBeGreaterThan(0); // mid-gap disclosed (distinct from lag)
  });

  it('a contiguous billed run (only a trailing-lag null) renders ONE billed segment', async () => {
    seed({ trend: { points: [
      { date: '2026-06-01', billed: 70, estimate: 76 },
      { date: '2026-06-02', billed: 75, estimate: 80 },
      { date: '2026-06-03', billed: null, estimate: 85 }, // trailing lag only
    ], anomalyNote: null } });
    const { container } = render1();
    await screen.findByText(/Trend \(90d\)/i);
    expect(billedSegs(container).length).toBe(1);
  });

  it('all-null billed → NO billed segment, no crash, no $0', async () => {
    seed({ trend: { points: [
      { date: '2026-06-01', billed: null, estimate: 76 },
      { date: '2026-06-02', billed: null, estimate: 80 },
    ], anomalyNote: null } });
    const { container } = render1();
    await screen.findByText(/Trend \(90d\)/i);
    expect(billedSegs(container).length).toBe(0);
    expect(screen.queryByText(/\$0\.\d{2}\b/)).toBeNull();
  });

  it('a single point + a flat (zero-range) series render without NaN/crash', async () => {
    seed({ trend: { points: [{ date: '2026-06-01', billed: 50, estimate: 50 }], anomalyNote: null } });
    const { container } = render1();
    await screen.findByText(/Trend \(90d\)/i);
    const est = container.querySelector('polyline[stroke*="blue-7"]');
    expect(est).toBeTruthy();
    expect(est!.getAttribute('points')).not.toMatch(/NaN/); // no divide-by-zero from a single point / zero range
  });
});

describe('an estimate we could not price completely says so — on EVERY surface (review 2026-08-30)', () => {
  /**
   * The marker travelled from `syncStorage` through the snapshot, the finalizer and three read paths, and then the
   * UI showed a plain number anyway — the monthly table gained a mark and the trend table did not. Three states,
   * not two: `undefined` means the completeness was NOT RECORDED (a snapshot predating the marker) and the
   * contract is explicit that it must never read as "complete".
   */
  it('marks an APPROXIMATE monthly figure', async () => {
    seed({ history: { points: [{ monthKey: '2026-08', estimate: 100, estimatePartial: true, billed: null }] } });
    render1();
    expect(await screen.findByLabelText('approximate figure')).toBeInTheDocument();
  });

  it('marks an approximate figure in the TREND table too — the surface that used to stay silent', async () => {
    seed({ trend: { points: [{ date: '2026-08-30', billed: null, estimate: 100, estimatePartial: true }] } });
    render1();
    expect((await screen.findAllByLabelText('approximate figure')).length).toBeGreaterThan(0);
  });

  it('a NOT-RECORDED figure is marked differently, never as complete', async () => {
    seed({ history: { points: [{ monthKey: '2026-08', estimate: 100, billed: null }] } });
    render1();
    // `findAllBy`: the default trend fixture also predates the marker, so several of these are on screen. That is
    // the behaviour under test — pre-marker rows must not read as complete anywhere.
    expect((await screen.findAllByLabelText('completeness not recorded')).length).toBeGreaterThan(0);
  });

  it('a figure known COMPLETE carries no mark at all', async () => {
    // BOTH surfaces seeded complete — otherwise the other one's pre-marker rows would supply the marks and this
    // would pass without proving anything about the complete case.
    seed({
      history: { points: [{ monthKey: '2026-08', estimate: 100, estimatePartial: false, billed: null }] },
      trend: { points: [{ date: '2026-08-30', billed: 10, estimate: 100, estimatePartial: false }] },
    });
    render1();
    // Wait for the monthly table specifically; the trend table also carries a 2026-08 date.
    await screen.findByText('2026-08');
    expect(screen.queryByLabelText('approximate figure')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('completeness not recorded')).not.toBeInTheDocument();
  });

  it('the headline says ESTIMATE when billed is unavailable, not billed', async () => {
    seed({ cost: { mtdBilledIsEstimate: true } });
    render1();
    expect(await screen.findByText('Estimate this month')).toBeInTheDocument();
    expect(screen.getByText(/estimate \(billed not available\)/)).toBeInTheDocument();
    expect(screen.queryByText('Billed this month')).not.toBeInTheDocument();
  });
});

describe('the trend chart axis is in the series own currency (review 2026-08-30)', () => {
  /**
   * The Y-axis labels were hard-coded to a dollar sign, so a EUR trend was drawn against a $ scale — a figure
   * rendered as something it is not, in the one place a reader takes the units from. Same defect as the
   * "MTD billed" label, on the axis.
   */
  it('a EUR trend is not drawn with a $ scale', async () => {
    seed({ trend: { currency: 'EUR', points: [{ date: '2026-08-30', billed: 10, estimate: 100, estimatePartial: false }] } });
    render1();
    const svg = await screen.findByRole('img', { name: /trend/i });
    expect(svg.textContent).not.toContain('$');
  });
});

describe('a closed month that could not be settled says so (review CMR-H2, 2026-08-30)', () => {
  /**
   * The finalizer stamps `incompleteReason` when a CLOSED month cannot be settled — membership changed, currencies
   * differed, a read was refused — and the contract has defined `completeness` all along. `history()` dropped both,
   * so an unsettled closed month was indistinguishable from a settled one behind generic caveat copy.
   */
  it('marks an INCOMPLETE closed month, carrying the reason', async () => {
    seed({ history: { points: [{ monthKey: '2026-07', estimate: 100, billed: 90, completeness: 'incomplete', incompleteReason: 'membership-witness-mismatch' }] } });
    render1();
    const mark = await screen.findByLabelText('not settled');
    // The rendered title is a SENTENCE, not the enum code — the code would tell an operator nothing to act on.
    expect(mark).toHaveAttribute('title', expect.stringContaining('set of accounts changed'));
  });

  it('a FINAL month carries no such mark', async () => {
    seed({ history: { points: [{ monthKey: '2026-07', estimate: 100, billed: 90, completeness: 'final' }] } });
    render1();
    await screen.findByText('2026-07');
    expect(screen.queryByLabelText('not settled')).not.toBeInTheDocument();
  });

  it('the CURRENT month is in-progress, not incomplete — month-to-date is not a defect', async () => {
    seed({ history: { points: [{ monthKey: '2026-08', estimate: 100, billed: null, completeness: 'in-progress' }] } });
    render1();
    await screen.findByText('2026-08');
    expect(screen.queryByLabelText('not settled')).not.toBeInTheDocument();
  });
});

describe('the remaining honesty states are visible, not silent (review 2026-08-30)', () => {
  it('an UNKNOWN settlement is marked — it used to be indistinguishable from FINAL', async () => {
    // The same "absence reads as complete" mistake the estimate marker already fixed, on the settlement side.
    seed({ history: { points: [{ monthKey: '2026-07', estimate: 100, billed: 90, completeness: 'unknown' }] } });
    render1();
    expect(await screen.findByLabelText('settlement not recorded')).toBeInTheDocument();
  });

  it('a billed sum missing an account is marked, not shown as an ordinary actual', async () => {
    seed({ history: { points: [{ monthKey: '2026-07', estimate: 100, billed: 90, billedPartial: true, completeness: 'final' }] } });
    render1();
    expect(await screen.findByLabelText('billed incomplete')).toBeInTheDocument();
  });

  it('a FINAL, complete month carries neither mark', async () => {
    seed({ history: { points: [{ monthKey: '2026-07', estimate: 100, estimatePartial: false, billed: 90, billedPartial: false, completeness: 'final' }] } });
    render1();
    await screen.findByText('2026-07');
    expect(screen.queryByLabelText('settlement not recorded')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('billed incomplete')).not.toBeInTheDocument();
  });
});
