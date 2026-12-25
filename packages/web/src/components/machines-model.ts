import type { CloudConnectionV1, CloudResourceV1, VmCostEstimate } from '@idlezero/contracts';
import type { MtVm, WorkloadType } from '../api';
import { boxStatus, fleetCounts, type BoxStatus, type Fleet } from './SaasBoxes';
import { navForRole, visibleWorkspaceNav, type SaasRole } from './SaasSidebar';

/**
 * PURE model of the merged Machines list (UI redesign 2026-12, wave 3, Mock 2): Azure boxes and AWS virtual machines in
 * one table. Domain truth (BUILD-PLAN criterion 5, DOMAIN §3/§4): an Azure row keeps its DISTINCT spot classes
 * (capacity ≠ quota ≠ max-price ≠ sku ≠ eviction) from `boxStatus`; an AWS row carries ONLY what its inventory says
 * (name, region, power state, spot or on-demand) — no idle sleep, no eviction and no rate, because none is read for AWS.
 */
export type MachineCloud = 'azure' | 'aws';

export interface AzureMachine { cloud: 'azure'; key: string; name: string; vm: MtVm; status: BoxStatus }
export interface AwsMachine { cloud: 'aws'; key: string; name: string; connection: CloudConnectionV1; resource: CloudResourceV1; state: AwsState }
export type Machine = AzureMachine | AwsMachine;

/** The power-state buckets of an AWS instance, from its EC2 state name. AWS has no attention class here. */
export type AwsBucket = 'running' | 'stopped' | 'transitional' | 'other';
export interface AwsState { label: string; color: string; bucket: AwsBucket }

/** PURE: an EC2 state name → its visible label and bucket. An unknown or terminated state is never counted as asleep. */
export function awsState(state: string): AwsState {
  switch (state) {
    case 'running': return { label: 'Running', color: 'green', bucket: 'running' };
    case 'stopped': return { label: 'Stopped', color: 'gray', bucket: 'stopped' };
    case 'pending': return { label: 'Starting…', color: 'violet', bucket: 'transitional' };
    case 'stopping': return { label: 'Stopping…', color: 'gray', bucket: 'transitional' };
    case 'shutting-down': return { label: 'Terminating…', color: 'gray', bucket: 'transitional' };
    case 'terminated': return { label: 'Terminated', color: 'gray', bucket: 'other' };
    default: return { label: state || 'unknown', color: 'gray', bucket: 'other' };
  }
}

/**
 * PURE: may this role see AWS rows in the merged list? Exactly when its AWS nav holds the boxes view — the same RBAC rule
 * that gated the separate AWS virtual-machines screen before the lists were merged (`visibleWorkspaceNav`).
 */
export function awsMachinesVisible(role: SaasRole, mockMode: boolean): boolean {
  return visibleWorkspaceNav(role, mockMode, 'aws').some((g) => g.items.some((i) => i.v === 'boxes'));
}

/**
 * PURE: may this role see money on the Machines screen? The Overview's `canSeeCost` rule, the same expression: the role's
 * nav holds the Cost view (`navForRole`) — admin, finops, auditor, matching the cost routes' own gate.
 */
export function canSeeCost(role: SaasRole): boolean {
  return navForRole(role).some((g) => g.items.some((i) => i.v === 'cost'));
}

export const azureMachine = (vm: MtVm): AzureMachine => ({ cloud: 'azure', key: `azure:${vm.id}`, name: vm.name, vm, status: boxStatus(vm) });
export const awsMachine = (connection: CloudConnectionV1, resource: CloudResourceV1): AwsMachine => ({
  cloud: 'aws', key: `aws:${connection.id}:${resource.id}`, name: resource.name, connection, resource, state: awsState(resource.state),
});

/**
 * The fleet summary of the merged list: the Azure boxes partitioned by `fleetCounts`, plus the AWS rows. Every machine
 * lands in exactly one bucket and the buckets sum to the list:
 *  - running:       Azure running + AWS running;
 *  - asleep:        Azure healthy asleep + AWS stopped (neither is free — the screen says what still bills);
 *  - attention:     the Azure spot blocks, evictions and quarantines (AWS has no such class);
 *  - transitioning: momentary states in either cloud;
 *  - other:         an unrecognised (or, for AWS, terminated) state — never inferred as asleep.
 */
export interface MachineSummary extends Fleet { awsStopped: number }
export function machineSummary(vms: MtVm[], aws: readonly AwsMachine[]): MachineSummary {
  const s: MachineSummary = { ...fleetCounts(vms), awsStopped: 0 }; // the Azure partition is the boxes screen's own
  for (const m of aws) {
    if (m.state.bucket === 'running') s.running += 1;
    else if (m.state.bucket === 'stopped') { s.asleep += 1; s.awsStopped += 1; }
    else if (m.state.bucket === 'transitional') s.transitioning += 1;
    else s.other += 1;
  }
  return s;
}

/** A list filter: everything, the Azure attention rows, one workload type, or one cloud. */
export type MachineFilter = { kind: 'all' } | { kind: 'attention' } | { kind: 'workload'; workload: WorkloadType } | { kind: 'cloud'; cloud: MachineCloud };
export const filterKey = (f: MachineFilter): string =>
  f.kind === 'workload' ? `workload:${f.workload}` : f.kind === 'cloud' ? `cloud:${f.cloud}` : f.kind;

export function matchesFilter(m: Machine, f: MachineFilter): boolean {
  switch (f.kind) {
    case 'all': return true;
    case 'attention': return m.cloud === 'azure' && m.status.attention;
    case 'workload': return m.cloud === 'azure' && m.vm.workload === f.workload;
    case 'cloud': return m.cloud === f.cloud;
  }
}

/** The workload types present among the Azure rows, in a fixed order — a type no machine has gets no chip. */
const WORKLOAD_ORDER: WorkloadType[] = ['interactive', 'serving', 'k8s'];
export function workloadsPresent(machines: readonly Machine[]): WorkloadType[] {
  const have = new Set(machines.flatMap((m) => (m.cloud === 'azure' && m.vm.workload ? [m.vm.workload] : [])));
  return WORKLOAD_ORDER.filter((w) => have.has(w));
}

/**
 * The hourly rate shown in the "Now" column, for sorting: a running Azure box's compute $/hr, a down Azure box's
 * disk + IP $/hr, else null (unknown — transitional, unrecognised, a zero rate, or any AWS row, for which no rate is read).
 */
/** A money or rate figure counts as KNOWN only when finite and > 0 — a 0, null or NaN is unknown and shows "—", never $0. */
export const known = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
export function nowRate(m: Machine): number | null {
  if (m.cloud === 'aws') return null;
  if (m.status.billing === 'running') return known(m.vm.computeRatePerHr) ? m.vm.computeRatePerHr : null;
  if (m.status.billing === 'down') return known(m.vm.idleRatePerHr) ? m.vm.idleRatePerHr : null;
  return null;
}

export type MachineSort = 'name' | 'rate' | 'month';
/**
 * PURE: name A→Z, the "Now" rate high → low, or this month's estimate high → low (`month` gives a machine's figure, null
 * when unknown). Unknown figures sort last, then by name. Never mutates its input.
 */
export function sortMachines(machines: readonly Machine[], sort: MachineSort, month: (m: Machine) => number | null = () => null): Machine[] {
  const byName = (a: Machine, b: Machine) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
  if (sort === 'name') return [...machines].sort(byName);
  const figure = sort === 'rate' ? nowRate : month;
  return [...machines].sort((a, b) => {
    const ra = figure(a), rb = figure(b);
    if (ra === null && rb === null) return byName(a, b);
    if (ra === null) return 1;
    if (rb === null) return -1;
    return rb - ra || byName(a, b);
  });
}

/**
 * This month's figure of one row, from `GET /mt/cost/detail`: an Azure box's `liveEstimate` (month-to-date, the KNOWN
 * compute + disk + IP parts), marked approximate when its disk/IP are not synced or a part could not be priced. Null for
 * an AWS row (its tagged cost is per account) and for a box the detail does not list or cannot price.
 */
export interface MonthFigure { amount: number; currency: string; approx: boolean }
export function monthFigure(m: Machine, byVm: ReadonlyMap<string, VmCostEstimate> | null): MonthFigure | null {
  if (m.cloud !== 'azure' || !byVm) return null;
  const e = byVm.get(m.vm.id);
  if (!e || !known(e.liveEstimate)) return null;
  return { amount: e.liveEstimate, currency: e.currency, approx: e.storageSynced === false || e.storageIncomplete === true };
}
