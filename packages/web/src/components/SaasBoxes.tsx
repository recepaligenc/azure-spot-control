import { isStartOperatorAction, START_OPERATOR_ACTIONS } from '@idlezero/contracts';
import { useEffect, useState } from 'react';
import { Alert, Anchor, Card, Button, Group, Loader, NativeSelect, SimpleGrid, Stack, Table, Text, VisuallyHidden } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import type { CostSummary, MtCost, VmCostEstimate } from '@idlezero/contracts';
import { api, type MtVm, type WorkloadType } from '../api';
import { formatMoney } from '../lib/money';
import type { SaasRole } from './SaasSidebar';
import { awsVmDetailId } from '../lib/awsConnectionRead';
import { debugLog } from '../lib/debug';
import {
  awsMachine, awsMachinesVisible, azureMachine, canSeeCost, filterKey, known, machineSummary, matchesFilter, monthFigure, sortMachines,
  workloadsPresent, type AwsMachine, type AzureMachine, type Machine, type MachineCloud, type MachineFilter, type MachineSort,
} from './machines-model';
import { useAwsMachines, type AwsMachinesLoad } from './useAwsMachines';
import { BoxOperationsCard } from './lifecycle/BoxOperationsCard';
import { KeptDisksCard } from './lifecycle/KeptDisksCard';
import { UnresolvedAttempts } from './templates/UnresolvedAttempts';

/**
 * The SaaS "Machines" screen (UI redesign 2026-12, wave 3: Mock 2 in design/ui-redesign-2026-12/mocks.html), driven by the
 * org-scoped `api.mt.vms` client (served by the mock at /mt/* in dev) and, for roles whose AWS nav holds machines, the
 * AWS inventory of each connected AWS account. 4 summary cards (running · asleep · needs attention · this month) +
 * filter chips + one table with Machine (name, type, size) / Cloud / State / Now (cost-honest $/hr) / action columns.
 * - RBAC-shaped: power actions only for roles that may use them (re-enforced server-side, §5.2).
 * - Cost-honest (DOMAIN §3): a box that is down is NEVER shown as free — disk + public IP keep billing; an unknown
 *   rate shows "—", never "$0".
 * - Spot states kept DISTINCT (DOMAIN §4): capacity-blocked / quota-blocked / evicted are separate from a plain
 *   "asleep", and the "needs attention" stat counts them as a distinct fleet concern (not folded into "asleep").
 *   Spot-only: no on-demand fallback.
 */
const CAN_POWER: SaasRole[] = ['admin', 'operator'];

type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ok'; vms: MtVm[] };

/** The month figures (cost roles only): the per-box detail, and the billed month when it can be read. */
type CostLoad =
  | { state: 'off' }
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'ok'; detail: CostSummary; billed: MtCost | null };

type Action = 'wake' | 'stop' | 'retry' | 'none';
// `down` = a known-stopped/blocked box that still bills; `running`; `transitional` = momentary (starting/stopping/
// creating); `unknown` = a powerState we don't recognise (never inferred as asleep — safe default).
type Billing = 'down' | 'running' | 'transitional' | 'unknown';
/** WHICH attention class a box is in — one per distinct cause (DOMAIN §4: never collapsed), set exactly when `attention`. */
export type AttentionKind = 'quarantined' | 'start-blocked' | 'max-price' | 'sku' | 'quota' | 'capacity' | 'eviction';
/** `attention` marks a box that needs an operator's eye (a spot block / eviction) — DISTINCT from a healthy asleep. */
export interface BoxStatus { label: string; color: string; action: Action; billing: Billing; attention: boolean; kind?: AttentionKind; note?: string; pendingStart?: boolean }

/** Pure: derive the visible status + the ONLY safe action for a box. Specific spot failures win over powerState.
 *  ALL distinct spot block classes (capacity ≠ quota ≠ price ≠ sku ≠ eviction — DOMAIN §4) are classified FIRST,
 *  from BOTH the derived booleans AND `lastStartError`, so a price/sku block is NEVER mis-read as "Asleep + Wake"
 *  (Wake can't fix a too-low bid or an unavailable SKU). Only capacity + eviction get a Retry; price/quota/sku get
 *  an operator-action note instead of a power button that cannot succeed. */
export function boxStatus(v: MtVm): BoxStatus {
  // Quarantined VMs take precedence — they're outside management and need attention. Billing is UNKNOWN, not down:
  // once a box leaves management its power state is no longer observed, so it may be running and billing compute.
  if (v.quarantinedAt) {
    return { label: 'Quarantined', color: 'orange', action: 'none', billing: 'unknown', attention: true, kind: 'quarantined', note: quarantineReasonText(v.quarantineReason) };
  }
  // The API projects startAcceptedAt only while a start is pending. Guard stale or damaged client data too:
  // the previous failure/eviction is history while Azure is starting the VM, not a reason to offer another Wake.
  if (typeof v.startAcceptedAt === 'string' && Number.isFinite(Date.parse(v.startAcceptedAt))
    && v.powerState.toLowerCase() !== 'running' && v.desiredState !== 'stopped') {
    return {
      label: 'Start accepted', color: 'blue', action: 'none', billing: 'transitional', attention: false,
      pendingStart: true,
      ...(v.priorStartError ? { note: `Previous failure: ${v.priorStartError}` } : {}),
    };
  }
  // A blocked/evicted flag only applies when the box is NOT running — guards against a stale flag on a running
  // VM hiding Stop or offering a wrong Retry (codex). A running box is Running regardless of a leftover flag.
  if (v.powerState !== 'running') {
    if (isStartOperatorAction(v.lastStartError)) return { label: 'Start blocked', color: 'red', action: 'none', billing: 'down', attention: true, kind: 'start-blocked', note: START_OPERATOR_ACTIONS[v.lastStartError] };
    // The DISTINCT spot start-block class (from lastStartError) takes precedence — each its own operator concern.
    if (v.lastStartError === 'spot_price_too_low') return { label: 'Price too low', color: 'red', action: 'none', billing: 'down', attention: true, kind: 'max-price', note: 'raise max-price' };
    if (v.lastStartError === 'sku_region_unavailable') return { label: 'SKU unavailable', color: 'red', action: 'none', billing: 'down', attention: true, kind: 'sku', note: 'change SKU / region' };
    // quota: from the derived boolean OR the explicit class — needs a quota increase, not a retry.
    if (v.quotaBlocked || v.lastStartError === 'quota') return { label: 'Quota blocked', color: 'red', action: 'none', billing: 'down', attention: true, kind: 'quota', note: 'needs quota increase' };
    // capacity: a retry CAN succeed once capacity returns. An on-demand box can be refused too (its failed starts
    // are recorded since 2026-09-19) — and saying "no SPOT capacity" about it would be false.
    if (v.capacityBlocked || v.lastStartError === 'capacity') {
      return { label: 'Capacity blocked', color: 'red', action: 'retry', billing: 'down', attention: true, kind: 'capacity', note: v.priority === 'spot' ? 'no spot capacity — retrying' : 'no capacity for this size — retrying' };
    }
    if (v.evictedAt && v.stopCauseMarker?.provenance !== 'legacy') return { label: 'Evicted', color: 'yellow', action: 'retry', billing: 'down', attention: true, kind: 'eviction' };
  }
  switch (v.powerState) {
    case 'running': return { label: 'Running', color: 'green', action: 'stop', billing: 'running', attention: false };
    case 'starting': return { label: 'Waking…', color: 'violet', action: 'none', billing: 'transitional', attention: false };
    case 'deallocating': return { label: 'Stopping…', color: 'gray', action: 'none', billing: 'transitional', attention: false };
    case 'creating': return { label: 'Creating…', color: 'blue', action: 'none', billing: 'transitional', attention: false };
    case 'deallocated':
    case 'stopped': return { label: 'Asleep', color: 'gray', action: 'wake', billing: 'down', attention: false };
    // unknown powerState → no Wake (safe) AND billing:'unknown' so it is NOT miscounted as a healthy asleep box (#2).
    default: return { label: v.powerState, color: 'gray', action: 'none', billing: 'unknown', attention: false };
  }
}

// `warn` flags the cost-honesty case (down ≠ free, DOMAIN §3). It renders as
// emphasized (bold) AA-dark text rather than orange: small orange text cannot meet
// WCAG AA on white without shifting the hue to brown (§4.5), and the WORDS carry
// the warning (WCAG 1.4.1 — colour is never the sole signal).
function costNote(b: Billing): { text: string; warn: boolean } {
  if (b === 'running') return { text: 'compute running', warn: false };
  if (b === 'transitional' || b === 'unknown') return { text: '—', warn: false };
  return { text: 'disk + IP still bill — not free', warn: true };
}

/** Workload tag label (mirrors the mock's .tag.dev/.serve/.k8s). interactive renders as "dev box". */
const WORKLOAD_TAG: Record<WorkloadType, { label: string; color: string }> = {
  interactive: { label: 'dev box', color: 'gray' },
  // violet (matches the mock's purple .tag.serve #8250df) — its AA light-text override is 6.25:1, a comfortable
  // margin; `teal` was 4.56:1 (just over the 4.5 line) and axe's rendered measurement flagged it (color-contrast gate).
  serving: { label: 'serving', color: 'violet' },
  k8s: { label: 'k8s', color: 'indigo' },
};
function workloadTag(w: WorkloadType | undefined) {
  if (!w) return <Text size="xs" c="dimmed">—</Text>;
  const t = WORKLOAD_TAG[w];
  return <StatusBadge color={t.color}>{t.label}</StatusBadge>;
}

/**
 * Cost-honest per-box hourly rate (DOMAIN §3). A RUNNING box shows its compute $/hr; a DOWN box shows the
 * disk+IP $/hr that KEEPS billing (never "$0"/free); a transitional/unknown box shows "—". A rate counts as KNOWN
 * only when it is FINITE AND > 0 — a 0 (or null/NaN/Infinity) rate is treated as UNKNOWN, so we NEVER render
 * "$0.xxx/hr": a running box → "—"; a down box → the cost-honest "disk + IP still bill" text (no numeric zero).
 */
const knownRate = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
function rateCell(v: MtVm, b: Billing): { text: string; warn: boolean } {
  const fmt = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}/hr`;
  if (b === 'transitional' || b === 'unknown') return { text: '—', warn: false };
  if (b === 'running') {
    return knownRate(v.computeRatePerHr)
      ? { text: `${fmt(v.computeRatePerHr)} compute`, warn: false }
      : { text: '—', warn: false }; // unknown / zero rate → "—", never $0
  }
  // down (asleep / blocked / evicted): disk + IP keep billing — DISCLOSE the rate when known, else the cost-honest
  // text WITHOUT a numeric zero. Either way never "$0"/free.
  return knownRate(v.idleRatePerHr)
    ? { text: `${fmt(v.idleRatePerHr)} disk+IP`, warn: true }
    : { text: 'disk + IP still bill', warn: true };
}

/** Plain words for why a box left management. The worker's reason codes are tag-drift | not-found | unknown (the
 *  probe failed); an unrecognised or missing code is shown as unknown rather than echoed raw. `not-found` never says
 *  "deleted": the worker's read cannot tell a deleted VM from one whose tags were removed or that it can no longer read.
 *  Rows written before 2026-10-21 carry two older codes, read as their closest current meaning: `vm-deleted` → the
 *  `not-found` words, `spotOrg-removed` → the `tag-drift` words.
 *  The API writes the same words into the audit trail (packages/api/src/org/quarantine-reason.ts) — keep them in step. */
export function quarantineReasonText(reason: string | null | undefined): string {
  if (reason === 'tag-drift' || reason === 'spotOrg-removed') return 'its workspace tag changed outside the app';
  if (reason === 'not-found' || reason === 'vm-deleted') return 'not found — deleted, untagged or no longer readable';
  return 'reason unknown';
}

/** EXACT partition of the fleet — every box lands in exactly one bucket, and the buckets SUM to vms.length (#2).
 *  - running:      healthy, compute on;
 *  - asleep:       a genuinely-stopped HEALTHY box (still bills disk+IP) — NEVER an unknown/transitional box;
 *  - attention:    the DISTINCT spot blocks + evictions (DOMAIN §4 — never folded into "asleep");
 *  - transitioning: momentary (starting / stopping / creating);
 *  - other:        an unrecognised powerState — counted honestly, never inferred as asleep. */
export interface Fleet { running: number; asleep: number; attention: number; transitioning: number; other: number }
export function fleetCounts(vms: MtVm[]): Fleet {
  const f: Fleet = { running: 0, asleep: 0, attention: 0, transitioning: 0, other: 0 };
  for (const v of vms) {
    const s = boxStatus(v);
    if (s.attention) f.attention += 1;
    else if (s.billing === 'running') f.running += 1;
    else if (s.billing === 'transitional') f.transitioning += 1;
    else if (s.billing === 'down') f.asleep += 1; // only a known-stopped HEALTHY box reaches here
    else f.other += 1; // billing:'unknown' — never miscounted as asleep
  }
  return f;
}

/**
 * The "This month, estimated" card (UI redesign wave 3). Every part names its source and scope (BUILD-PLAN criterion 5):
 *  - figure = `CostSummary.total` (GET /mt/cost/detail): the managed Azure boxes' month-to-date ESTIMATE, the known
 *    compute + disk + IP parts; network is never in an estimate. Not finite or not > 0 → "—", never $0;
 *  - `partial` / `excludesIdleStorage` → the figure is approximate: some boxes are not fully priced;
 *  - billed = `MtCost.mtdBilledUsd` (GET /mt/cost), shown ONLY when it really is billed (`mtdBilledIsEstimate` false);
 *    Azure billing lags about two days.
 * A role that does not see cost gets "—" and says so; no cost route is called for it.
 */
function monthCard(seeCost: boolean, cost: CostLoad): { figure: string; note: string } {
  if (!seeCost || cost.state === 'off') return { figure: '—', note: 'your role does not see cost' };
  if (cost.state === 'loading') return { figure: '—', note: 'reading the month’s estimate…' };
  if (cost.state === 'error') return { figure: '—', note: 'the month’s estimate could not be read right now' };
  const d = cost.detail;
  const parts = ['estimate · compute + disk + IP · network excluded · managed Azure boxes'];
  if (d.partial || d.excludesIdleStorage) parts.push('approximate: some boxes are not fully priced');
  const b = cost.billed;
  if (b && b.mtdBilledIsEstimate === false && known(b.mtdBilledUsd)) parts.push(`billed ${formatMoney(b.mtdBilledUsd, b.currency)} · last ~2 days not billed yet`);
  return { figure: known(d.total) ? formatMoney(d.total, d.currency) : '—', note: parts.join(' · ') };
}

/** One row's "This month" cell: the box's month-to-date estimate, "approx." when not every part is priced; else "—". */
function monthCell(f: ReturnType<typeof monthFigure>) {
  if (!f) return <Text size="xs" c="dimmed">—</Text>;
  return (
    <>
      <Text size="xs">{formatMoney(f.amount, f.currency)}</Text>
      {f.approx ? <Text size="xs" c="dimmed">approx.</Text> : null}
    </>
  );
}

/** One summary card (Mock 2): a title, the figure, a scope note. The group's accessible name reads as one phrase. */
function StatCard({ title, figure, ariaLabel, note }: { title: string; figure: React.ReactNode; ariaLabel: string; note?: React.ReactNode }) {
  return (
    <Card withBorder shadow="sm" radius="md">
      <Stack gap={4} role="group" aria-label={ariaLabel}>
        <Text size="sm" c="dimmed" fw={600}>{title}</Text>
        <Text fz={28} fw={800} lh={1.1}>{figure}</Text>
        {note ? <Text size="xs" c="dimmed">{note}</Text> : null}
      </Stack>
    </Card>
  );
}

function CloudBadge({ cloud }: { cloud: MachineCloud }) {
  return cloud === 'azure' ? <StatusBadge color="blue">Azure</StatusBadge> : <StatusBadge color="orange">AWS</StatusBadge>;
}

/** The per-connection AWS lines inside the list: progress, a failed read, an incomplete inventory, when it was observed. */
function AwsNotes({ load, showEmpty, onRefresh }: { load: AwsMachinesLoad; showEmpty: boolean; onRefresh: () => void }) {
  if (load.state === 'off') return null;
  if (load.state === 'loading') return <Text size="sm" c="dimmed" role="status">Reading AWS connections…</Text>;
  if (load.state === 'error') {
    return <Alert color="yellow" title="AWS machines could not be read">{load.message} Azure machines are not affected.</Alert>;
  }
  if (load.reads.length === 0) return showEmpty ? <Text size="sm" c="dimmed">No connected AWS accounts. Use Cloud accounts to connect.</Text> : null;
  const pending = load.reads.some((r) => r.state === 'loading');
  return (
    <Stack gap={6}>
      {load.reads.map((r) => {
        const name = `${r.connection.name} (AWS ${r.connection.scopeId})`;
        if (r.state === 'loading') return <Text key={r.connection.id} size="sm" c="dimmed" role="status">{name}: reading machines…</Text>;
        if (r.state === 'error') {
          return <Alert key={r.connection.id} color="yellow" title={`${name}: machines could not be read`}>{r.message} Rows from other accounts are not affected.</Alert>;
        }
        return (
          <Stack key={r.connection.id} gap={4}>
            {!r.data.complete ? (
              <Alert color="yellow" title={`${name}: inventory incomplete`}>
                Some regions could not be read: {r.data.errors.map((e) => `${e.scope}: ${e.code}`).join('; ')}
              </Alert>
            ) : null}
            <Text size="xs" c="dimmed">{name} · regions {r.connection.regions.join(', ')} · observed {r.data.asOf}</Text>
          </Stack>
        );
      })}
      <Group>
        <Button size="compact-sm" variant="light" loading={pending} onClick={onRefresh}>Refresh AWS data</Button>
      </Group>
    </Stack>
  );
}

/**
 * The Machines screen (UI redesign 2026-12, wave 3, Mock 2): ONE list of the Azure boxes (`api.mt.vms`) and — for a role
 * whose AWS nav holds machines — the AWS virtual machines of every connected AWS account (`useAwsMachines`, read through
 * the shared per-connection queue). Four summary cards, filter chips, a sort, one table, then the org-admin cards
 * (box operations, kept disks). An AWS read failure is a note inside the list; it never hides the Azure rows.
 *
 * - `withAws`: the caller wants AWS rows; they appear only when the role's AWS nav ALSO holds machines.
 * - `onSelect` opens an Azure box's detail; `onOpenAws` opens an AWS VM's detail (its power and active-hours controls).
 * - `initialFilter`: 'aws' when the screen was opened from an AWS machine-list link.
 */
export function SaasBoxes({ role, onSelect, withAws = false, onOpenAws, initialFilter }: {
  role: SaasRole;
  onSelect?: (id: string) => void;
  withAws?: boolean;
  onOpenAws?: (detailId: string) => void;
  initialFilter?: 'aws';
}) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const canPower = CAN_POWER.includes(role);
  const showAws = withAws && awsMachinesVisible(role, __MOCK__);
  const aws = useAwsMachines(showAws);
  const [filter, setFilter] = useState<MachineFilter>(initialFilter === 'aws' && showAws ? { kind: 'cloud', cloud: 'aws' } : { kind: 'all' });
  // Money is shown only to the roles that see cost (the Overview's rule); for them the list sorts by this month, high first.
  const seeCost = canSeeCost(role);
  const [sort, setSort] = useState<MachineSort>(seeCost ? 'month' : 'name');
  const [cost, setCost] = useState<CostLoad>(seeCost ? { state: 'loading' } : { state: 'off' });
  useEffect(() => {
    if (!seeCost) return;
    let active = true;
    const started = Date.now();
    debugLog('machines.cost.start', {});
    // Promise.resolve().then: a client that throws synchronously still settles as a failed read, never a crashed screen.
    void Promise.allSettled([
      Promise.resolve().then(() => api.mt.cost.detail()),
      Promise.resolve().then(() => api.mt.cost()),
    ]).then(([detail, billed]) => {
      debugLog('machines.cost.end', {
        detail: detail.status, billed: billed.status, count: detail.status === 'fulfilled' ? detail.value.vms.length : 0, ms: Date.now() - started,
      });
      if (!active) return;
      setCost(detail.status === 'fulfilled'
        ? { state: 'ok', detail: detail.value, billed: billed.status === 'fulfilled' ? billed.value : null }
        : { state: 'error' });
    });
    return () => { active = false; };
  }, [seeCost]);

  const readList = (quiet: boolean) => {
    const started = Date.now();
    debugLog('machines.azure.list.start', { quiet });
    api.mt.vms.list().then(
      (vms) => {
        debugLog('machines.azure.list.end', { outcome: 'ok', count: vms.length, ms: Date.now() - started });
        setLoad({ state: 'ok', vms });
      },
      (e: unknown) => {
        debugLog('machines.azure.list.end', { outcome: 'error', ms: Date.now() - started });
        // A failed QUIET re-read keeps the last list; a full read shows the error.
        if (!quiet) setLoad({ state: 'error', message: e instanceof Error ? e.message : 'failed to load boxes' });
      },
    );
  };
  const refresh = () => {
    setLoad({ state: 'loading' });
    readList(false);
  };
  useEffect(refresh, []);
  // A card's change (a delete finished, a disk attached) re-reads the list IN PLACE: no loader, so the cards keep
  // their own state (a disk being followed after a delete, the focus the person is on).
  const reloadQuietly = () => readList(true);

  // LIFE-1 W6: unfinished deletes and kept disks — org-admin only (their routes are org-admin), and shown also when there
  // are zero boxes (a deleted box's result and its kept disks outlive it). Mock 2 places them below the list.
  const isAdmin = role === 'admin';
  const opsCard = isAdmin ? <BoxOperationsCard key="box-ops" onChanged={reloadQuietly} /> : null;
  const keptCard = (vms: MtVm[]) => (isAdmin ? <KeptDisksCard key="kept-disks" vms={vms} onChanged={reloadQuietly} /> : null); // keys keep each card's state when the layout changes
  const lowerCards = (vms: MtVm[]) => (isAdmin ? <Stack gap="md">{opsCard}{keptCard(vms)}</Stack> : null) // stacked: the Kept disks table needs the full width (wave-3 eyes-on, 2026-12-05);

  if (load.state === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading boxes" /></Group>;

  const vms = load.state === 'ok' ? load.vms : [];
  const awsReads = aws.load.state === 'ok' ? aws.load.reads : [];
  const awsPending = aws.load.state === 'loading' || awsReads.some((r) => r.state === 'loading');
  const machines: Machine[] = [
    ...vms.map(azureMachine),
    ...awsReads.flatMap((r) => (r.state === 'ok' ? r.data.resources.map((res) => awsMachine(r.connection, res)) : [])),
  ];
  const awsNotes = <AwsNotes load={aws.load} showEmpty={filter.kind === 'cloud' && filter.cloud === 'aws'} onRefresh={aws.refresh} />;
  const azureError = load.state === 'error'
    ? <Alert color="red" title="Couldn’t load boxes">{load.message}</Alert>
    : null;

  if (machines.length === 0 && !awsPending) {
    return (
      <Stack>
        {azureError}
        {load.state === 'ok' ? <Text c="dimmed" ta="center" p="xl">No boxes yet in this workspace.</Text> : null}
        <AwsNotes load={aws.load} showEmpty onRefresh={aws.refresh} />
        {lowerCards([])}
      </Stack>
    );
  }

  const summary = machineSummary(vms, machines.filter((m): m is AwsMachine => m.cloud === 'aws'));
  const awsCount = machines.filter((m) => m.cloud === 'aws').length;
  const workloads = workloadsPresent(machines);
  const chips: { filter: MachineFilter; label: string; count: number }[] = [
    { filter: { kind: 'all' }, label: 'All', count: machines.length },
    { filter: { kind: 'attention' }, label: 'Needs attention', count: summary.attention },
    ...workloads.map((w) => ({ filter: { kind: 'workload', workload: w } as MachineFilter, label: WORKLOAD_TAG[w].label, count: machines.filter((m) => matchesFilter(m, { kind: 'workload', workload: w })).length })),
    ...(showAws ? [
      { filter: { kind: 'cloud', cloud: 'azure' } as MachineFilter, label: 'Azure', count: machines.length - awsCount },
      { filter: { kind: 'cloud', cloud: 'aws' } as MachineFilter, label: 'AWS', count: awsCount },
    ] : []),
  ];
  const costByVm: ReadonlyMap<string, VmCostEstimate> | null = cost.state === 'ok' ? new Map(cost.detail.vms.map((e) => [e.vmId, e])) : null;
  const rows = sortMachines(machines.filter((m) => matchesFilter(m, filter)), sort, (m) => monthFigure(m, costByVm)?.amount ?? null);
  const month = monthCard(seeCost, cost);
  const chooseFilter = (f: MachineFilter) => {
    debugLog('machines.filter', { filter: filterKey(f) });
    setFilter(f);
  };

  const act = async (v: MtVm, op: 'start' | 'stop') => {
    await (op === 'start' ? api.mt.vms.start(v.id) : api.mt.vms.stop(v.id));
    refresh();
  };
  const stop = (e: React.MouseEvent) => e.stopPropagation(); // a control inside a row never also opens the row

  const actionCell = (v: MtVm, s: BoxStatus) => {
    // A quarantined box has no list action (Re-adopt is on its detail screen) and its reason sits under the badge.
    if (v.quarantinedAt) return <Text size="xs" c="dimmed">—</Text>;
    if (!canPower) return <Text size="xs" c="dimmed">view only</Text>;
    switch (s.action) {
      case 'stop': return <Button size="xs" variant="default" onClick={(e) => { stop(e); void act(v, 'stop'); }}>Stop</Button>;
      case 'wake': return <Button size="xs" onClick={(e) => { stop(e); void act(v, 'start'); }}>Wake</Button>;
      case 'retry': return <Button size="xs" color="orange.6" onClick={(e) => { stop(e); void act(v, 'start'); }}>Retry</Button>;
      default: return <Text size="xs" c="dimmed">{s.pendingStart ? 'Waiting for Azure' : (s.note ?? '—')}</Text>; // 'none' (e.g. quota-blocked / transitional)
    }
  };

  const azureRow = (m: AzureMachine) => {
    const { vm: v, status: s } = m;
    const cost = costNote(s.billing);
    const rate = rateCell(v, s.billing);
    const open = onSelect ? () => onSelect(v.id) : undefined;
    return (
      <Table.Tr key={m.key} onClick={open} style={open ? { cursor: 'pointer' } : undefined}>
        <Table.Td style={{ whiteSpace: 'nowrap' }}>
          <Group gap={6} wrap="nowrap">
            {open
              ? <Anchor component="button" type="button" fw={700} onClick={(e) => { stop(e); open(); }}>{v.name}</Anchor>
              : <Text fw={700}>{v.name}</Text>}
            {v.workload ? workloadTag(v.workload) : null}
          </Group>
          <Text size="xs" c="dimmed">{v.size} · {v.priority === 'spot' ? 'spot' : 'on-demand'}</Text>
        </Table.Td>
        <Table.Td style={{ whiteSpace: 'nowrap' }}><CloudBadge cloud="azure" /><Text size="xs" c="dimmed">{v.region}</Text></Table.Td>
        <Table.Td>
          <StatusBadge color={s.color}>{s.label}</StatusBadge>
          {/* Quarantine reasons and pending-start history are readable for every role, including viewers. */}
          {(v.quarantinedAt || s.pendingStart) && s.note ? <Text size="xs" c="dimmed">{s.note}</Text> : null}
        </Table.Td>
        <Table.Td style={{ whiteSpace: 'nowrap' }}>
          <Text size="xs" c={rate.warn ? undefined : 'dimmed'} fw={rate.warn ? 600 : undefined}>{rate.text}</Text>
          <Text size="xs" c={cost.warn ? undefined : 'dimmed'} fw={cost.warn ? 600 : undefined}>{cost.text}</Text>
        </Table.Td>
        <Table.Td style={{ whiteSpace: 'nowrap' }}>{monthCell(monthFigure(m, costByVm))}</Table.Td>
        <Table.Td ta="right">{actionCell(v, s)}</Table.Td>
      </Table.Tr>
    );
  };

  // An AWS row carries only its inventory: name, region, power state, spot or on-demand (BUILD-PLAN criterion 5). Its
  // power and active-hours controls — with their eligibility checks, which need a fresh detail read — are on its detail.
  const awsRow = (m: AwsMachine) => {
    const id = awsVmDetailId(m.connection.id, m.resource.id);
    const open = onOpenAws ? () => onOpenAws(id) : undefined;
    return (
      <Table.Tr key={m.key} onClick={open} style={open ? { cursor: 'pointer' } : undefined}>
        <Table.Td style={{ whiteSpace: 'nowrap' }}>
          {open
            ? <Anchor component="button" type="button" fw={700} onClick={(e) => { stop(e); open(); }}>{m.name}</Anchor>
            : <Text fw={700}>{m.name}</Text>}
          <Text size="xs" c="dimmed">{m.resource.spot ? 'spot' : 'on-demand'} · {m.connection.name}</Text>
        </Table.Td>
        <Table.Td style={{ whiteSpace: 'nowrap' }}><CloudBadge cloud="aws" /><Text size="xs" c="dimmed">{m.resource.location}</Text></Table.Td>
        <Table.Td><StatusBadge color={m.state.color}>{m.state.label}</StatusBadge></Table.Td>
        <Table.Td style={{ whiteSpace: 'nowrap' }}>
          <Text size="xs" c="dimmed">—</Text>
          <Text size="xs" c="dimmed">{m.state.bucket === 'stopped' ? 'rate not read — storage can still bill' : 'rate not read'}</Text>
        </Table.Td>
        <Table.Td>
          <Text size="xs" c="dimmed">—</Text>
          {seeCost ? <Text size="xs" c="dimmed">tagged cost is per account, on Cost</Text> : null}
        </Table.Td>
        <Table.Td ta="right">
          {open ? <Button size="xs" variant="default" aria-label={`Open ${m.name} (AWS)`} onClick={(e) => { stop(e); open(); }}>Open</Button> : null}
        </Table.Td>
      </Table.Tr>
    );
  };

  const azureScope = showAws ? ' (Azure)' : '';
  return (
    <Stack>
      {/* REQ-BOX-TEMPLATE (design §3.3): a create that left parts in Azure, or landed without a part you asked for, is listed here
          with its exact parts — the same lines as on the Templates screen. Shown to every role that can read the list; a given-up attempt carries
          "Mark as checked in Azure…" for the org-admin only (the route's role). */}
      <UnresolvedAttempts boxes={vms} canMarkChecked={isAdmin} onChecked={reloadQuietly} />
      <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }}>
        {/* The remainder (transitioning / unrecognised) is disclosed in a sub-note so the fleet always reconciles — an
            unknown/transitional machine is NEVER miscounted as asleep. */}
        <StatCard
          title="Running"
          figure={summary.running}
          ariaLabel={`${summary.running} running`}
          note={summary.transitioning > 0 ? `+ ${summary.transitioning} transitioning` : undefined}
        />
        {/* Cost honesty (DOMAIN §3): asleep is NEVER free — an Azure box keeps billing disk + IP. AWS: no rate is read. */}
        <StatCard
          title="Asleep"
          figure={summary.asleep}
          ariaLabel={`${summary.asleep} asleep`}
          note={summary.awsStopped > 0
            ? `still bill disk + IP — not free${azureScope} · includes ${summary.awsStopped} stopped AWS, rate not read`
            : 'still bill disk + IP — not free'}
        />
        {/* Spot concerns kept DISTINCT (DOMAIN §4): capacity / quota / price / sku / eviction → "needs attention". Azure only. */}
        <StatCard
          title="Needs attention"
          figure={summary.attention}
          ariaLabel={`${summary.attention} needs attention`}
          note={`capacity · quota · price · sku · eviction${azureScope}${summary.other > 0 ? ` · +${summary.other} unknown` : ''}`}
        />
        {/* The managed Azure boxes' month-to-date estimate (GET /mt/cost/detail), with its scope; "—", never $0. */}
        <StatCard title="This month, estimated" figure={month.figure} ariaLabel={`${month.figure} this month, estimated`} note={month.note} />
      </SimpleGrid>

      <Card withBorder shadow="sm" radius="md">
        <Stack gap="sm">
          <Group justify="space-between" align="center" gap="xs">
            <Group gap={6} role="group" aria-label="Filter machines">
              {chips.map((c) => {
                const on = filterKey(c.filter) === filterKey(filter);
                return (
                  <Button key={filterKey(c.filter)} size="compact-sm" radius="xl" variant={on ? 'filled' : 'default'} aria-pressed={on} onClick={() => chooseFilter(c.filter)}>
                    {`${c.label} ${c.count}`}
                  </Button>
                );
              })}
            </Group>
            <NativeSelect
              size="xs"
              aria-label="Sort machines"
              value={sort}
              onChange={(e) => { const v = e.currentTarget.value; setSort(v === 'rate' || v === 'month' ? v : 'name'); }}
              data={[
                ...(seeCost ? [{ value: 'month', label: 'Sort: this month, highest first' }] : []),
                { value: 'name', label: 'Sort: name' },
                { value: 'rate', label: 'Sort: now $/hr, highest first' },
              ]}
            />
          </Group>
          {azureError}
          {awsNotes}
          {rows.length === 0 ? (
            <Text size="sm" c="dimmed">{awsPending && machines.length === 0 ? 'Reading machines…' : 'No machines match this filter.'}</Text>
          ) : (
            // On a narrow viewport the table HORIZONTAL-SCROLLS instead of compressing the cells until the badges truncate
            // to unreadable initials (§4.4 vision audit). minWidth keeps every column readable.
            <Table.ScrollContainer minWidth={760}>
              <Table highlightOnHover verticalSpacing="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th scope="col">Machine</Table.Th>
                    <Table.Th scope="col">Cloud</Table.Th>
                    <Table.Th scope="col">State</Table.Th>
                    <Table.Th scope="col">Now</Table.Th>
                    <Table.Th scope="col">This month</Table.Th>
                    <Table.Th scope="col"><VisuallyHidden>Actions</VisuallyHidden></Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>{rows.map((m) => (m.cloud === 'azure' ? azureRow(m) : awsRow(m)))}</Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
        </Stack>
      </Card>
      {lowerCards(vms)}
    </Stack>
  );
}
