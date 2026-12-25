import {
  BOX_ENVIRONMENT_LABEL, COST_ESTIMATE_HOURS_PER_MONTH, estimateScheduledMonthly, scheduleDutyCycle,
  type BoxEnvironmentV1, type CostEstimateResultV1, type CreateBoxAddressNotMappedReasonV1, type CreateBoxIdleV1, type ScheduleInput,
  type SelectedSizePriceV1, type WorkloadType,
} from '@idlezero/contracts';
import type { DataKey, TechKey, ToleranceKey, UsersKey, WorkloadKey } from '../../ui-model/sizing-advice';

/**
 * The create wizard's own model (UI-P1-003 wave 6, Mock 2 frame "Yeni makine"): the five steps, the purpose cards, the
 * time choices, and the pure money helpers the summary uses. Money rule (DOMAIN §3, BUILD-PLAN criterion 5): every figure
 * comes from the server's estimate or size price, an unknown one is `null` (shown "—"), never $0, and the network is
 * never in an estimate ("network excluded").
 */

export const WIZARD_STEPS = ['Purpose', 'What will you run', 'Our recommendation', 'Your data', 'Time and summary'] as const;

export type ScheduleChoice = 'weekdays' | 'always' | 'manual';
/** UI-F-005: 'org' = the organisation default (nothing is sent, nothing is written); the others become the box's own idle policy. */
export type IdleChoice = 'org' | '30' | '60' | 'never';
/** Production only: the explicit answer to "spot can be taken back at any moment". `null` = not answered yet. */
export type ProdChoice = 'on-demand' | 'spot' | null;

export interface PurposeCard { key: BoxEnvironmentV1; label: string; sub: string; line: string; schedule: ScheduleChoice }

/** The purpose cards. The line under each says what the wizard will default to — only things create really applies. */
export const PURPOSES: readonly PurposeCard[] = [
  { key: 'dev', label: BOX_ENVIRONMENT_LABEL.dev, sub: 'Writing and trying my own code', line: 'Weekdays 08:00–20:00 · spot', schedule: 'weekdays' },
  { key: 'staging', label: BOX_ENVIRONMENT_LABEL.staging, sub: 'Team and customer testing', line: 'Business hours · spot', schedule: 'weekdays' },
  { key: 'prod', label: BOX_ENVIRONMENT_LABEL.prod, sub: 'Real users will use it', line: 'Always on · spot unless you choose on-demand', schedule: 'always' },
  { key: 'ci', label: BOX_ENVIRONMENT_LABEL.ci, sub: 'Automatic builds and tests', line: 'Runs when you start it · spot', schedule: 'manual' },
  { key: 'ml', label: BOX_ENVIRONMENT_LABEL.ml, sub: 'Model training', line: 'Runs when you start it · pick a GPU size', schedule: 'manual' },
];

export const SCHEDULE_LABEL: Record<ScheduleChoice, string> = { weekdays: 'Weekdays 08:00–20:00', always: 'Always on', manual: 'Only when I start it' };
export const IDLE_LABEL: Record<IdleChoice, string> = { org: 'Organisation default', '30': 'Sleep after 30 min idle', '60': 'Sleep after 60 min idle', never: 'Never sleep' };

/** The wizard's answers, kept by the create screen so they survive a trip to the full form and back. */
export interface WizardAnswers {
  step: number;
  purpose: BoxEnvironmentV1;
  prodChoice: ProdChoice;
  workloads: WorkloadKey[];
  techs: TechKey[];
  users: UsersKey | null;
  data: DataKey | null;
  tolerance: ToleranceKey | null;
  schedule: ScheduleChoice;
  /** The person picked a schedule chip: the purpose's default no longer replaces it. */
  scheduleTouched: boolean;
  idle: IdleChoice;
  tz: string;
  /** The person picked an option on step 3 (or in All sizes): moving through step 3 again does not re-apply the advice. */
  sizePicked: boolean;
  /** UI-F-008: the wake-address domain picked when the account has several verified domains (null = not picked yet). */
  wakeDomainId: string | null;
}

const BROWSER_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();

export function initialWizardAnswers(): WizardAnswers {
  return {
    step: 0, purpose: 'dev', prodChoice: null, workloads: [], techs: [], users: null, data: null, tolerance: null,
    schedule: 'weekdays', scheduleTouched: false, idle: 'org', tz: BROWSER_TZ, sizePicked: false, wakeDomainId: null,
  };
}

/** The active-hours window the create request carries for a schedule choice (null = none: the box runs until stopped). */
export function scheduleFor(choice: ScheduleChoice, tz: string): ScheduleInput | null {
  return choice === 'weekdays' ? { enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5], tz } : null;
}

/**
 * The M9 workload type the answers describe, or undefined when they name none. Kubernetes wins, then anything that serves
 * others (a site, a database, compose, background jobs), then a remote IDE alone (an interactive dev box).
 */
export function workloadTypeFor(workloads: readonly WorkloadKey[]): WorkloadType | undefined {
  if (workloads.includes('k8s')) return 'k8s';
  if (workloads.some((w) => w === 'web' || w === 'db' || w === 'compose' || w === 'jobs')) return 'serving';
  if (workloads.includes('ide')) return 'interactive';
  return undefined;
}

/**
 * UI-F-005 — the idle choice that actually applies, given who is creating and the workload the answers describe (the ONE rule the
 * step-5 control, the summary and the request share):
 *  - a person who may not set the idle policy (the box page's org-admin rule) gets the organisation default;
 *  - 30/60 min apply only to an interactive (dev) box — a serving/k8s box sleeps only when the organisation's idle default
 *    includes that workload, which a per-box policy cannot change — so a 30/60 picked before the answers changed falls back
 *    to the organisation default rather than being sent as a choice that would not sleep the box.
 */
export function effectiveIdleChoice(choice: IdleChoice, workload: WorkloadType | undefined, canSetIdle: boolean): IdleChoice {
  if (!canSetIdle) return 'org';
  if ((choice === '30' || choice === '60') && workload !== 'interactive') return 'org';
  return choice;
}

/** The create request's `idle` for an (effective) choice: none for the organisation default. */
export function idleRequestFor(choice: IdleChoice): CreateBoxIdleV1 | undefined {
  return choice === '30' ? 30 : choice === '60' ? 60 : choice === 'never' ? 'never' : undefined;
}

/** The wizard choice a request's `idle` came from (the inverse of idleRequestFor), for the words shown after create. */
export function idleChoiceOf(v: CreateBoxIdleV1): IdleChoice {
  return v === 30 ? '30' : v === 60 ? '60' : 'never';
}

/**
 * UI-F-008 — the wake address. A new machine is mapped as `<name>.<domain>` on a verified domain bound to the chosen account; the
 * wizard shows that domain (one), asks for it (several), or says there is none. The server never picks a domain on its own.
 */
export interface WakeDomain { id: string; domain: string }

/** What the wizard knows about the account's wake domains: still reading, the read failed, or the eligible domains. */
export type WakeDomains = { state: 'loading' } | { state: 'error' } | { state: 'ok'; domains: WakeDomain[] };

/** The domains a create on `accountId` can be mapped under: verified and bound to that account. */
export function eligibleWakeDomains(
  rows: ReadonlyArray<{ id: string; domain: string; ownership: string; accountId?: string }>, accountId: string | null,
): WakeDomain[] {
  if (!accountId) return [];
  return rows.filter((d) => d.ownership === 'verified' && d.accountId === accountId).map((d) => ({ id: d.id, domain: d.domain }));
}

/** The domain the create request names: the only one, or the one picked among several (null = none, or not picked yet). */
export function wakeDomainFor(wake: WakeDomains, pickedId: string | null): WakeDomain | null {
  if (wake.state !== 'ok') return null;
  if (wake.domains.length === 1) return wake.domains[0];
  return wake.domains.find((d) => d.id === pickedId) ?? null;
}

/**
 * Why a machine name cannot be the first label of an address (null when it can): a DNS label is at most 63 characters and does
 * not start or end with a hyphen. The server refuses the same names (`name-not-an-address`); the box is created either way.
 */
export function wakeNameProblem(name: string): string | null {
  if (name.length > 63) return 'This name is longer than 63 characters, so it cannot be an address — the machine will be created without one.';
  if (name.startsWith('-') || name.endsWith('-')) return 'A name that starts or ends with a hyphen cannot be an address — the machine will be created without one.';
  return null;
}

/** The result screen's plain words for an address the create asked for and did not get (`addressNotMapped.reason`). */
export const ADDRESS_NOT_MAPPED_WORDS: Record<CreateBoxAddressNotMappedReasonV1, string> = {
  'name-not-an-address': 'The machine’s name cannot be an address (at most 63 characters, not starting or ending with a hyphen), so none was set.',
  'host-taken': 'That address already points to another machine — for example one deleted earlier under the same name. Map a different address on the Domains screen.',
  'domain-not-usable': 'The domain is no longer verified, or not bound to this account, so no address was set. Check it on the Domains screen.',
  unavailable: 'Wake addresses cannot be set on this server right now. Map one on the Domains screen.',
  unconfirmed: 'We could not confirm whether the address was set — check the machine’s page.',
  failed: 'Setting the address failed. Map one on the Domains screen.',
};

/** The M9 workload types in the box page's own words (its Workload card), so the wizard names what the box will be. */
export const WORKLOAD_TYPE_LABEL: Record<WorkloadType, string> = { interactive: 'Dev box', serving: 'Serving', k8s: 'k8s node' };

/** "~2.4×" — on-demand over spot for one size, ONLY from two real rates (either unknown or zero → null, no figure). */
export function onDemandRatio(p: Pick<SelectedSizePriceV1, 'spotHourly' | 'onDemandHourly'> | null): number | null {
  if (!p || p.spotHourly === null || p.onDemandHourly === null || !(p.spotHourly > 0) || !(p.onDemandHourly > 0)) return null;
  return Math.round((p.onDemandHourly / p.spotHourly) * 10) / 10;
}

/** The itemised monthly estimate the summary shows. Every field is a number from the estimate or `null` ("—"). */
export interface ItemisedEstimate {
  currency: string | null;
  /** Hours of compute a month under the schedule; null when it depends on the person ("only when I start it"). */
  hours: number | null;
  computeMonthly: number | null;
  diskMonthly: number | null;
  /** null for a private box (no public IP) — see `publicIp` — and when the IP's share could not be told apart. */
  ipMonthly: number | null;
  publicIp: boolean;
  /** compute + disk + IP; null when any part is unknown or the hours are the person's. */
  totalMonthly: number | null;
  /** What keeps billing every month even when the machine never runs (disk + IP). */
  floorMonthly: number | null;
  /** Disk + IP per hour while asleep (never $0 — a sleeping machine still bills them). */
  asleepPerHour: number | null;
  /** Compute per running hour (for "only when I start it"). */
  computePerHour: number | null;
  /** The server said `partial` (or `unknown`): some component could not be priced. */
  partial: boolean;
}

/**
 * Splits the server's estimate into compute (hours from the schedule) + disk + public IP. `est` is the estimate of the
 * current config; `noIpIdle` is the idle figure of the SAME config without the public IP (a second estimate call), so the
 * IP's share is the difference — when that difference is not positive it is not an IP price and shows "—".
 * The scheduled monthly uses the shared active-hours math (`estimateScheduledMonthly`, contracts m12-create-box).
 */
export function itemiseEstimate(est: CostEstimateResultV1, opts: { publicIp: boolean; noIpIdle: number | null; schedule: ScheduleChoice; scheduleInput: ScheduleInput | null }): ItemisedEstimate {
  const { runningMonthly: running, idleMonthly: idle } = est;
  const compute247 = running !== null && idle !== null ? Math.max(0, running - idle) : null;
  const duty = opts.schedule === 'always' ? 1 : opts.schedule === 'weekdays' ? scheduleDutyCycle(opts.scheduleInput) : null;
  const hours = duty === null ? null : Math.round(duty * COST_ESTIMATE_HOURS_PER_MONTH);
  const scheduled = duty === null ? null : estimateScheduledMonthly(running, idle, duty);
  const computeMonthly = scheduled !== null && idle !== null ? scheduled - idle : null;
  let diskMonthly: number | null = idle;
  let ipMonthly: number | null = null;
  if (opts.publicIp) {
    const ipShare = idle !== null && opts.noIpIdle !== null ? idle - opts.noIpIdle : null;
    ipMonthly = ipShare !== null && ipShare > 0 ? ipShare : null;
    diskMonthly = ipMonthly !== null ? opts.noIpIdle : null;
  }
  return {
    currency: est.currency,
    hours,
    computeMonthly,
    diskMonthly,
    ipMonthly,
    publicIp: opts.publicIp,
    totalMonthly: scheduled,
    floorMonthly: idle,
    asleepPerHour: idle !== null ? idle / COST_ESTIMATE_HOURS_PER_MONTH : null,
    computePerHour: compute247 !== null ? compute247 / COST_ESTIMATE_HOURS_PER_MONTH : null,
    partial: est.status !== 'ok',
  };
}

/** "$46" / "$9.60" in the estimate's own currency; "—" for unknown (never $0). */
export function fmtMoney(n: number | null, currency: string | null, digits = 2): string {
  if (n === null) return '—';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency ?? 'USD', maximumFractionDigits: digits, minimumFractionDigits: digits }).format(n);
  } catch {
    return `${currency ?? '$'} ${n.toFixed(digits)}`;
  }
}

/** "$0.086/hr" or "—" (an unknown rate is never $0). */
export function fmtHourly(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : `$${n.toFixed(3)}/hr`;
}
