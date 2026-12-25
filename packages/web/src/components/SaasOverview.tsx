import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Box, Button, Card, Group, Loader, SimpleGrid, Stack, Text, ThemeIcon } from '@mantine/core';
import type { CloudConnectionV1 } from '@idlezero/contracts';
import { api, type AlertsView, type CostForecast, type CostTrend, type MtAccount, type MtCost, type MtEviction, type MtVm } from '../api';
import { debugLog } from '../lib/debug';
import { formatMoney } from '../lib/money';
import { IconAlertTriangle, IconCoin, IconMoon, IconServer2, type IconProps } from '../icons';
import { StatusBadge } from './StatusBadge';
import { navForRole, visibleWorkspaceNav, type SaasRole, type SaasView, type TabCloud } from './SaasSidebar';
import {
  PROBLEM_KIND_LABEL, aboveMaxPriceCount, awsConnectedCount, problemItems, problemKinds, spendSeries, type ProblemItem,
} from './overview-model';
import { fleetCounts } from './SaasBoxes';

/**
 * The home screen "Overview" (UI redesign 2026-12, wave 2 — the approved Mock 2 `home` frame): four figure cards, the
 * last 30 days of spend beside the list of what needs attention, and the four spot counters.
 *
 * EVERY READ IS INDEPENDENT AND FAIL-SOFT (the shell's lesson: one broken read must never take the page down). Each card
 * says "—" or a short "unavailable" note for its own failed read and keeps the rest of the page working.
 *
 * Role-shaped, never a 403 tile: the money cards and the spend chart exist only for the roles the cost routes allow
 * (the same `cost` nav entry — `navForRole`), and AWS connections are read only when the role's AWS nav holds the AWS
 * accounts or machines. Every other read here is member-readable.
 *
 * NO PROVIDER CALL: AWS is read from the connection LIST only. Reading AWS inventory is a live connection check on the
 * server (one at a time per connection, and it records its outcome), which a page every member opens on every visit
 * must not trigger — AWS machines are counted on the Machines screen.
 *
 * Domain truth (DOMAIN §3/§4, BUILD-PLAN criterion 5): every money figure says billed or estimate and which machines;
 * an estimate says "network excluded"; an unknown figure is "—", never $0; asleep machines still bill disk and IP;
 * eviction, capacity, quota and max price are four separate counters.
 */

type Read<T> = { s: 'off' } | { s: 'loading' } | { s: 'error' } | { s: 'ok'; d: T };

// Loaders and size functions live at module level so the read hook's effect does not re-run on every render.
const loadVms = () => api.mt.vms.list();
const loadAccounts = () => api.mt.accounts();
const loadAlerts = () => api.mt.alerts();
const loadEviction = () => api.mt.eviction();
const loadCost = () => api.mt.cost();
const loadForecast = () => api.mt.cost.forecast();
const loadTrend = () => api.mt.cost.trend();
const loadConnections = () => api.cloudConnections.list();
const listSize = (d: readonly unknown[]) => d.length;
const oneSize = () => 1;
const alertsSize = (d: AlertsView) => d.alerts.length;
const trendSize = (d: CostTrend) => d.points.length;

/** The HTTP status of a failed request (the API client's errors carry one), else null — never the message or body. */
function httpStatus(e: unknown): number | null {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return typeof status === 'number' ? status : null;
}

/** One read with its own state; debug lines carry the read's name, outcome, count and duration — never the body. */
function useRead<T>(name: string, enabled: boolean, load: () => Promise<T>, size: (d: T) => number): Read<T> {
  const [st, setSt] = useState<Read<T>>(enabled ? { s: 'loading' } : { s: 'off' });
  useEffect(() => {
    if (!enabled) {
      setSt({ s: 'off' });
      return;
    }
    let live = true;
    const started = Date.now();
    setSt({ s: 'loading' });
    debugLog('overview.read.start', { read: name });
    // A loader that throws before returning a promise is a failed read like any other — never an uncaught effect error.
    new Promise<T>((resolve) => resolve(load())).then(
      (d) => {
        if (live) setSt({ s: 'ok', d });
        debugLog('overview.read.end', { read: name, outcome: 'ok', count: size(d), ms: Date.now() - started });
      },
      (e: unknown) => {
        if (live) setSt({ s: 'error' });
        debugLog('overview.read.end', { read: name, outcome: 'error', status: httpStatus(e), ms: Date.now() - started });
      },
    );
    return () => { live = false; };
  }, [name, enabled, load, size]);
  return st;
}

const dataOf = <T,>(r: Read<T>): T | null => (r.s === 'ok' ? r.d : null);

const hasView = (groups: { items: { v: SaasView }[] }[], v: SaasView) => groups.some((g) => g.items.some((i) => i.v === v));

export function SaasOverview({
  role,
  canOpen,
  onOpenBox,
  onOpenAccount,
  onOpenView,
}: {
  role: SaasRole;
  /** Whether the role may open a screen in a cloud — a problem row offers its button only then. */
  canOpen: (v: SaasView, cloud: TabCloud) => boolean;
  onOpenBox: (id: string) => void;
  onOpenAccount: (id: string) => void;
  onOpenView: (v: SaasView, cloud: TabCloud) => void;
}) {
  // The cost routes allow org-admin, finops and auditor — the same roles that hold the Cost nav entry.
  const canSeeCost = hasView(navForRole(role), 'cost');
  // AWS connections are read for the roles whose AWS nav holds the AWS accounts or machines.
  const awsNav = visibleWorkspaceNav(role, __MOCK__, 'aws');
  const canSeeAws = hasView(awsNav, 'accounts') || hasView(awsNav, 'boxes');

  const vms = useRead<MtVm[]>('vms', true, loadVms, listSize);
  const connections = useRead<CloudConnectionV1[]>('cloud-connections', canSeeAws, loadConnections, listSize);
  const accounts = useRead<MtAccount[]>('accounts', true, loadAccounts, listSize);
  const alerts = useRead<AlertsView>('alerts', true, loadAlerts, alertsSize);
  const eviction = useRead<MtEviction>('eviction', true, loadEviction, oneSize);
  const cost = useRead<MtCost>('cost', canSeeCost, loadCost, oneSize);
  const forecast = useRead<CostForecast>('cost-forecast', canSeeCost, loadForecast, oneSize);
  const trend = useRead<CostTrend>('cost-trend', canSeeCost, loadTrend, trendSize);

  const vmList = dataOf(vms);
  const problemSources = canSeeAws ? [vms, accounts, alerts, connections] : [vms, accounts, alerts];
  const problemsLoading = problemSources.some((r) => r.s === 'loading');
  const failedCount = problemSources.filter((r) => r.s === 'error').length;
  const problemsFailed = { all: failedCount === problemSources.length, some: failedCount > 0 && failedCount < problemSources.length };
  const items = problemItems(vmList, dataOf(accounts), dataOf(alerts)?.alerts ?? null, dataOf(connections));

  return (
    <Stack gap="md">
      <SimpleGrid cols={canSeeCost ? { base: 1, sm: 2, lg: 4 } : { base: 1, sm: 2 }} spacing="md">
        <MachinesCard vms={vms} connections={connections} />
        {canSeeCost ? <BilledCard cost={cost} forecast={forecast} /> : null}
        {canSeeCost ? <SavedCard cost={cost} /> : null}
        <ProblemsCard items={items} loading={problemsLoading} failed={problemsFailed} />
      </SimpleGrid>
      {/* The server's own disclosure for the money cards (billing lag, idle = disk + IP, and when the estimate is
          approximate). Without it the billed/saved figures read as exact even when some boxes could not be priced. */}
      {canSeeCost && dataOf(cost)?.note ? (
        <Text size="xs" c="dimmed" data-testid="overview-cost-note">
          {dataOf(cost)?.note}
        </Text>
      ) : null}

      <SimpleGrid cols={canSeeCost ? { base: 1, md: 2 } : 1} spacing="md">
        {canSeeCost ? <SpendCard trend={trend} /> : null}
        <AttentionCard
          items={items}
          loading={problemsLoading}
          failed={problemsFailed}
          canOpen={canOpen}
          onOpenBox={onOpenBox}
          onOpenAccount={onOpenAccount}
          onOpenView={onOpenView}
        />
      </SimpleGrid>

      <SpotCard eviction={eviction} vms={vms} />
    </Stack>
  );
}

/* ── the four figure cards ─────────────────────────────────────────────────────────────────────────────────────── */

function Kpi({ icon: Icon, color, label, figure, loading, children }: {
  icon: ComponentType<IconProps>;
  color: string;
  label: string;
  figure: string;
  loading: boolean;
  children: ReactNode;
}) {
  return (
    <Card>
      <Group
        justify="space-between"
        align="flex-start"
        wrap="nowrap"
        pb="sm"
        mb="sm"
        style={{ borderBottom: '1px dashed var(--mantine-color-gray-3)' }}
      >
        {/* The icon tile is decoration: the label beside the figure carries the meaning. */}
        <ThemeIcon size={46} radius={10} variant="light" color={color} style={{ border: '1px solid currentColor' }} aria-hidden>
          <Icon size={24} stroke={1.8} />
        </ThemeIcon>
        <Stack gap={2} align="flex-end" style={{ minWidth: 0 }}>
          <Text size="sm" c="dimmed" ta="right">{label}</Text>
          {loading
            ? <Loader size="sm" aria-label={`Loading ${label.toLowerCase()}`} />
            : <Text fz={24} fw={800} lh={1.1} ta="right">{figure}</Text>}
        </Stack>
      </Group>
      <Stack gap={2}>{children}</Stack>
    </Card>
  );
}

const Scope = ({ children }: { children: ReactNode }) => <Text size="sm" c="dimmed">{children}</Text>;

function MachinesCard({ vms, connections }: { vms: Read<MtVm[]>; connections: Read<CloudConnectionV1[]> }) {
  const list = dataOf(vms);
  const f = list ? fleetCounts(list) : null;
  const conns = dataOf(connections);
  const aws = conns ? awsConnectedCount(conns) : 0;
  const extra = f ? [f.transitioning > 0 ? `${f.transitioning} changing state` : null, f.other > 0 ? `${f.other} in an unknown state` : null].filter(Boolean) : [];
  // The count is Azure boxes; AWS is named by its connected accounts only (no provider call here — see the header).
  const awsLine = aws > 0 ? `AWS: ${aws} connected account${aws === 1 ? '' : 's'} — see Machines` : null;
  return (
    <Kpi icon={IconServer2} color="teal" label="Machines" figure={f ? `${f.running} running` : '—'} loading={vms.s === 'loading'}>
      {f ? (
        <Scope>
          {f.asleep} asleep · {f.attention} need attention{extra.length ? ` · ${extra.join(' · ')}` : ''} · Azure
          {awsLine ? ` · ${awsLine}` : ''}
        </Scope>
      ) : vms.s === 'loading' ? null : <Scope>Azure machines unavailable right now.{awsLine ? ` ${awsLine}` : ''}</Scope>}
      {connections.s === 'error' ? <Text size="xs" c="dimmed">AWS accounts unavailable right now.</Text> : null}
    </Kpi>
  );
}

function BilledCard({ cost, forecast }: { cost: Read<MtCost>; forecast: Read<CostForecast> }) {
  const c = dataOf(cost);
  const f = dataOf(forecast);
  // `mtdBilledUsd` falls back to our own estimate when Azure's bill is not available; the label must say which.
  const isEstimate = c?.mtdBilledIsEstimate === true;
  const forecastLine = f
    ? `month-end forecast ${formatMoney(f.projectedTotal, f.currency)}${f.basis === 'estimate' ? ' (estimate, network excluded)' : ''}`
    : forecast.s === 'loading' ? 'month-end forecast loading…' : 'month-end forecast unavailable';
  return (
    <Kpi
      icon={IconCoin}
      color="brand"
      label={isEstimate ? 'Estimate this month' : 'Billed this month'}
      figure={c ? formatMoney(c.mtdBilledUsd, c.currency) : '—'}
      loading={cost.s === 'loading'}
    >
      <Scope>
        {c
          ? isEstimate
            ? 'Azure estimate this month (billed not available) · compute + disk + IP, network excluded'
            : 'Azure, billed this month'
          : 'Billed figure unavailable right now'}
        {' · '}{forecastLine}
      </Scope>
    </Kpi>
  );
}

function SavedCard({ cost }: { cost: Read<MtCost> }) {
  const c = dataOf(cost);
  return (
    <Kpi icon={IconMoon} color="green" label="Saved by sleeping" figure={c ? formatMoney(c.savedUsd, c.currency) : '—'} loading={cost.s === 'loading'}>
      <Scope>{c ? 'Estimate · compute not spent while asleep — disk and IP still bill' : 'Saving unavailable right now'}</Scope>
    </Kpi>
  );
}

type Failed = { all: boolean; some: boolean };

function ProblemsCard({ items, loading, failed }: { items: ProblemItem[]; loading: boolean; failed: Failed }) {
  const allFailed = failed.all;
  const kinds = problemKinds(items);
  return (
    <Kpi
      icon={IconAlertTriangle}
      color="red"
      label="Problems"
      figure={allFailed ? '—' : `${items.length} ${items.length === 1 ? 'problem' : 'problems'}`}
      loading={loading}
    >
      <Scope>
        {allFailed ? 'Problems unavailable right now' : kinds.length ? kinds.map((k) => PROBLEM_KIND_LABEL[k]).join(' · ') : 'Nothing needs attention'}
      </Scope>
      {failed.some ? <Text size="xs" c="dimmed">Some sources could not be read — the count may be short.</Text> : null}
    </Kpi>
  );
}

/* ── spend chart and the attention list ────────────────────────────────────────────────────────────────────────── */

const CardTitle = ({ children }: { children: ReactNode }) => <Text component="h2" fw={700} fz="md" mt={0} mb={0}>{children}</Text>;

function SpendCard({ trend }: { trend: Read<CostTrend> }) {
  const t = dataOf(trend);
  return (
    // The chart fills its card's height (BUILD-PLAN layout rule), so the card is a column and the bars take the rest.
    <Card style={{ display: 'flex', flexDirection: 'column' }}>
      <CardTitle>Last 30 days spend</CardTitle>
      {trend.s === 'loading' ? <Loader size="sm" mt="sm" aria-label="Loading spend" /> : null}
      {trend.s === 'error' ? <Text size="sm" c="dimmed" mt="sm">Spend history unavailable right now.</Text> : null}
      {t && t.points.length === 0 ? <Text size="sm" c="dimmed" mt="sm">No spend recorded yet — the chart appears once cost data exists (a missing day is never shown as $0).</Text> : null}
      {t && t.points.length > 0 ? <SpendChart trend={t} /> : null}
    </Card>
  );
}

function SpendChart({ trend }: { trend: CostTrend }) {
  const s = spendSeries(trend.points);
  const fmt = (n: number) => formatMoney(n, trend.currency);
  const first = s.bars[0]?.date ?? '';
  const last = s.bars[s.bars.length - 1]?.date ?? '';
  const desc = `Daily spend ${first} to ${last}, Azure. Billed ${fmt(s.billedTotal)} over ${s.billedDays} day${s.billedDays === 1 ? '' : 's'}`
    + (s.estimateDays > 0 ? `; estimate ${fmt(s.estimateTotal)} over the last ${s.estimateDays} day${s.estimateDays === 1 ? '' : 's'} (billed not reported yet, network excluded).` : '.')
    + ` Highest day ${fmt(s.max)}.`;
  return (
    <Stack gap={6} mt="sm" style={{ flex: 1 }}>
      <Text size="xs" c="dimmed">Top of scale: {fmt(s.max)} per day</Text>
      <Box
        role="img"
        aria-label={desc}
        style={{ display: 'flex', alignItems: 'flex-end', gap: 3, flex: 1, minHeight: 140, borderBottom: '1px solid var(--mantine-color-gray-4)' }}
      >
        {s.bars.map((b) => (
          <Box
            key={b.date}
            title={`${b.date}: ${fmt(b.value)} ${b.basis === 'billed' ? 'billed' : 'estimate'}${b.partial ? ' (incomplete)' : ''}`}
            style={{
              flex: 1,
              minWidth: 0,
              height: `${s.max > 0 ? Math.max(2, (b.value / s.max) * 100) : 0}%`,
              borderRadius: '3px 3px 0 0',
              // Billed bars are solid (the mock's blue-to-violet); an estimate day is a pale dashed outline, so the two
              // bases never read as one series.
              ...(b.basis === 'billed'
                ? { background: 'linear-gradient(var(--mantine-color-brand-5), var(--mantine-color-violet-5))' }
                : { background: 'var(--mantine-color-brand-0)', border: '1px dashed var(--mantine-color-brand-7)' }),
            }}
          />
        ))}
      </Box>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Text size="xs" c="dimmed">{first}</Text>
        <Text size="xs" c="dimmed">{last}</Text>
      </Group>
      <Group gap="md" wrap="wrap">
        <Group gap={6} wrap="nowrap">
          <Box aria-hidden w={12} h={12} style={{ borderRadius: 2, background: 'linear-gradient(var(--mantine-color-brand-5), var(--mantine-color-violet-5))' }} />
          <Text size="xs">Billed (Azure)</Text>
        </Group>
        <Group gap={6} wrap="nowrap">
          <Box aria-hidden w={12} h={12} style={{ borderRadius: 2, background: 'var(--mantine-color-brand-0)', border: '1px dashed var(--mantine-color-brand-7)' }} />
          <Text size="xs">Estimate — billed not reported yet, network excluded</Text>
        </Group>
      </Group>
      <Text size="sm">
        Billed {fmt(s.billedTotal)} over {s.billedDays} day{s.billedDays === 1 ? '' : 's'}
        {s.estimateDays > 0 ? ` · estimate ${fmt(s.estimateTotal)} over the last ${s.estimateDays} day${s.estimateDays === 1 ? '' : 's'}` : ''}
      </Text>
      {s.anyPartial ? <Text size="xs" c="dimmed">Some days could not be priced completely; their bars are approximate.</Text> : null}
    </Stack>
  );
}

function AttentionCard({ items, loading, failed, canOpen, onOpenBox, onOpenAccount, onOpenView }: {
  items: ProblemItem[];
  loading: boolean;
  failed: Failed;
  canOpen: (v: SaasView, cloud: TabCloud) => boolean;
  onOpenBox: (id: string) => void;
  onOpenAccount: (id: string) => void;
  onOpenView: (v: SaasView, cloud: TabCloud) => void;
}) {
  const action = (i: ProblemItem): ReactNode => {
    const t = i.target;
    if (t?.type === 'box' && canOpen('boxes', 'azure')) {
      return <Button size="xs" variant="light" aria-label={`Open machine ${i.name}`} onClick={() => onOpenBox(t.id)}>Open machine</Button>;
    }
    if (t?.type === 'account' && canOpen('accounts', 'azure')) {
      return <Button size="xs" variant="light" aria-label={`Open account ${i.name}`} onClick={() => onOpenAccount(t.id)}>Open account</Button>;
    }
    if (t?.type === 'view' && canOpen(t.view, t.cloud)) {
      return t.view === 'accounts'
        ? <Button size="xs" variant="light" aria-label={`Open account ${i.name}`} onClick={() => onOpenView(t.view, t.cloud)}>Open account</Button>
        : <Button size="xs" variant="light" onClick={() => onOpenView(t.view, t.cloud)}>Open budgets</Button>;
    }
    return null;
  };
  return (
    <Card>
      <CardTitle>Needs attention</CardTitle>
      {loading && items.length === 0 ? <Loader size="sm" mt="sm" aria-label="Loading problems" /> : null}
      {!loading && items.length === 0
        ? <Text size="sm" c="dimmed" mt="sm">{failed.all ? 'Problems unavailable right now.' : 'Nothing needs attention'}</Text>
        : null}
      {items.length > 0 ? (
        <Box component="ul" mt="xs" style={{ listStyle: 'none', padding: 0, marginBottom: 0 }}>
          {items.map((i, idx) => (
            <Box
              component="li"
              key={i.key}
              py="xs"
              style={idx > 0 ? { borderTop: '1px solid var(--mantine-color-gray-2)' } : undefined}
            >
              <Group gap="sm" wrap="wrap" justify="space-between">
                <Group gap="xs" wrap="wrap" style={{ minWidth: 0 }}>
                  <StatusBadge color={i.cloud === 'AWS' ? 'orange' : 'blue'}>{i.cloud}</StatusBadge>
                  <Text fw={600} style={{ overflowWrap: 'anywhere' }}>{i.name}</Text>
                  <StatusBadge color={i.chip.color}>{i.chip.label}</StatusBadge>
                </Group>
                {action(i)}
              </Group>
              {i.detail ? <Text size="xs" c="dimmed" mt={2}>{i.detail}</Text> : null}
            </Box>
          ))}
        </Box>
      ) : null}
      {failed.some ? <Text size="xs" c="dimmed" mt="xs">Some sources could not be read — this list may be incomplete.</Text> : null}
    </Card>
  );
}

/* ── spot status ───────────────────────────────────────────────────────────────────────────────────────────────── */

function Counter({ label, value, scope }: { label: string; value: string; scope: string }) {
  return (
    <Stack gap={2}>
      <Text size="sm" c="dimmed">{label}</Text>
      <Text fz={20} fw={800} lh={1.2}>{value}</Text>
      <Text size="xs" c="dimmed">{scope}</Text>
    </Stack>
  );
}

function SpotCard({ eviction, vms }: { eviction: Read<MtEviction>; vms: Read<MtVm[]> }) {
  const e = dataOf(eviction);
  const list = dataOf(vms);
  const cov = e?.causeCoverage;
  const n = (v: number | undefined, r: Read<unknown>) => (v != null ? String(v) : r.s === 'loading' ? '…' : '—');
  const evictionScope = !e ? (eviction.s === 'loading' ? 'loading' : 'unavailable right now')
    : cov?.provenance === 'durable' ? `confirmed only · ${cov.provisional} provisional not counted`
      : cov?.provenance === 'legacy' ? 'unverified reports, not confirmed evictions'
        : 'last 30 days';
  return (
    <Card>
      <Group justify="space-between" gap="xs" mb="sm">
        <CardTitle>Spot status (last 30 days)</CardTitle>
        <StatusBadge color="blue">Azure spot</StatusBadge>
      </Group>
      {/* FOUR separate counters, never merged (DOMAIN §4): each cause has its own fix. */}
      <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="md">
        <Counter label="Evictions" value={n(e?.evictions30d, eviction)} scope={evictionScope} />
        <Counter label="Capacity blocked now" value={n(e?.capacityBlockedNow, eviction)} scope={e ? 'machines · retrying, never switched to on-demand' : 'unavailable right now'} />
        <Counter label="Quota blocked now" value={n(e?.quotaBlockedNow, eviction)} scope={e ? 'machines · needs a vCPU quota increase' : 'unavailable right now'} />
        <Counter label="Above max price now" value={n(list ? aboveMaxPriceCount(list) : undefined, vms)} scope={list ? 'machines · raise the max price to start' : 'unavailable right now'} />
      </SimpleGrid>
      <Text size="xs" c="dimmed" mt="sm">
        These are separate causes with separate fixes. Pending or expired evidence is not counted as an eviction.
      </Text>
    </Card>
  );
}
