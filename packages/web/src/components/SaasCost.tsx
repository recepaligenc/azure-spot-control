import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Box, Button, Card, Group, Loader, SimpleGrid, Stack, Table, Text, VisuallyHidden } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api, type MtCost, type CostTrend, type CostHistory, type CostForecast, type MtOrgBudget } from '../api';
import type { SaasRole } from './SaasSidebar';
import { CostExport } from './CostExport';
import { CostForecastCard, type ForecastRead } from './CostForecastCard';
import { spendSeries } from './overview-model';
import { formatMoney } from '../lib/money';
import { debugLog } from '../lib/debug';
import { ALERT_A11Y } from './alert-a11y';

/**
 * The Cost section's Overview tab (UI redesign 2026-12, wave 5 — the approved Mock 2 `cost` frame): four figure cards
 * (billed this month · month-end forecast · saving · budget), the daily spend of the last 30 days beside what it was
 * spent on, and the monthly history. Below them the details the cards summarise: the month-end projection with the
 * server's own assumptions and the 90-day billed-vs-estimate trend; then the export (the mock's Export tab lives on
 * this page — it has no view of its own).
 *
 * EVERY READ IS INDEPENDENT AND FAIL-SOFT: one broken read leaves its own card with "—" and a reason; the rest renders.
 * Every money figure says what it is — billed or estimate, which machines, which components — and estimates say
 * "network excluded" (DOMAIN §3). Unknown is "—", never $0.
 *
 * Cost-honesty (DOMAIN §3) made VISUAL in the 90-day trend: Cost Management billed actuals LAG ~2 days, so the most
 * recent ~2 days have NO billed value yet (`billed: null`). They render as a GAP — the billed line stops and a dashed
 * "pending" segment marks the lag — NEVER a drop to $0/free. The estimate line continues through the gap (clearly
 * labelled). An `anomaly` day is a FLAG to investigate (spend > ~1.5× the trailing baseline), never a verdict.
 *
 * No chart dependency (the repo has none): a lightweight, accessible inline SVG. The SVG carries role="img" +
 * <title>/<desc>, and a toggleable DATA TABLE fallback makes every point screen-reader reachable. Lines are
 * distinguished by DASH PATTERN + LABELS, not colour alone (WCAG 1.4.1). Colours are dark/high-contrast.
 */
type Read<T> = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; d: T };
type TL = Read<CostTrend>;
type HL = Read<CostHistory>;

const failure = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/**
 * The honesty mark for an estimate we could not price completely — ONE component, so every surface says the same
 * thing (review, 2026-08-30: the monthly table rendered a mark and the trend table did not).
 *
 * THREE states, not two. `true` = known approximate. `false` = known complete. `undefined` = NOT RECORDED — a
 * snapshot written before the marker existed — and the contract is explicit that this must never be read as
 * "complete". Rendering nothing for `undefined` would do exactly that, so it gets its own quieter mark.
 */
/**
 * Why a closed month could not be settled, in words an operator can act on. The API returns a CODE; showing the
 * code would be showing our internals and would tell nobody what to do about it — `forbidden` is a role to grant,
 * `currency-mismatch` is not actionable at all.
 */
const INCOMPLETE_REASON: Record<string, string> = {
  'capability-skipped': 'This account could not be settled because billing readout was skipped for it.',
  forbidden: 'Settling this month needs the "Cost Management Reader" role on the subscription.',
  unauthorized: 'The account credential was rejected when reading the final bill.',
  'provider-unavailable': 'Azure could not return the final bill for this month.',
  'membership-witness-mismatch': 'The set of accounts changed during the month, so a single total would not be comparable.',
  'currency-mismatch': 'Accounts billed in different currencies, which cannot be summed into one total.',
};

function PartialMark({ v }: { v: boolean | undefined }) {
  if (v === false) return null;
  const approx = v === true;
  return (
    <Text
      span
      size="xs"
      c="dimmed"
      aria-label={approx ? 'approximate figure' : 'completeness not recorded'}
      title={approx
        // Not only disk/IP any more: a missing COMPUTE rate makes the figure just as approximate, and naming one
        // cause would send an operator looking in the wrong place (review, 2026-08-30).
        ? 'Some boxes could not be fully priced — this figure is approximate and may be high or low.'
        : 'This snapshot predates the completeness marker, so whether it priced everything was not recorded.'}
    >
      {approx ? ' ≈' : ' ?'}
    </Text>
  );
}

export function SaasCost({ role }: { role: SaasRole }) {
  const [cost, setCost] = useState<Read<MtCost>>({ s: 'loading' });
  const [tl, setTl] = useState<TL>({ s: 'loading' });
  const [hl, setHl] = useState<HL>({ s: 'loading' });
  const [forecast, setForecast] = useState<ForecastRead>({ s: 'loading' });
  const [budget, setBudget] = useState<Read<MtOrgBudget>>({ s: 'loading' });

  useEffect(() => {
    let live = true;
    // Promise.resolve().then: a client that throws synchronously still ends as that card's error, never a crashed page.
    const load = <T,>(read: string, call: () => Promise<T>, done: (r: Read<T>) => void, fallback: string) => {
      debugLog('cost.overview.read.start', { read });
      Promise.resolve().then(call).then(
        (d) => { debugLog('cost.overview.read.end', { read, outcome: 'ok' }); if (live) done({ s: 'ok', d }); },
        (e: unknown) => { debugLog('cost.overview.read.end', { read, outcome: 'error' }); if (live) done({ s: 'error', m: failure(e, fallback) }); },
      );
    };
    load('summary', () => api.mt.cost(), setCost, 'failed to load');
    load('trend', () => api.mt.cost.trend(), setTl, 'failed to load trend');
    load('history', () => api.mt.cost.history(), setHl, 'failed to load history');
    load('forecast', () => api.mt.cost.forecast(), (r: Read<CostForecast>) => setForecast(r.s === 'ok' ? { s: 'ok', f: r.d } : r), 'failed to load the forecast');
    load('org-budget', () => api.mt.budget(), setBudget, 'failed to load the org budget');
    return () => { live = false; };
  }, []);

  const c = cost.s === 'ok' ? cost.d : null;
  return (
    <Stack>
      {cost.s === 'error' ? <Alert color="red" title="Couldn’t load cost">{cost.m}</Alert> : null}
      <SimpleGrid cols={{ base: 1, xs: 2, lg: 4 }}>
        <BilledFigure cost={cost} />
        <ForecastFigure forecast={forecast} />
        <SavingFigure cost={cost} />
        <BudgetFigure budget={budget} />
      </SimpleGrid>
      {/* The server's own disclosure for the figures (billing lag, idle = disk + IP, a partial storage sync). */}
      {c ? <Text size="xs" c="dimmed">{c.note}</Text> : null}

      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <DailySpend tl={tl} />
        <SpentOn cost={cost} />
      </SimpleGrid>

      <Card withBorder>
        <CardTitle>Monthly history</CardTitle>
        <MonthlyHistory hl={hl} />
      </Card>

      {/* The details behind the cards: the projection with the server's own assumptions, and the full 90-day trend. */}
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <CostForecastCard read={forecast} />
        <Card withBorder>
          <Text fw={600} mb="xs">Trend (90d) — billed vs estimate</Text>
          <TrendChart tl={tl} />
        </Card>
      </SimpleGrid>

      <CostExport role={role} />
    </Stack>
  );
}

/* ── the four figure cards ─────────────────────────────────────────────────────────────────────────────────────── */

const CardTitle = ({ children }: { children: ReactNode }) => <Text component="h2" fw={700} fz="md" mt={0} mb={0}>{children}</Text>;
const Scope = ({ children }: { children: ReactNode }) => <Text size="sm" c="dimmed">{children}</Text>;

function Figure({ label, figure, loading, children }: { label: string; figure: string; loading: boolean; children: ReactNode }) {
  return (
    <Card withBorder>
      <Text size="sm" c="dimmed">{label}</Text>
      {loading
        ? <Loader size="sm" my={6} aria-label={`Loading ${label.toLowerCase()}`} />
        : <Text fz={26} fw={700} lh={1.2}>{figure}</Text>}
      <Stack gap={2} mt={4}>{children}</Stack>
    </Card>
  );
}

function BilledFigure({ cost }: { cost: Read<MtCost> }) {
  const c = cost.s === 'ok' ? cost.d : null;
  // `mtdBilledUsd` falls back to our own estimate when Azure's bill is not available; the label must say which.
  const estimate = c?.mtdBilledIsEstimate === true;
  return (
    <Figure label={estimate ? 'Estimate this month' : 'Billed this month'} figure={c ? formatMoney(c.mtdBilledUsd, c.currency) : '—'} loading={cost.s === 'loading'}>
      <Scope>
        {!c
          ? 'The figure could not be read right now'
          : estimate
            ? 'estimate (billed not available) · machines we manage, Azure · compute + disk + IP · network excluded'
            : 'billed · machines we manage, Azure · every bill line incl. network · the last ~2 days are not in yet'}
      </Scope>
    </Figure>
  );
}

function ForecastFigure({ forecast }: { forecast: ForecastRead }) {
  const f = forecast.s === 'ok' ? forecast.f : null;
  return (
    <Figure label="Month-end forecast" figure={f ? formatMoney(f.projectedTotal, f.currency) : '—'} loading={forecast.s === 'loading'}>
      <Scope>
        {!f
          ? 'The forecast could not be read right now'
          : f.basis === 'estimate'
            ? 'estimate · machines we manage, Azure · compute + disk + IP · network excluded · if schedules stay the same'
            : 'projection from the bill so far, the rest estimated · machines we manage, Azure · if schedules stay the same'}
      </Scope>
    </Figure>
  );
}

function SavingFigure({ cost }: { cost: Read<MtCost> }) {
  const c = cost.s === 'ok' ? cost.d : null;
  return (
    <Figure label="Saving (estimate)" figure={c ? formatMoney(c.savedUsd, c.currency) : '—'} loading={cost.s === 'loading'}>
      <Scope>{c ? 'estimate · compute not spent in off hours · machines we manage, Azure' : 'The saving could not be read right now'}</Scope>
      {c ? (
        <Scope>An asleep box still bills disk + IP — not free: {formatMoney(c.idlePerMonthUsd, c.currency)}/mo per asleep box (estimate).</Scope>
      ) : null}
    </Figure>
  );
}

/**
 * This month's spend as a percentage of the ORGANISATION-WIDE budget (`GET /mt/budget`). The percentage names the total
 * it divides ("of $500.00 budget") and the spend says its basis — billed, or an estimate that leaves network out.
 * No org budget set (target 0) or spend in another currency than the budget → "—" with the reason, never a number.
 * The over/under words come from the server's own `comparable` verdict only (a complete bill in the budget's currency).
 */
function BudgetFigure({ budget }: { budget: Read<MtOrgBudget> }) {
  const label = 'Budget';
  if (budget.s !== 'ok') {
    return <Figure label={label} figure="—" loading={budget.s === 'loading'}><Scope>The org budget could not be read right now</Scope></Figure>;
  }
  const b = budget.d;
  if (b.target <= 0) {
    return <Figure label={label} figure="—" loading={false}><Scope>No organisation-wide budget is set · set one in the Budgets tab</Scope></Figure>;
  }
  if (b.currencyMismatch) {
    return (
      <Figure label={label} figure="—" loading={false}>
        <Scope>This month’s spend is in {b.spentCurrency}, the {formatMoney(b.target, b.currency)} budget in {b.currency} — not comparable</Scope>
      </Figure>
    );
  }
  const pct = Math.round((b.spent / b.target) * 100);
  return (
    <Figure label={label} figure={`${pct}%`} loading={false}>
      <Scope>of {formatMoney(b.target, b.currency)} budget</Scope>
      <Scope>{b.spentBasis === 'billed' ? 'billed this month vs org budget' : 'estimate this month vs org budget · network excluded'}</Scope>
      {b.comparable
        ? (b.over ? <Scope>Over the budget</Scope> : b.nearLimit ? <Scope>Past the {b.thresholdPct}% alert threshold</Scope> : null)
        : <Scope>{b.spentBasis === 'billed' ? 'Part of the bill could not be read — no over/under verdict' : 'An estimate understates the bill — no over/under verdict'}</Scope>}
    </Figure>
  );
}

/* ── daily spend and what it was spent on ──────────────────────────────────────────────────────────────────────── */

function DailySpend({ tl }: { tl: TL }) {
  const t = tl.s === 'ok' ? tl.d : null;
  return (
    // The chart fills its card's height (BUILD-PLAN layout rule), so the card is a column and the bars take the rest.
    <Card withBorder style={{ display: 'flex', flexDirection: 'column' }}>
      <CardTitle>Daily spend</CardTitle>
      <Text size="xs" c="dimmed">90 days recorded, the last 30 shown · machines we manage, Azure</Text>
      {tl.s === 'loading' ? <Loader size="sm" mt="sm" aria-label="Loading daily spend" /> : null}
      {tl.s === 'error' ? <Text size="sm" c="dimmed" mt="sm">Daily spend could not be read right now.</Text> : null}
      {t && t.points.length === 0 ? <Text size="sm" c="dimmed" mt="sm">No spend recorded yet — a missing day is never drawn as $0.</Text> : null}
      {t && t.points.length > 0 ? <SpendBars trend={t} /> : null}
    </Card>
  );
}

const BILLED_BAR = 'linear-gradient(var(--mantine-color-brand-5), var(--mantine-color-violet-5))';

/**
 * The last 30 days as bars. A day with no billed figure yet (Cost Management lags ~2 days) shows the ESTIMATE, drawn
 * apart (pale, dashed) — never a $0 bar. A day the trend flags (`anomaly`) is red: a flag to review, not a verdict.
 */
function SpendBars({ trend }: { trend: CostTrend }) {
  const s = spendSeries(trend.points, 30);
  const flagged = new Set(trend.points.slice(-30).filter((p) => p.anomaly).map((p) => p.date));
  const fmt = (n: number) => formatMoney(n, trend.currency);
  const first = s.bars[0]?.date ?? '';
  const last = s.bars[s.bars.length - 1]?.date ?? '';
  // With no billed day in the window there is no billed total — "billed $0 over 0 days" would read as a free month.
  const billedPart = s.billedDays > 0 ? `Billed ${fmt(s.billedTotal)} over ${s.billedDays} day${s.billedDays === 1 ? '' : 's'}` : 'No billed day yet';
  const estimatePart = s.estimateDays > 0 ? `estimate ${fmt(s.estimateTotal)} over the last ${s.estimateDays} day${s.estimateDays === 1 ? '' : 's'}` : '';
  const desc = `Daily spend ${first} to ${last}, machines we manage, Azure. ${billedPart}`
    + (estimatePart ? `; ${estimatePart} (billed not reported yet, network excluded)` : '')
    + `. Highest day ${fmt(s.max)}.`
    + (flagged.size > 0 ? ` ${flagged.size} day${flagged.size === 1 ? '' : 's'} marked for review.` : '');
  return (
    <Stack gap={6} mt="sm" style={{ flex: 1 }}>
      <Text size="xs" c="dimmed">Top of scale: {fmt(s.max)} per day</Text>
      <Box
        role="img"
        aria-label={desc}
        style={{ display: 'flex', alignItems: 'flex-end', gap: 3, flex: 1, minHeight: 140, borderBottom: '1px solid var(--mantine-color-gray-4)' }}
      >
        {s.bars.map((b) => {
          const marked = flagged.has(b.date);
          const look = b.basis === 'billed'
            ? { background: marked ? 'var(--mantine-color-red-7)' : BILLED_BAR }
            : { background: marked ? 'var(--mantine-color-red-0)' : 'var(--mantine-color-brand-0)', border: `1px dashed var(--mantine-color-${marked ? 'red' : 'brand'}-7)` };
          return (
            <Box
              key={b.date}
              title={`${b.date}: ${fmt(b.value)} ${b.basis === 'billed' ? 'billed' : 'estimate, network excluded'}${b.partial ? ' (incomplete)' : ''}${marked ? ' · marked for review' : ''}`}
              style={{
                flex: 1,
                minWidth: 0,
                height: `${s.max > 0 ? Math.max(2, (b.value / s.max) * 100) : 0}%`,
                borderRadius: '3px 3px 0 0',
                ...look,
              }}
            />
          );
        })}
      </Box>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Text size="xs" c="dimmed">{first}</Text>
        <Text size="xs" c="dimmed">{last}</Text>
      </Group>
      <Group gap="md" wrap="wrap">
        <Swatch look={{ background: BILLED_BAR }}>Billed</Swatch>
        <Swatch look={{ background: 'var(--mantine-color-brand-0)', border: '1px dashed var(--mantine-color-brand-7)' }}>Estimate — billed not reported yet, network excluded</Swatch>
        {flagged.size > 0 ? <Swatch look={{ background: 'var(--mantine-color-red-7)' }}>Marked for review</Swatch> : null}
      </Group>
      <Text size="sm">{billedPart}{estimatePart ? ` · ${estimatePart}` : ''}</Text>
      {s.anyPartial ? <Text size="xs" c="dimmed">Some days could not be priced completely; their bars are approximate.</Text> : null}
      {flagged.size > 0 ? (
        <Text size="sm">
          Marked: {[...flagged].join(', ')} — {trend.anomalyNote ?? 'spend rose sharply against the days before'} A flag to review, not a verdict.
        </Text>
      ) : null}
    </Stack>
  );
}

function Swatch({ look, children }: { look: CSSProperties; children: ReactNode }) {
  return (
    <Group gap={6} wrap="nowrap">
      <Box aria-hidden w={12} h={12} style={{ borderRadius: 2, ...look }} />
      <Text size="xs">{children}</Text>
    </Group>
  );
}

/** The bill's components, as DOMAIN §3 lists them. */
const BILL_COMPONENTS = ['Compute', 'Disk', 'Public IP', 'Snapshots', 'Network'] as const;

/**
 * "What it was spent on" — shares of THIS MONTH'S BILL. No route returns the bill split by component (the billed reads
 * return one total per account or per observed resource), and a share worked out from our estimate would be presented
 * as the bill's, so every share is "—" and the card says why. The total the shares would divide is named.
 */
function SpentOn({ cost }: { cost: Read<MtCost> }) {
  const c = cost.s === 'ok' ? cost.d : null;
  const total = !c
    ? cost.s === 'loading' ? 'Share of this month’s bill' : 'Share of this month’s bill — the bill could not be read right now'
    : c.mtdBilledIsEstimate
      ? 'Share of this month’s bill — only an estimate exists so far, so there is no bill to divide'
      : `Share of this month’s bill, ${formatMoney(c.mtdBilledUsd, c.currency)} billed · machines we manage, Azure`;
  return (
    <Card withBorder>
      <CardTitle>What it was spent on</CardTitle>
      <Text size="xs" c="dimmed">{total}</Text>
      <Stack gap={8} mt="sm">
        {BILL_COMPONENTS.map((name) => (
          <Box key={name}>
            <Group justify="space-between" wrap="nowrap">
              <Text size="sm">{name}</Text>
              <Text size="sm" fw={700}>—</Text>
            </Group>
            <Box aria-hidden h={8} style={{ borderRadius: 99, background: 'var(--mantine-color-gray-1)' }} />
          </Box>
        ))}
      </Stack>
      <Text size="sm" c="dimmed" mt="sm">
        Per-component billed data is not available: nothing in the product reads this month’s bill split by component yet,
        so no share is shown. Shares are never worked out from estimates. An asleep box is not free — its disk and IP are on
        the bill.
      </Text>
    </Card>
  );
}

// Per-month final spend — a retrospective. billed is null for the CURRENT month (Cost Management lags ~2d) → shown
// as "waiting (billing lag)" (a GAP), NEVER $0/free (DOMAIN §3 cost honesty). A month with no data simply doesn't appear.
function MonthlyHistory({ hl }: { hl: HL }) {
  if (hl.s === 'loading') return <Group justify="center" p="md"><Loader size="sm" aria-label="Loading monthly history" /></Group>;
  if (hl.s === 'error') return <Alert color="red" variant="light">Couldn’t load monthly history</Alert>;
  if (hl.d.points.length === 0) return <Text size="sm" c="dimmed">No monthly history yet — cost snapshots accumulate over time.</Text>;
  const cur = hl.d.currency;
  // This is a READ-ONLY table (no links/buttons), so its horizontal-scroll region has NO focusable children — the
  // region itself must therefore be keyboard-reachable so a keyboard user can scroll it at narrow widths (axe
  // `scrollable-region-focusable`, §4.5). `type="native"` makes THIS element the scroll container; tabIndex/role/
  // aria-label make it focusable + announced. (SaasBoxes' table needs none of this — its rows carry focusable
  // box-name links, which already satisfy the rule.)
  return (
    <Table.ScrollContainer minWidth={340} type="native" tabIndex={0} role="region" aria-label="Monthly spend history, horizontally scrollable">
      <Table striped withTableBorder aria-label="Monthly spend history">
        <Table.Thead>
          <Table.Tr><Table.Th>Month</Table.Th><Table.Th ta="right">Estimate (network excluded)</Table.Th><Table.Th ta="right">Billed (recorded)</Table.Th></Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {hl.d.points.map((p) => (
            <Table.Tr key={p.monthKey}>
              <Table.Td>{p.monthKey}</Table.Td>
              <Table.Td ta="right">
                {formatMoney(p.estimate, cur)}
                {/* An estimate we could not price completely is shown as approximate rather than exact — the
                    marker travelled from syncStorage all the way here and used to be dropped at every hop. */}
                <PartialMark v={p.estimatePartial} />
              </Table.Td>
              <Table.Td ta="right">
                {p.billed == null ? <Text span size="sm" c="dimmed">waiting (billing lag)</Text> : formatMoney(p.billed, cur)}
                {/* A CLOSED month the finalizer could not settle is not the same as a settled one, and the API has
                    been returning that verdict while this table showed only generic caveat copy underneath. */}
                {p.completeness === 'incomplete' && (
                  <Text span size="xs" c="orange" aria-label="not settled" title={[(p.incompleteReason && INCOMPLETE_REASON[p.incompleteReason]) ?? 'This closed month could not be settled against the final bill.',
                    p.incompleteAt ? `Recorded ${new Date(p.incompleteAt).toLocaleDateString()}.` : null].filter(Boolean).join(' ')}> !</Text>
                )}
                {/* `unknown` rendered as nothing was indistinguishable from `final` — the same "absence reads as
                    complete" mistake the estimate marker already fixed, on the settlement side. */}
                {p.completeness === 'unknown' && (
                  <Text span size="xs" c="dimmed" aria-label="settlement not recorded" title="This month predates the settlement verdict, so whether it was settled against the final bill was not recorded."> ?</Text>
                )}
                {/* A billed sum that omitted an account is not an ordinary actual. */}
                {p.billedPartial && (
                  <Text span size="xs" c="dimmed" aria-label="billed incomplete" title="Billed could not be read for every account, so this total is short by an unknown amount."> ≈</Text>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {hl.d.note && <Text size="xs" c="dimmed" mt="xs">{hl.d.note}</Text>}
    </Table.ScrollContainer>
  );
}

function TrendChart({ tl }: { tl: TL }) {
  const [showTable, setShowTable] = useState(false);

  if (tl.s === 'loading') return <Group justify="center" p="md"><Loader size="sm" aria-label="Loading cost trend" /></Group>;
  if (tl.s === 'error') return <Alert color="red" variant="light" title="Couldn’t load the cost trend">{tl.m}</Alert>;

  const { points, currency, anomalyNote } = tl.d;
  // Empty: cost-honest "no billed data yet" — NEVER a $0 chart (DOMAIN §3).
  if (points.length === 0) {
    return <Text c="dimmed" size="sm" py="md">No billed data yet for this workspace — the trend appears once Cost Management reports actuals (it never shows $0 for a missing day).</Text>;
  }

  const billedVals = points.map((p) => p.billed).filter((b): b is number => b != null);
  const estVals = points.map((p) => p.estimate);
  const allVals = [...billedVals, ...estVals];
  const maxV = Math.max(...allVals, 1);
  const minV = 0; // a money axis starts at 0 (but a NULL day is a gap, never plotted AT 0)
  const lagDays = points.filter((p) => p.billed == null).length;
  const fmt = (n: number) => formatMoney(n, currency);

  // ── geometry ── (padL/padB leave room for the y-$ scale + x-date labels — §4.4 vision audit: a cost chart with
  // no axis context can't be read for VALUES, only shape; a minimal scale + the date range makes it interpretable.)
  const W = 720, H = 220, padL = 52, padR = 12, padT = 12, padB = 30;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  const x = (i: number) => padL + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => padT + innerH - ((v - minV) / (maxV - minV || 1)) * innerH;

  // billed line — split into CONTIGUOUS segments, breaking at EVERY null day, so a gap (the trailing ~2-day lag OR a
  // mid-series day with no comparable billed actual) renders as a REAL gap — never one polyline bridged straight
  // across a missing day (codex: filtering nulls into a single line erases the gap, defeating the §3 cost-honesty).
  const billedSegments: string[] = [];
  {
    let seg: string[] = [];
    points.forEach((p, i) => {
      if (p.billed != null) seg.push(`${x(i)},${y(p.billed)}`);
      else if (seg.length) { billedSegments.push(seg.join(' ')); seg = []; }
    });
    if (seg.length) billedSegments.push(seg.join(' '));
  }
  // estimate polyline — continues through the gap (every day has an estimate).
  const estPts = points.map((p, i) => `${x(i)},${y(p.estimate)}`).join(' ');
  // The TRAILING lag run (the recent pending days) — DISTINCT from a mid-series gap: only the trailing run gets the
  // dashed "pending bridge" + the "Last ~Nd pending" label (billing lags ~2d). A mid-series null is "no comparable
  // actual" (e.g. a currency-mismatch day), surfaced separately — it just shows as an absent segment in the chart.
  let trailingNulls = 0;
  for (let i = points.length - 1; i >= 0 && points[i].billed == null; i--) trailingNulls++;
  const hasTrailingLag = trailingNulls > 0 && trailingNulls < points.length;
  const lastBilledBeforeLagI = hasTrailingLag ? points.length - 1 - trailingNulls : -1;
  const midGapDays = lagDays - trailingNulls; // nulls that are NOT the trailing lag (unavailable / non-comparable)
  const anomalies = points.map((p, i) => ({ p, i })).filter(({ p }) => p.anomaly);

  const billedRange = billedVals.length ? `${fmt(Math.min(...billedVals))}–${fmt(Math.max(...billedVals))}/day` : 'no billed days';
  const desc = `90-day cost trend. Billed actuals ${billedRange}.${trailingNulls > 0 ? ` The most recent ${trailingNulls} day${trailingNulls === 1 ? '' : 's'} are pending (billing lags ~2 days), shown as a gap — not $0.` : ''}${midGapDays > 0 ? ` ${midGapDays} earlier day${midGapDays === 1 ? '' : 's'} have no comparable billed actual (also a gap, not $0).` : ''} The estimate line continues through any gap.${anomalies.length ? ` ${anomalies.length} day(s) flagged for review.` : ''}`;

  return (
    <Stack gap="xs">
      {/* The legend doubles as the non-colour key (WCAG 1.4.1): each series named + its line style described. */}
      <Group gap="lg">
        <Group gap={6}>
          <svg width={26} height={10} aria-hidden="true"><line x1={0} y1={5} x2={26} y2={5} stroke="var(--mantine-color-gray-8)" strokeWidth={2.5} /></svg>
          <Text size="xs">Billed (actual)</Text>
        </Group>
        <Group gap={6}>
          <svg width={26} height={10} aria-hidden="true"><line x1={0} y1={5} x2={26} y2={5} stroke="var(--mantine-color-blue-7)" strokeWidth={2} strokeDasharray="5 3" /></svg>
          <Text size="xs">Estimate</Text>
        </Group>
        {trailingNulls > 0 ? <StatusBadge color="gray">Last ~{trailingNulls}d: billed pending</StatusBadge> : null}
        {midGapDays > 0 ? <StatusBadge color="gray">{midGapDays} day{midGapDays === 1 ? '' : 's'}: no comparable actual</StatusBadge> : null}
        {anomalies.length > 0 ? <StatusBadge color="red">{anomalies.length} flagged</StatusBadge> : null}
      </Group>

      <svg
        role="img"
        aria-label={desc}
        viewBox={`0 0 ${W} ${H}`}
        style={{ width: '100%', height: 'auto', overflow: 'visible' }}
        preserveAspectRatio="none"
      >
        <title>90-day cost trend</title>
        <desc>{desc}</desc>
        {/* AXES (§4.4): a faint max gridline + $0 baseline, the y-$ scale (max + 0, rounded) and the x-date range
            (first → last day). Labels use the AA-safe dimmed token. The "$0" here is the AXIS ORIGIN (the scale), NOT
            a data value — a missing/pending DAY is still a gap, never plotted at $0. */}
        <line x1={padL} y1={y(maxV)} x2={W - padR} y2={y(maxV)} stroke="var(--mantine-color-gray-3)" strokeWidth={1} />
        <line x1={padL} y1={y(0)} x2={W - padR} y2={y(0)} stroke="var(--mantine-color-gray-4)" strokeWidth={1} />
        {/* The axis labels are in the SERIES' OWN CURRENCY (review, 2026-08-30). They were hard-coded to a dollar
            sign, so a EUR or GBP trend was drawn with a $ scale — a figure rendered as something it is not, which
            is the same defect as the "MTD billed" label, in the one place a reader takes the units from. */}
        {/* The MAX label carries the currency (review, 2026-08-30): it was hard-coded to a dollar sign, so a EUR
            trend was drawn against a $ scale — a figure rendered as something it is not, in the one place a reader
            takes the units from.

            The ORIGIN stays a bare "0" and is deliberately NOT formatted as money. Rendering it as "$0.00" was my
            first attempt and it broke four cost-honesty tests, correctly: this chart must never show a money zero,
            because a $0 reads as "free" and a pending day is a GAP, not a zero. The origin is the scale; only the
            max needs to name the units. */}
        <text x={padL - 6} y={y(maxV) + 3} textAnchor="end" fontSize={10} fill="var(--mantine-color-dimmed)">{fmt(Math.round(maxV))}</text>
        <text x={padL - 6} y={y(0) + 3} textAnchor="end" fontSize={10} fill="var(--mantine-color-dimmed)">0</text>
        <text x={padL} y={H - 8} fontSize={10} fill="var(--mantine-color-dimmed)">{points[0].date}</text>
        <text x={W - padR} y={H - 8} textAnchor="end" fontSize={10} fill="var(--mantine-color-dimmed)">{points[points.length - 1].date}</text>
        {/* estimate (continues through every gap), dashed */}
        <polyline points={estPts} fill="none" stroke="var(--mantine-color-blue-7)" strokeWidth={1.5} strokeDasharray="5 3" />
        {/* billed (actual) — ONE solid polyline PER contiguous segment; the line BREAKS at every null day so a gap
            (trailing lag OR a mid-series unavailable day) is visibly absent, never bridged across (DOMAIN §3). */}
        {billedSegments.map((seg, k) => (
          <polyline key={k} points={seg} fill="none" stroke="var(--mantine-color-gray-8)" strokeWidth={2.5} />
        ))}
        {/* the dashed "pending" bridge from the last billed day to the right edge — ONLY for the TRAILING lag run;
            marks the recent-days gap as pending, NOT a $0 drop. (A mid-series gap gets no bridge — it stays absent.) */}
        {hasTrailingLag ? (
          <line
            x1={x(lastBilledBeforeLagI)} y1={y(points[lastBilledBeforeLagI].billed as number)}
            x2={x(points.length - 1)} y2={y(points[lastBilledBeforeLagI].billed as number)}
            stroke="var(--mantine-color-gray-5)" strokeWidth={1.5} strokeDasharray="2 3"
          />
        ) : null}
        {/* anomaly markers (a FLAG, not a verdict): a ring on the flagged day's estimate point */}
        {anomalies.map(({ p, i }) => (
          <circle key={p.date} cx={x(i)} cy={y(p.estimate)} r={4} fill="none" stroke="var(--mantine-color-red-7)" strokeWidth={2} />
        ))}
        {/* a subtle marker at the trailing-lag boundary so sighted users see WHERE billed stops before the pending run */}
        {hasTrailingLag ? <circle cx={x(lastBilledBeforeLagI)} cy={y(points[lastBilledBeforeLagI].billed as number)} r={3} fill="var(--mantine-color-gray-8)" /> : null}
      </svg>

      {/* The cost-honesty caption: the lag is NAMED, in words — null is pending, never $0 (DOMAIN §3). */}
      {trailingNulls > 0 ? (
        <Text size="xs" c="dimmed">Last ~{trailingNulls} day{trailingNulls === 1 ? '' : 's'}: billed actuals pending (not $0) — Cost Management lags ~2 days. The estimate continues through the gap.</Text>
      ) : null}
      {midGapDays > 0 ? (
        <Text size="xs" c="dimmed">{midGapDays} earlier day{midGapDays === 1 ? '' : 's'} have no comparable billed actual — shown as a gap, never $0.</Text>
      ) : null}

      {/* The anomaly note — a FLAG to investigate, surfaced when present. */}
      {/* FILLED (not light): orange is a warm hue whose light-variant title can't reach WCAG AA on its pale tint
          (the harness color-contrast gate); filled at shade 6 lets autoContrast pick BLACK text (8.17:1), keeping the
          orange caution semantic AA-safe — the project's documented warm-hue pattern. */}
      {anomalyNote ? <Alert {...ALERT_A11Y} color="orange.6" variant="filled" title="Spend flagged for review">{anomalyNote} (A flag to investigate, not a verdict.)</Alert> : null}

      {/* Accessible DATA TABLE fallback — ALWAYS in the DOM for assistive tech (ONE table, ONE id → aria-controls is
          always valid); the toggle only changes VISUAL visibility. A block wrapper keeps the HTML valid (a <table>
          must not sit inside the <span> Mantine VisuallyHidden renders by default — codex). */}
      <Group>
        <Button size="compact-xs" variant="subtle" onClick={() => { debugLog('cost.trend.table.toggle', { show: !showTable }); setShowTable((s) => !s); }} aria-expanded={showTable} aria-controls="cost-trend-table">
          {showTable ? 'Hide the data table' : 'Show the data table'}
        </Button>
      </Group>
      {showTable ? (
        <TrendTable points={points} currency={currency} />
      ) : (
        <VisuallyHidden component="div">
          <TrendTable points={points} currency={currency} />
        </VisuallyHidden>
      )}
    </Stack>
  );
}

function TrendTable({ points, currency }: { points: CostTrend['points']; currency: string }) {
  const fmt = (n: number) => formatMoney(n, currency);
  return (
    <Table id="cost-trend-table" striped withTableBorder fz="xs">
      <caption style={{ captionSide: 'top', textAlign: 'left' }}>90-day cost trend — billed (actual) vs estimate per day. A pending day has no billed actual yet (not $0).</caption>
      <Table.Thead>
        <Table.Tr>
          <Table.Th scope="col">Date</Table.Th>
          <Table.Th scope="col">Billed ({currency})</Table.Th>
          <Table.Th scope="col">Estimate ({currency})</Table.Th>
          <Table.Th scope="col">Flag</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {points.map((p) => (
          <Table.Tr key={p.date}>
            <Table.Td>{p.date}</Table.Td>
            {/* a null billed day is "pending", NEVER "$0" (DOMAIN §3 cost-honesty in the accessible view too) */}
            <Table.Td>{p.billed == null ? <Text span size="xs" c="dimmed">pending</Text> : fmt(p.billed)}</Table.Td>
            <Table.Td>{fmt(p.estimate)}<PartialMark v={p.estimatePartial} /></Table.Td>
            <Table.Td>{p.anomaly ? <StatusBadge color="red">flagged</StatusBadge> : ''}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}
