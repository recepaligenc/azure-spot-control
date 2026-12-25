import type { Alert, CloudConnectionV1, CostTrend } from '@idlezero/contracts';
import type { MtAccount, MtVm } from '../api';
import { boxStatus, type AttentionKind } from './SaasBoxes';

/**
 * PURE helpers of the Overview screen (UI redesign wave 2, Mock 2). Every rule that decides a number on the page lives
 * here, so it is testable without rendering. The box rules are NOT restated: running / asleep / needs-attention come
 * from `fleetCounts` and each box's cause from `boxStatus(...).kind` (SaasBoxes.tsx), the same rule the Boxes list uses.
 */

/** The distinct causes a "needs attention" row can have — one each, never merged (DOMAIN §4). */
export type ProblemKind = AttentionKind | 'account' | 'budget' | 'worker' | 'cost-access';

/** Plain words per cause, in the order the Problems card lists them (the mock's order first). */
export const PROBLEM_KIND_LABEL: Record<ProblemKind, string> = {
  capacity: 'capacity',
  'max-price': 'max price',
  eviction: 'eviction',
  quota: 'quota',
  sku: 'size unavailable',
  'start-blocked': 'start blocked',
  quarantined: 'quarantined',
  account: 'account',
  'cost-access': 'cost access',
  budget: 'budget',
  worker: 'worker stalled',
};
const KIND_ORDER = Object.keys(PROBLEM_KIND_LABEL) as ProblemKind[];

/** Where a row's one action button goes: a box's detail, an account's detail, or a whole screen in one cloud. */
export type ProblemTarget =
  | { type: 'box'; id: string }
  | { type: 'account'; id: string }
  | { type: 'view'; view: 'budgets' | 'accounts'; cloud: 'azure' | 'aws' }
  | null;

export interface ProblemItem {
  key: string;
  cloud: 'Azure' | 'AWS';
  name: string;
  kind: ProblemKind;
  chip: { label: string; color: string };
  detail?: string;
  target: ProblemTarget;
}

/**
 * Connected AWS accounts. The Overview reads only the connection LIST (no provider call): reading AWS inventory is a
 * live connection check on the server (one at a time per connection, and it records its outcome), so AWS machines are
 * counted on the Machines screen, not here.
 */
export function awsConnectedCount(connections: readonly CloudConnectionV1[]): number {
  return connections.filter((c) => c.provider === 'aws' && c.status === 'connected').length;
}

/** Boxes whose start is refused because the spot price is above the box's max price — the 4th Spot counter. */
export function aboveMaxPriceCount(vms: readonly MtVm[]): number {
  return vms.filter((v) => boxStatus(v).kind === 'max-price').length;
}

/** Account health states that need someone to act. `unchecked` (not verified yet) is not a problem by itself. */
const ACCOUNT_PROBLEM: Partial<Record<NonNullable<MtAccount['healthStatus']>, { label: string; color: string }>> = {
  'secret-expired': { label: 'Secret expired', color: 'red' },
  'token-error': { label: 'Sign-in failing', color: 'red' },
  'role-blocked': { label: 'No access to machines', color: 'red' },
  'secret-expiring': { label: 'Secret expiring', color: 'yellow' },
  'cost-blocked': { label: 'Cost access missing', color: 'yellow' },
};

function accountProblem(a: MtAccount): { label: string; color: string } | null {
  // The real API row carries the typed status; a display-only row (no typed status) falls back to its display health.
  if (a.healthStatus) return ACCOUNT_PROBLEM[a.healthStatus] ?? null;
  if (a.health === 'down') return { label: 'Down', color: 'red' };
  if (a.health === 'degraded') return { label: 'Needs attention', color: 'yellow' };
  return null;
}

const ALERT_KIND: Record<Alert['category'], ProblemKind> = {
  capacity: 'capacity', quota: 'quota', eviction: 'eviction', budget: 'budget', 'worker-stalled': 'worker', 'cost-access': 'cost-access',
};
const ALERT_COLOR: Record<Alert['severity'], string> = { critical: 'red', warning: 'yellow', info: 'blue' };
const CLOUD_LABEL: Record<MtAccount['cloud'], ProblemItem['cloud'] | null> = { azure: 'Azure', aws: 'AWS', gcp: null };

/**
 * One row per problem, from four independent reads (any of them may be null = not loaded, failed or not allowed):
 *  - each box whose `boxStatus` says `attention` (its own cause and chip — the Boxes list's rule);
 *  - each account whose health needs action;
 *  - each AWS connection whose last check ended in `error` (it opens the AWS accounts tab);
 *  - each server alert NOT already covered above: a per-box alert for a listed box, and a `cost-access:<accountId>`
 *    alert for an account already listed, are the same problem seen twice and are dropped.
 */
export function problemItems(
  vms: readonly MtVm[] | null,
  accounts: readonly MtAccount[] | null,
  alerts: readonly Alert[] | null,
  connections: readonly CloudConnectionV1[] | null = null,
): ProblemItem[] {
  const items: ProblemItem[] = [];
  const listedBoxes = new Set((vms ?? []).map((v) => v.id));
  for (const v of vms ?? []) {
    const s = boxStatus(v);
    if (!s.attention || !s.kind) continue;
    items.push({ key: `box:${v.id}`, cloud: 'Azure', name: v.name, kind: s.kind, chip: { label: s.label, color: s.color }, detail: s.note, target: { type: 'box', id: v.id } });
  }
  const listedAccounts = new Set<string>();
  for (const a of accounts ?? []) {
    const p = accountProblem(a);
    const cloud = CLOUD_LABEL[a.cloud];
    if (!p || !cloud) continue;
    listedAccounts.add(a.id);
    items.push({ key: `account:${a.id}`, cloud, name: a.name, kind: 'account', chip: p, detail: a.healthDetail || undefined, target: { type: 'account', id: a.id } });
  }
  for (const c of connections ?? []) {
    if (c.provider !== 'aws' || c.status !== 'error') continue;
    items.push({
      key: `aws-connection:${c.id}`, cloud: 'AWS', name: c.name, kind: 'account', chip: { label: 'Connection error', color: 'red' },
      detail: c.errorCode ? `Last check: ${c.errorCode}` : undefined, target: { type: 'view', view: 'accounts', cloud: 'aws' },
    });
  }
  for (const al of alerts ?? []) {
    if (al.vmId && listedBoxes.has(al.vmId)) continue;
    const costAccount = al.category === 'cost-access' && al.id.startsWith('cost-access:') ? al.id.slice('cost-access:'.length) : null;
    if (costAccount && listedAccounts.has(costAccount)) continue;
    const target: ProblemTarget = al.vmId ? { type: 'box', id: al.vmId }
      : costAccount ? { type: 'account', id: costAccount }
        : al.category === 'budget' ? { type: 'view', view: 'budgets', cloud: 'azure' }
          : null; // worker-stalled: an org-wide condition with no screen of its own
    items.push({
      key: `alert:${al.id}`, cloud: 'Azure', name: al.vmName ?? al.title, kind: ALERT_KIND[al.category],
      chip: { label: al.vmName ? al.title : al.category === 'budget' ? 'Budget' : al.category === 'worker-stalled' ? 'Worker' : 'Cost access', color: ALERT_COLOR[al.severity] },
      detail: al.detail, target,
    });
  }
  return items;
}

/** The distinct causes present, in the fixed display order — the Problems card's scope line. */
export function problemKinds(items: readonly ProblemItem[]): ProblemKind[] {
  const present = new Set(items.map((i) => i.kind));
  return KIND_ORDER.filter((k) => present.has(k));
}

/** One bar of the 30-day chart: Azure's billed figure when it exists, else our estimate (drawn differently). */
export interface SpendBar { date: string; value: number; basis: 'billed' | 'estimate'; partial: boolean }
export interface SpendSeries { bars: SpendBar[]; max: number; billedTotal: number; estimateTotal: number; billedDays: number; estimateDays: number; anyPartial: boolean }

/**
 * The last 30 points of the 90-day trend. A day with no billed figure yet (Cost Management lags ~2 days) shows the
 * ESTIMATE, marked as such — never a $0 bar. Totals are kept apart by basis: billed and estimate are different claims
 * (the estimate leaves out network egress and snapshots, DOMAIN §3), so they are never summed into one figure.
 */
export function spendSeries(points: CostTrend['points'], days = 30): SpendSeries {
  const bars: SpendBar[] = points.slice(-days).map((p) => p.billed != null
    ? { date: p.date, value: p.billed, basis: 'billed' as const, partial: p.billedPartial === true }
    : { date: p.date, value: p.estimate, basis: 'estimate' as const, partial: p.estimatePartial === true });
  const sum = (b: 'billed' | 'estimate') => bars.filter((x) => x.basis === b).reduce((t, x) => t + x.value, 0);
  return {
    bars,
    max: Math.max(0, ...bars.map((b) => b.value)),
    billedTotal: sum('billed'),
    estimateTotal: sum('estimate'),
    billedDays: bars.filter((b) => b.basis === 'billed').length,
    estimateDays: bars.filter((b) => b.basis === 'estimate').length,
    anyPartial: bars.some((b) => b.partial),
  };
}
