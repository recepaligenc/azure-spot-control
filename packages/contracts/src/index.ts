import type { NameGeneration } from './connection-names';
import type { StopCauseProvenance } from './stop-causes';
import type { AzureCapabilityBundleKey } from './azure-permission-model';
// Shared API contracts — the response/DTO shapes both the web app (api.ts) and the
// mock layer (@idlezero/web-mock) agree on. Type-only; neither side owns the other, and
// nothing is duplicated (global §4.0 — bidirectional isolation via a shared module).

export interface Health {
  status: string;
  db: 'up' | 'down';
  time: string;
  /**
   * Worker liveness (design §1/§4.1). Optional for backward compatibility — absent when
   * the reconcile worker has not started (test mode, Mongo disconnected, or before bootstrap).
   */
  worker?: {
    status: 'running' | 'stalled' | 'not-started';
    lastRunAt: string | null;
    lastSuccessAt: string | null;
    orgs: number;
  };
}

export interface Me {
  username?: string;
  role?: string;
}

/**
 * System health / observability (S7, §3.7 diagnosability). Asserts the worker is PROGRESSING — a stale
 * heartbeat (age beyond the expected interval) means it may be stuck, not merely "last run ok". Fleet
 * metrics keep eviction / capacity / quota DISTINCT (spot-feature rule), never collapsed into one "down".
 */
export interface SystemHealth {
  reconcile: {
    lastRunAt: string | null;
    ageSeconds: number | null; // seconds since the last run
    stale: boolean; // age exceeds the expected interval → the worker may be stuck (not progressing)
    lastRunOk: boolean;
    runsLastHour: number; // OBSERVED completed runs in the trailing hour (the real progress signal)
    expectedRunsPerHour: number; // the interval-derived EXPECTATION, for contrast (observed << expected ⇒ the loop is lagging)
    errors: string[];
  };
  fleet: {
    managedVms: number;
    running: number;
    evictions24h: number; // open/recent Azure evictions
    capacityBlocked: number; // spot capacity unavailable (distinct from quota + eviction)
    quotaBlocked: number; // vCPU-family quota hit (actionable: raise quota)
  };
  /**
   * The delivery-log index BACKSTOP, process-wide and deliberately unlabelled by tenant.
   *
   * The read path ensures a tenant's delivery-log indexes best-effort under a token budget, so a denied attempt
   * is normal and an idle tenant can in principle stay unindexed until a delivery arrives. That behaviour is
   * documented at the code, but a documented best-effort nobody can SEE is indistinguishable from a broken one —
   * this is what makes it detectable. Counters are per-process and reset on restart.
   */
  deliveryIndexEnsure?: { admitted: number; denied: number; succeeded: number; failed: number };
  /**
   * The event drain worker — the backstop that finishes every lifecycle event the inline path did not (evictions,
   * recoveries, stops). Its counters were per-process and unread, so a drain that had stopped looked exactly like
   * one with nothing to do (2026-09-19). Optional so an older server's snapshot still parses.
   */
  eventDrain?: DrainHealth;
  stopRuntime?: { enabled: boolean; armed: boolean; running: boolean; lastRunAt: string | null;
    lastOutcome: 'idle' | 'progress' | 'backlog' | 'blocked' | 'error' };
  /**
   * Per-org worker liveness summaries — the per-tenant reconcile health the platform operator sees.
   * Each entry shows one org's worker status (stalled/ok/anchored) so a single tenant's loop failure is
   * visible without cross-tenant data exposure. Optional for backwards compatibility.
   */
  workerLiveness?: WorkerLivenessSummary[];
  asOf: string;
}

/** Per-org worker liveness summary for the system health endpoint. */
export interface WorkerLivenessSummary {
  orgId: string;
  stalled: boolean; // the loop has not advanced in ~3 intervals — may be stuck
  ok: boolean; // this org's last pass was error-free
  consecutiveFailures: number; // consecutive non-ok passes (drives 'degraded' — alive but failing)
  anchored: boolean; // false before the first pass / boot anchor → verdict 'unknown' (no false healthy)
}

/** One of four DISTINCT states — they need different actions, so none is folded into another (drain-health.ts). */
export interface DrainHealth {
  verdict: 'not-started' | 'idle-no-database' | 'stalled' | 'running';
  intervalSeconds: number;
  lastRunAt: string | null; // the last COMPLETED pass
  ageSeconds: number | null;
  lastRunOk: boolean;
  running: boolean; // a pass is in progress right now
  drained: number; // in the last completed pass
  parked: number;
  awaitingCapability: number; // held back by a capability that is not built — a VISIBLE backlog, not a hidden one
  errors: string[];
}

/**
 * Time-windowed spot HISTORY (S7) — counts of distinct domain events over a trailing window, from the audit
 * log. Complements SystemHealth's snapshot counts (now) with a trend (how often over N days). Keeps eviction
 * / capacity / quota / external-resize DISTINCT (spot-feature rule), never collapsed.
 */
export interface SpotMetrics {
  windowDays: number;
  since: string;
  evictions: number;
  recoveries: number;
  capacityBlocks: number;
  quotaBlocks: number;
  externalResizes: number;
}

/**
 * Effective Azure management lock on a VM (S6 safety) — incl. locks inherited from its RG/subscription.
 * ReadOnly blocks ALL writes; CanNotDelete blocks delete only. Surfaced as a badge + enforced as a
 * pre-flight refusal on gated mutations (a clearer failure than Azure's cryptic mid-operation error).
 */
export interface VmLock {
  level: 'none' | 'cannot-delete' | 'read-only';
  names: string[]; // the lock names, so the operator can find + remove them
}

/**
 * One Azure Activity-Log event on a VM (S7) — the authoritative record of operations INCLUDING those taken
 * outside this tool (portal/CLI/other actor), with the caller identity. Read-only governance signal.
 */
export interface VmActivityEvent {
  operation: string; // e.g. "Deallocate Virtual Machine"
  caller: string | null; // who (UPN / service-principal id); null if unattributed
  status: string | null; // "Succeeded" | "Failed" | "Started" | …
  at: string; // ISO timestamp
}

/**
 * A reconcile DRY-RUN (S6 diagnosability) — what the worker WOULD do for this VM on the next tick, WITHOUT
 * executing. Answers "why is it doing / not doing X?" from the same primitives the worker uses (decideAction
 * + backoff), so the operator can trust the loop instead of guessing.
 */
export interface VmPlan {
  desired: 'running' | 'stopped' | null;
  actual: string; // live power state
  action: 'start' | 'stop' | 'none'; // the op the worker would ISSUE
  willAct: boolean; // false when the action is suppressed THIS tick (cooldown / backing-off)
  reason: string; // human explanation (schedule / override / capacity / quota / backoff / cooldown / steady)
  asOf: string; // the mirror timestamp this dry-run is based on — the live next tick may differ (disclosed)
}

/**
 * Idle detection (S-intent) — a VM's average CPU over a trailing window, flagged idle below a threshold so
 * an operator can decide to stop it (the auto-stop is a ⛔ mutation, owner-gated). A deallocated VM emits no
 * data → avgCpuPct null + idle false (never a false "idle" on a stopped box).
 */
export interface VmIdle {
  windowHours: number;
  avgCpuPct: number | null; // null = no metrics (deallocated / not reporting)
  maxCpuPct: number | null; // peak hourly CPU — surfaced so a periodic-spike VM isn't hidden by a low average
  idle: boolean; // based on the AVERAGE; the operator weighs the peak before stopping (it's a hint, not auto)
  thresholdPct: number;
  samples: number;
}

/** Azure Policy compliance for a VM (S6 governance) — does it violate any org Azure Policy? Read-only. */
export interface VmPolicyCompliance {
  compliant: boolean; // no non-compliant policy (deduped by assignment+definition, so an initiative counts once)
  nonCompliantPolicies: number;
  evaluatedPolicies: number;
  truncated: boolean; // the scan hit its cap → the result is partial (disclosed, never implied fully-compliant)
}

export interface ReconcileStatus {
  lastRunAt: string | null;
  lastRunOk: boolean;
  lastSuccessAt: string | null; // last ERROR-FREE pass (alive-but-failing vs alive-and-converging, §3.7)
  stalled: boolean; // no pass completed in ~3 intervals → the loop is hung/stopped, not merely "last run not ok"
  running: boolean;
  accounts: number;
  vms: number;
  errors: string[];
}

export interface VmSchedule {
  enabled: boolean;
  openUk: string | null;
  closeUk: string | null;
  days: number[];
}

export interface Vm {
  id: string;
  azureId: string;
  name: string;
  project: string | null;
  accountId: string;
  accountName: string;
  region: string;
  size: string;
  priority: string;
  maxPrice: number | null; // spot bid ceiling (-1 = up to on-demand)
  evictionPolicy: string | null;
  powerState: string;
  desiredState: string | null;
  manualOverride: string | null;
  manualOverrideUntil: string | null;
  schedule: VmSchedule | null;
  spotStartFailures: number;
  capacityBlocked: boolean;
  quotaBlocked: boolean; // spot start hit a subscription QUOTA limit — distinct from capacity (actionable: raise quota)
  startAcceptedAt?: string | null; // Azure accepted the last start and the box has not been observed running yet; set on EVERY accepted start, not only after a failure (null/absent otherwise, and absent while the box wants to be stopped)
  priorStartError?: string | null; // the failure class still on record while startAcceptedAt is set (absent if none) — shown as 'previous failure', not as a current block
  evictedAt: string | null; // open Azure eviction — worker is bringing it back
  quarantined: boolean; // left the managed set externally (managedBy removed / deleted) — surfaced, not silently dropped
  lastSeenAt: string;
  // The next scheduled power transition (tz/DST-resolved server-side) for the "opens Mon 08:00 (in 14h)"
  // preview. null when there's no enabled schedule. Optional so non-detail callers/fixtures may omit it.
  nextTransition?: { kind: 'open' | 'close'; atIso: string } | null;
}

export type AccountHealthStatus =
  | 'ok'
  | 'token-error'
  | 'secret-expired'
  | 'secret-expiring'
  | 'unchecked';

export interface AccountHealth {
  status: AccountHealthStatus;
  detail: string;
  secretDaysLeft: number | null; // sp only; negative = days since expiry
}

export interface Account {
  id: string;
  name: string;
  subscriptionId: string;
  subscriptionName: string | null;
  tenantId: string;
  source: 'sp'; // 'cli' (host az-login) removed — every account is a service principal (or WIF); §5.3
  isDefault: boolean;
  lastTokenOkAt: string | null;
  lastError: string | null;
  secretExpiresAt: string | null; // sp mode only — proactive expiry warning
  createdAt: string;
  health: AccountHealth; // derived credential health (typed status + secret-expiry window)
}

export interface AuditEntry {
  stopCause?: StopCauseProvenance;
  id: string;
  actor: string;
  action: string;
  detail: string | null;
  createdAt: string;
  vmId?: string | null; // present for machine-scoped events → deep-link
}

/**
 * Pure RFC-4180 CSV serializer for the audit log (GATE-A #4 FinOps/SIEM/compliance export). Lives in
 * contracts so the api (canonical gated endpoint) and the web (client-side download, incl. mock mode)
 * share ONE implementation — no duplication (§4.0). RFC-4180: quote a field iff it has a quote/comma/CR/LF;
 * escape an inner quote by doubling; CRLF-terminate records. Also defuses CSV/formula injection.
 */
const AUDIT_CSV_COLUMNS = ['id', 'createdAt', 'actor', 'action', 'detail', 'vmId'] as const;

// OWASP CSV/formula-injection lead chars: = + - @, a TAB/CR/LF, or whitespace THEN a formula operator.
function isCsvFormulaInjection(v: string): boolean {
  return /^[=+\-@\t\r\n]/.test(v) || /^\s+[=+\-@]/.test(v);
}

function escapeCsvField(value: string): string {
  let v = value;
  if (isCsvFormulaInjection(v)) v = `'${v}`; // prefix BEFORE quoting → the apostrophe lives inside the cell
  if (/["\n\r,]/.test(v)) v = `"${v.replace(/"/g, '""')}"`;
  return v;
}

export function auditToCsv(rows: AuditEntry[]): string {
  const provenance = rows.some(r => r.stopCause !== undefined);
  const coverage = rows.some(r => r.stopCause?.status === 'durable' && r.stopCause.coverage !== undefined);
  const extra = ['causeProvenance', 'causeRevision', 'causeClass', 'causeState', 'causeRetired'];
  const header = [...AUDIT_CSV_COLUMNS, ...(provenance ? extra : []), ...(coverage ? ['causeCoverage', 'causeHorizon', 'causeCoverageReason'] : [])].join(',');
  const lines = rows.map(r => {
    const cause = r.stopCause;
    const values = AUDIT_CSV_COLUMNS.map(c => r[c] == null ? '' : String(r[c]));
    if (provenance) values.push(cause?.status ?? '', cause?.status === 'durable' ? cause.revisionId : '',
      cause?.status === 'durable' ? cause.classification : '', cause?.status === 'durable' ? cause.state : '',
      cause?.status === 'durable' ? String(cause.retired) : '');
    if (coverage) values.push(cause?.status === 'durable' ? cause.coverage?.status ?? '' : '',
      cause?.status === 'durable' ? cause.coverage?.horizon ?? '' : '', cause?.status === 'durable' ? cause.coverage?.reason ?? '' : '');
    return values.map(escapeCsvField).join(',');
  });
  return [header, ...lines].join('\r\n') + '\r\n';
}

export interface ScheduleInput {
  enabled: boolean;
  openUk?: string; // 'HH:MM' local to `tz` (the field name is historical — the window is NOT UK-fixed)
  closeUk?: string; // 'HH:MM' local to `tz`
  days?: number[];
  // IANA timezone the open/close window is expressed in (e.g. 'America/New_York'). Optional/additive: when
  // omitted the server keeps the box's existing tz (edit) or applies the org default → deployment default
  // (create). Lets users schedule in their OWN local time (owner decision 2026-07-11: org default + per-box
  // override). Server re-validates via resolveScheduleTz/IANAZone.
  tz?: string;
}

export interface VmCostEstimate {
  vmId: string;
  name: string;
  runningHours: number;
  ratePerHour: number | null;
  computeEstimate: number | null; // compute rate × running hours
  diskEstimate: number | null; // managed disk monthly prorated by elapsed MTD; null if not synced/unpriced
  ipEstimate: number | null; // public IP hourly × elapsed MTD; 0 if no IP, null if not synced
  liveEstimate: number | null; // sum of the KNOWN components
  currency: string;
  basis: string; // "compute+disk+ip" | "compute (disk/IP not synced)"
  storageSynced: boolean; // false → disk/IP unknown → disclosed, not $0 (docs/DOMAIN.md §3)
  /**
   * ADDITIVE 2026-08-30. `true` when a component that SHOULD have priced did not, so the numbers above are
   * approximate rather than the figure. `storageSynced` does NOT cover it — a VM can be fully synced and still
   * carry a disk set no single tier can price honestly.
   *
   * It was added to the API's own copy of this shape first and NOT here, so it never reached the UI: this
   * interface and `api/src/cost-shared/cost-types.ts` are two independent declarations of one contract, which
   * drift by construction. `cost-contract-parity.spec.ts` now fails the build when they disagree.
   */
  storageIncomplete?: boolean;
  /**
   * ADDITIVE 2026-11-14. Set when the box LEFT management (deleted, untagged, or no longer readable): the figures above
   * stop at this instant — the last time it was observed — and nothing after it is counted, even if it still bills.
   */
  leftManagementAt?: string;
}

export interface CostSummary {
  total: number;
  currency: string;
  asOf: string;
  partial: boolean;
  vms: VmCostEstimate[];
  billed: number | null;
  billedCurrency: string;
  billedPartial: boolean;
  billedReason: 'forbidden' | 'unauthorized' | 'unavailable' | null;
  // Live estimate is compute-only; stopped VMs still bill disk + public IP. See 'Billed to date'.
  excludesIdleStorage: boolean; // true while any VM still lacks disk/IP in its estimate
  /** ADDITIVE 2026-11-14. How many boxes in `vms` left management and are counted only until last seen (0 or absent: none). */
  leftManagementCount?: number;
}

export interface CostTrend {
  currency: string;
  // billed is null on recent days (Cost Management lags ~2d) — render as a gap, not $0.
  // anomaly: this day's spend spiked vs the trailing baseline (a spot box churning on eviction can spike) —
  // a FLAG to investigate, not a verdict (could be a legit ramp); the UI says so.
  // `estimatePartial` (ADDITIVE 2026-08-30): the day's estimate could not price every component, so it is
  // approximate — possibly high or low. `undefined` = NOT RECORDED, never "complete".
  points: { date: string; billed: number | null; billedPartial?: boolean; estimate: number; estimatePartial?: boolean; anomaly?: boolean }[];
  anomalyNote?: string | null; // human summary when ≥1 day is flagged
}

/**
 * Per-MONTH spend history — the final account rollup for each of the last N calendar months (a FinOps retrospective,
 * distinct from the daily 90-day trend). `billed` stays null when Cost Management hasn't reported that month yet
 * (a gap, never $0 — a deallocated month is not free either). A month with no snapshots is simply absent, not zero.
 * The current budget target is NOT carried here (there is no stored per-month target) — the UI overlays the live one.
 */
/**
 * Why a month could not be finalized. Each value is a DIFFERENT operator action, and design §6a.3 forbids
 * collapsing them: `capability-skipped` means an admin switched cost reading off; `forbidden` means Azure refused
 * us; `unauthorized` means our credential failed; `provider-unavailable` means Azure did not answer;
 * `membership-witness-mismatch` means the account set changed during or after the month, so a total would be for a
 * different fleet than the one it claims; `currency-mismatch` means the accounts' currencies cannot be summed.
 */
export type MonthIncompleteReason =
  | 'capability-skipped'
  | 'forbidden'
  | 'unauthorized'
  | 'provider-unavailable'
  | 'membership-witness-mismatch'
  | 'currency-mismatch';

/** The SaaS dashboard cost summary (`GET /mt/cost`) — flattened + scale-to-zero-framed. The ONE declaration. */
export interface MtCost {
  mtdBilledUsd: number; // month-to-date authoritative billed (falls back to the compute estimate when billed unknown)
  /**
   * ADDITIVE 2026-08-30. `true` when `mtdBilledUsd` is NOT billed at all but the fallback estimate.
   *
   * The number silently changed meaning — authoritative billed, or our own estimate — while the UI labelled it
   * "MTD billed" either way. A partial estimate could therefore be presented to an operator as the bill. The old
   * "showing the estimate" note only appeared when billed existed in a DIFFERENT currency; when billed was simply
   * unavailable, nothing said so at all.
   */
  mtdBilledIsEstimate: boolean;
  savedUsd: number; // compute NOT spent because boxes slept (scale-to-zero saving)
  idlePerMonthUsd: number; // the disk + public-IP $/mo floor that bills 24/7 even while a box is asleep (NOT free)
  currency: string;
  note: string; // honesty disclosure (billed lag; idle = disk+IP; partial when not all boxes are storage-synced)
}

export interface CostHistory {
  currency: string;
  points: {
    monthKey: string;
    estimate: number;
    /**
     * ADDITIVE 2026-08-30. `true` when this month's ESTIMATE could not price every component, so it is approximate
     * — possibly high or low — rather than the figure. `undefined` means NOT RECORDED (a row written before this
     * date), which a consumer must never read as "complete".
     */
    estimatePartial?: boolean;
    billed: number | null;
    /** ADDITIVE 2026-08-30: the billed sum omitted an account that could not be read. `undefined` = not recorded. */
    billedPartial?: boolean;
    /**
     * Is this month's billed figure FINAL?
     *
     * `final` — a closed month the finalizer settled against Cost Management's true total.
     * `in-progress` — the current month; month-to-date by nature, not a defect.
     * `incomplete` — a CLOSED month that could not be settled, with `incompleteReason` saying why. Before this
     *   field existed the finalizer already returned that outcome and its caller DISCARDED it, so an unsettled
     *   closed month was indistinguishable from a settled one — the number looked final and was not.
     * `unknown` — a row written before the settlement verdict was persisted. NOT `final`: there is no evidence it
     *   settled cleanly, and claiming so would manufacture exactly the confidence this field exists to remove.
     */
    completeness?: 'final' | 'in-progress' | 'incomplete' | 'unknown';
    incompleteReason?: MonthIncompleteReason;
    /** ADDITIVE 2026-08-30: when the failure was recorded, so the mark can say WHEN as well as why. */
    incompleteAt?: string;
  }[]; // monthKey = "YYYY-MM", ascending
  // Honesty disclosure (DOMAIN §3): billed is the last-recorded month-to-date (a closed month may under-report its
  // final 1–2 lag days until a finalizer backfills it) AND coverage is bounded by the snapshot retention window.
  note: string;
}

export interface Budget {
  target: number;
  spent: number;
  currency: string; // the budget's currency
  spentCurrency?: string; // the currency `spent` is actually in (may differ)
  thresholdPct?: number;
  // 'billed' = authoritative Cost Management actuals; 'estimate' = billed was
  // unavailable so spend falls back to the compute-only estimate (understates spend).
  spentBasis?: 'billed' | 'estimate';
  currencyMismatch?: boolean; // spend currency ≠ budget currency
  comparable?: boolean; // false → gauge is indeterminate (estimate undercount / cross-currency)
  over?: boolean; // spend exceeds target (only meaningful when comparable)
  nearLimit?: boolean; // spend crossed thresholdPct but is not yet over
}

/**
 * A scoped budget (S4 FinOps DEEP). scope 'all' is the whole fleet (today's singleton); a project scope
 * budgets one `project` tag's spend. Inherits the SAME honesty as Budget: spend discloses basis (billed
 * vs estimate) + currency; an undercount/cross-currency makes the verdict non-comparable (no false green).
 */
export interface ScopedBudget extends Budget {
  id: string;
  scope: 'all' | 'project' | 'tag'; // 'tag' = budget by an arbitrary tag key (team/env/…) — generalizes 'project'
  project: string | null; // the project tag this budgets (null for scope 'all'); the tag VALUE when scope 'tag'
  tagKey?: string | null; // the tag KEY this is grouped by (scope 'tag' only; 'project' is the implicit key otherwise)
  label: string; // display name ("All machines" | the project | the tag value)
}

/**
 * Per-project FinOps overview. Honesty rules (codex — the cost-gate this repo enforces):
 *  • EVERY project with spend gets a budget row (target 0 when unbudgeted) so tagged-but-unbudgeted
 *    spend never vanishes; untagged spend is the explicit `unallocated` line (never hidden).
 *  • per-project spend is the ESTIMATE (compute+disk/IP), NOT billed actuals (Cost-Management billed is
 *    whole-subscription, hard to split by tag) → spentBasis 'estimate' + comparable=false, so no
 *    confident over/under verdict shows on an undercount.
 *  • REAL-BACKEND CONTRACT (gated): query Cost Management grouped by the `project` tag where billing data
 *    carries it; return untagged/unsupported charges separately; NEVER sum across currencies — return
 *    per-currency buckets (`totalsByCurrency`-style) and refuse a cross-currency aggregate; enforce tag
 *    inheritance on every cost-bearing resource (VM·disk·IP·snapshot) so spend is attributable.
 */
export interface ProjectBudgets {
  budgets: ScopedBudget[];
  // spend on VMs with no value for this key (never hidden). currencyMismatch ⇒ some untagged VMs are in
  // another currency and are NOT summed into `amount` (disclosed, like the per-group currencyMismatch).
  unallocated: { amount: number; currency: string; basis: 'billed' | 'estimate'; currencyMismatch?: boolean } | null;
  asOf: string; // billed actuals lag ~2 days
}

/** Create/update a project budget. admin/finops only (RolesGuard). */
export interface SetProjectBudgetInput {
  project: string;
  target: number;
  thresholdPct?: number;
}

/** Create/update a per-arbitrary-tag budget (budget by any tag key). admin/finops only. */
export interface SetTagBudgetInput {
  tagKey: string;
  tagValue: string;
  target: number;
  thresholdPct?: number;
}

/**
 * Month-end spend FORECAST (S4 FinOps). Spend so far is rate × the hours boxes ACTUALLY ran, so the schedule is already
 * in it. `projectedTotal` counts compute FORWARD — each box's rate × the hours its schedule or override keeps it running
 * for the rest of the month — and continues the rest (disk, public IP) at this month's pace. `naiveProjection` is that
 * pace alone. (Until 2026-09-22 the projection discounted compute by the duty cycle a second time and came out far too
 * low — domain adversarial pass DA1.) A PROJECTION, not a bill: `assumptions` are disclosed, `basis` says estimate vs billed.
 */
/**
 * An existing Azure VM NOT yet managed by spot-gatekeeper (S6 governance). Adoption is the ONLY way an
 * existing VM comes under management — the worker never touches an untagged VM (isolation). Only SPOT VMs
 * are adoptable (adopt is a SPOT-box operation); a non-spot VM is listed but adopt is refused. NB since owner
 * GATE-A 2026-07-10 an on-demand box is a legitimate user choice, so this refusal is a property of ADOPT, not
 * evidence that the product is spot-only.
 */
export interface UnmanagedVm {
  azureId: string;
  name: string;
  resourceGroup: string;
  region: string;
  size: string;
  priority: string; // "Spot" | "Regular" — only Spot is adoptable
  isSpot: boolean;
  powerState: string;
}

/** Adopt an existing spot VM: add the connection's managedBy and organization tags (admin only). ⛔ live tag write = owner-gated. */
export interface AdoptVmInput {
  azureId: string;
}

/**
 * Per-account discovery outcome for the unmanaged-report (GAP-CONN A2). Discovery is best-effort per account,
 * but a failure is REPORTED, never silently collapsed into an empty list — "no unmanaged VMs" and "the account
 * could not be read" are different truths and the UI must be able to tell them apart.
 */
export type UnmanagedAccountStatusV1 = 'ok' | 'forbidden' | 'token-error' | 'transient' | 'unavailable';

export interface UnmanagedAccountRowV1 {
  accountId: string;
  name: string;
  /** Which name set this connection writes (never its ownership code). Absent when the stored code is malformed. */
  nameGeneration?: NameGeneration;
  status: UnmanagedAccountStatusV1;
  /** Sanitized category message (safeAzureMessage) — never a raw Azure error. Absent when status is 'ok'. */
  reason?: string;
  vmCount: number;
}

/** An unmanaged VM bound to the org account whose (scoped) credential discovered it. */
export interface UnmanagedVmWithAccountV1 extends UnmanagedVm {
  accountId: string;
}

/**
 * The account-honest unmanaged discovery report (GAP-CONN A2). Supersedes the bare UnmanagedVm[] endpoint for
 * UI use (that endpoint stays for back-compat): every VM carries its discovering account, and every account
 * carries its read status — adoption MUST go through the same account that discovered the VM.
 */
export interface UnmanagedReportV1 {
  vms: UnmanagedVmWithAccountV1[];
  accounts: UnmanagedAccountRowV1[];
}

/** Account-bound adopt (GAP-CONN A2): the server verifies the account belongs to the org, the azureId's
 *  subscription matches THAT account, and the VM is visible in that account's SCOPED unmanaged list. */
export interface AdoptVmInputV2 {
  accountId: string;
  azureId: string;
}

/**
 * Spot advisory for a VM's SKU/region (S5). Surfaces the spot facts the tool never showed: the Azure
 * Spot-advisor EVICTION RATE, CAPACITY availability, the MAX-PRICE bid posture, and savings vs on-demand.
 * Eviction / capacity / quota / max-price are DISTINCT concepts (spot-feature rule) — modeled separately,
 * never collapsed. Informational only: there is NO automatic on-demand fallback, ever — that invariant is
 * unchanged. (The separate "never on-demand at all" rule was reversed by owner GATE-A 2026-07-10.)
 */
export interface SpotAdvisory {
  sku: string;
  region: string;
  evictionRate: 'low' | 'medium' | 'high' | 'unknown'; // Azure spot-advisor band (preemption likelihood)
  capacity: 'available' | 'constrained' | 'unknown'; // can a spot allocation be had right now?
  savingsPct: number | null; // spot vs on-demand list price (informational; null when unknown → "—", not 0)
  maxPrice: number; // the bid ceiling; -1 = up to on-demand (no price-based eviction); a null source → 'unknown' posture
  maxPricePosture: 'up-to-on-demand' | 'capped' | 'unknown'; // -1 → never evicted on price; capped → evicted when spot price exceeds it; unknown → bid not synced
  // lower-eviction options — NOT a guaranteed safe resize: the target can still hit spot capacity/quota/zone
  // limits or a worse price (note caveats this). eviction & capacity are INDEPENDENT (a SKU can be high-eviction
  // yet available, or low-eviction yet capacity-constrained).
  alternatives: { sku: string; evictionRate: 'low' | 'medium' | 'high' | 'unknown'; note: string }[];
  // Regional SPOT vCPU quota usage (GATE-A #5) — DISTINCT from capacity/eviction. atLimit ⇒ a start fails with
  // 'quota' (raise it, an Azure request) not 'capacity' (wait/retry). null when the usage read is unavailable.
  quota: { used: number; limit: number; remaining: number; family: string; atLimit: boolean } | null;
  note: string; // the headline advice (e.g. "high eviction here — consider <sku> or another zone")
}

export interface CostForecast {
  spentSoFar: number;
  projectedTotal: number; // compute counted forward from each box's schedule/override + the rest at this month's pace
  naiveProjection: number; // this month's pace so far, continued — a check on projectedTotal, NOT a "without the schedule" figure
  currency: string;
  basis: 'estimate' | 'billed'; // spent-so-far basis (estimate undercounts)
  scheduleAware: boolean;
  assumptions: string[]; // e.g. "schedule holds", "no eviction/rate change", "MTD estimate"
  asOf: string;
}

export interface User {
  id: string;
  username: string;
  role: string;
  lastActive: string | null;
}

// Real billed result per account (mirrors the API's BilledResult).
export type BilledResult =
  | { status: 'ok'; actual: number; currency: string }
  // Account lacks Cost Management Reader (grantable). Covers 403 AND the 401s whose error.code is an RBAC
  // denial — Cost Mgmt reports a missing role as 401 RBACAccessDenied, not 403 (classification 2026-07-04).
  | { status: 'forbidden' }
  | { status: 'unauthorized' } // the cost API rejected the subscription/credential (unsupported offer / tenant mismatch — NOT grantable)
  | { status: 'unavailable'; retryAt?: string }; // retryAt: throttled; earliest next attempt, never proof of access

export interface AccountFinancial {
  accountId: string;
  name: string;
  subscriptionName: string | null;
  source: 'sp'; // 'cli' (host az-login) removed — every account is a service principal (or WIF); §5.3
  total: BilledResult; // whole-subscription real MTD spend
  managed: BilledResult; // our managed (spot-gatekeeper) slice
  tokenOk: boolean;
  lastError: string | null;
  secretExpiresAt: string | null;
  secretExpired: boolean;
}

export interface FinanceOverview {
  accounts: AccountFinancial[];
  totalsByCurrency: { currency: string; amount: number }[]; // never cross-summed
  readable: number;
  blocked: number;
  asOf: string; // billed actuals lag ~2 days
}

export interface EvictionRow {
  sku: string;
  region: string;
  evictions: number; // VMs with an OPEN eviction (evictedAt) — distinct from capacity pressure
  capacityBlocked: number; // VMs at/over the spot capacity-block threshold (distinct concept, §spot gate)
  maxPrice: number | null; // null when the group's VMs disagree on max-price (not one VM's value)
}

export interface EvictionHistory {
  events: AuditEntry[];
  bySku: EvictionRow[];
}

/** Provision-time policy (S6). The UI enforces the SAME name prefix the reconcile isolation gate uses. */
export interface ProvisionPolicy {
  namePrefix: string; // managed VMs must be named <prefix>* ('' = no prefix enforced)
  holidays: string[]; // org holiday dates (YYYY-MM-DD) — the schedule stays CLOSED on these (intent)
}

export interface CreateVmInput {
  name: string;
  size: string;
  region: string;
  project?: string;
  maxPrice: number;
}

/**
 * Delete/retire a managed VM + choose attached-resource cleanup. Azure does NOT auto-delete a
 * VM's disks or public IP — kept ones become orphans that keep billing 24/7. CORRECTED 2026-10-07 (LIFE-1): this
 * comment used to say cleanup was implemented; it was a placeholder that removed only the app's record. The real
 * delete is the journaled operation in `box-operations.ts` (`DeleteBoxInputV1`, `BoxOperationV1`); this legacy shape
 * remains for the single-tenant routes.
 *
 * REAL-BACKEND CONTRACT (gated, not built here — for the future implementer, NOT optional):
 *   • enforce admin / `vm.lifecycle` + the `managedBy` ownership check server-side (the UI gate is cosmetic);
 *   • Azure delete is an async LRO → return/track an operation status (accepted→deleting→completed|partial-failed),
 *     don't report success synchronously; surface a partial-cleanup-failed state;
 *   • idempotent (re-delete of a gone VM is a no-op 2xx, not a 500);
 *   • cascade to OUR stores (DB row + Postgres mirror + audit) only AFTER Azure confirms;
 *   • write a server-side audit row naming what was deleted vs retained.
 */
export interface DeleteVmInput {
  deleteDisks: boolean; // OS + data disks (else retained → keep billing)
  deletePublicIp: boolean; // a static public IP also keeps billing if retained
}

/**
 * Resize a VM to a new SKU. DISRUPTIVE: a running resize restarts the VM; a cross-family
 * change requires DEALLOCATION (which releases a dynamic public IP). Spot-only is preserved.
 *
 * REAL-BACKEND CONTRACT (gated, not built here): a **resize-candidates endpoint** is the source of
 * truth for selectable SKUs (region/zone-available AND in spot capacity/quota) — the frontend must
 * NOT carry the SKU list; deallocate-then-resize when the families differ; async LRO status;
 * idempotent (same-size = no-op 2xx, NOT 400); managedBy + admin enforced server-side; audit old→new.
 */
export interface ResizeVmInput {
  size: string; // target SKU, e.g. "Standard_F16s_v2"
}

/**
 * Run a shell script on the VM (Azure RunCommand `RunShellScript`). PRIVILEGED — the script runs as
 * root via the guest agent. REAL-BACKEND CONTRACT (gated): admin + managedBy enforced; async LRO;
 * the script is NOT logged verbatim into audit (could carry secrets) — only its length/hash.
 */
export interface RunCommandInput {
  script: string;
}
export interface RunCommandResult {
  output: string; // combined stdout/stderr from the guest
  exitCode: number | null;
}

/** A VM's connection + network posture (S2). Management (IP/NSG mutation) needs Network-Contributor + arm-network. */
export interface NsgRule {
  name: string; // the Azure NSG rule name — the stable id a restrict targets (rules aren't keyed by port)
  port: string; // "22" | "3389" | "*"
  source: string; // "0.0.0.0/0" | a CIDR | "VirtualNetwork"
  access: 'Allow' | 'Deny';
}
export interface VmNetwork {
  publicIp: string | null; // null when private-only
  publicFqdn: string | null; // the public IP's DNS name (dnsSettings.fqdn) — a STABLE hostname across IP changes;
  // null when there is no public IP OR the IP has no DNS label configured (IP-only). Display + connect hint only.
  privateIp: string | null;
  sshEndpoint: string | null; // how to connect, e.g. "ssh user@myhost.eastus.cloudapp.azure.com" (FQDN preferred over the ephemeral IP)
  bastion: boolean; // reachable via Azure Bastion (no public IP needed)
  // Bastion hosts that serve the VM's VNet — a HINT that "reach via Bastion" isn't a dead end. Searched across the
  // whole SUBSCRIPTION (a hub-spoke Bastion often lives in another resource group), EXCEPT for an express account
  // bound to one resource group, where only that group is searched (GRANT-1; `bastionSearch` says which). Empty =
  // none found where it searched; undefined = not checked.
  bastionHostsAvailable?: string[];
  /** GRANT-1: where `bastionHostsAvailable` was searched, so "none in <rg>" is never shown as "none exists". */
  bastionSearch?: { kind: 'subscription' } | { kind: 'resource-group'; resourceGroup: string };
  nsgInbound: NsgRule[];
  posture: 'exposed' | 'restricted' | 'bastion' | 'unknown'; // SSH/RDP open to 0.0.0.0/0 = exposed
}

/**
 * Restrict an inbound NSG rule's source to a CIDR — the highest-value remediation for an `exposed`
 * posture. Identified by RULE NAME (codex: rules aren't keyed by port — several may match a port).
 * The backend resolves the effective NSG (NIC + subnet) server-side, validates the CIDR (rejects
 * /0·*·Internet·::/0), preserves every other rule field, enforces admin + managedBy, and audits
 * old→new. Mutates a real NSG → ⛔ owner-gated.
 */
export interface SetNsgSourceInput {
  ruleName: string; // the Azure rule to tighten (the UI sends the exposed rule's name)
  source: string; // a CIDR, e.g. "203.0.113.0/24" (NOT 0.0.0.0/0)
}

/**
 * A disk snapshot (S3 stateful). A SPOT box can be preempted at any moment → a snapshot is the
 * data-protection primitive. Snapshots BILL storage (Retail Prices, per-GiB/mo, incremental) — the
 * UI MUST disclose monthlyCost, never imply free (DOMAIN §3, the "deallocated ≠ free" family).
 */
export interface VmSnapshot {
  id: string;
  name: string;
  createdAt: string;
  sizeGiB: number; // the SOURCE disk's provisioned size (the cost UPPER BOUND, not the billed amount)
  source: 'os' | 'data'; // coarse for now; the real backend identifies the disk by id/LUN (multi-data-disk)
  // Azure incremental snapshots bill only CHANGED blocks (codex) — so monthlyCost is an UPPER-BOUND estimate
  // (size × rate), never $0. billingModel records this so the UI can frame it honestly ("≤ ~$X/mo").
  billingModel: 'incremental' | 'full';
  monthlyCost: number | null; // upper-bound storage $/mo; null when the rate is unknown → shown as "—", not $0
  currency: string;
  state: 'ready' | 'creating' | 'failed';
  consistency: 'crash' | 'application'; // crash-consistent (live VM) vs app-consistent (quiesced) — app + multi-disk restore-points DEFERRED
}

/**
 * Take a snapshot. REAL-BACKEND CONTRACT (gated, not built here): @azure/arm-compute snapshots
 * beginCreateOrUpdate from the VM's OS/data disk; admin + managedBy enforced; the snapshot inherits
 * managedBy=spot-gatekeeper (so cleanup/isolation see it); crash-consistent for a running VM (warn).
 * Creates a billable resource → ⛔ owner-gated.
 * The real backend will SERVER-SELECT (so the UI need not carry them): incremental=true, target RG/location,
 * snapshot SKU/redundancy, retention/tags. App-consistent quiescing + multi-disk VM restore-points = DEFERRED.
 */
export interface CreateSnapshotInput {
  // source='data' currently snapshots the FIRST data disk (codex: multi-data-disk needs a diskId/LUN
  // selector — deferred; add `diskId` here + verify it against listDisks when multi-disk lands).
  source: 'os' | 'data';
  name?: string; // optional label; the backend defaults to <vm>-<disk>-<timestamp>
}

/**
 * Restore: create a NEW disk (never in-place — codex/data-safety) from a snapshot, optionally swapping
 * it onto the VM. REAL-BACKEND CONTRACT (gated): the restored VM stays SPOT-only; disk swap needs the
 * VM deallocated; admin + managedBy; real backend adds target RG/SKU/zone + encryption/CMK inheritance.
 * 'swap-os' is DESTRUCTIVE (replaces the OS disk) → the backend MUST snapshot-current-first (safety) and
 * require explicit confirmation; today the UI exposes only 'new-disk'. ⛔ owner-gated (irreversible swap).
 */
export interface RestoreSnapshotInput {
  snapshotId: string;
  mode: 'new-disk' | 'swap-os'; // 'new-disk' = safe (attach as data); 'swap-os' = replace OS disk (needs a safety snapshot)
}

/** A managed disk attached to the VM (S3 stateful). Disks bill 24/7 even while the VM is deallocated. */
export interface VmDisk {
  id: string;
  name: string;
  role: 'os' | 'data';
  sizeGiB: number;
  sku: string; // "Premium_LRS" | "StandardSSD_LRS" | ...
  lun: number | null; // data-disk LUN; null for the OS disk
  monthlyCost: number | null; // managed-disk $/mo (by SKU tier) — null when unknown → "—", never $0
  currency: string;
  // data-at-rest encryption (a security signal): platform-managed key (Azure default) vs customer-managed
  // CMK vs double (platform + customer). Azure always encrypts at rest, so this is never "none".
  encryption: 'platform' | 'customer' | 'double' | 'unknown';
  // EPHEMERAL OS disk (local SSD, no managed disk): free, but its contents are WIPED on deallocate — a
  // critical warning for a scale-to-zero tool that stops VMs constantly. Absent/false = a normal managed disk.
  ephemeral?: boolean;
  /**
   * DATA disks only (LIFE-1 W6): did the app create this disk for this org? The SAME rule a box Delete applies
   * (`isAppDataDisk`), so the dialog can group the disks before the person chooses. Absent when it was not computed.
   */
  createdByApp?: boolean;
  /** Availability zones of a zonal disk; empty for a regional one (what a kept disk could later attach to). */
  zones?: string[];
  /**
   * REQ-BOX-TEMPLATE (additive, optional): Azure's per-instance id (uniqueId) of THIS disk — what a delete names so the
   * person's keep/delete choice binds to the disk they SAW, not to whatever sits at that address later (finding F1-01).
   * Absent when the read did not return it; the web then treats that disk as not chosen.
   */
  instanceId?: string;
}

/**
 * GROW a managed disk. Azure disks can only EXPAND, never shrink (irreversible size-up — a bigger tier
 * bills more). REAL-BACKEND CONTRACT (gated): @azure/arm-compute disks.beginCreateOrUpdate with the new
 * size; OS-disk grow needs the VM deallocated (data disks often hot-grow); admin + managedBy; the guest
 * filesystem still needs extending inside the VM (we only grow the disk). The backend READS the disk for
 * the current size/SKU (no client-supplied size to trust) and rejects shrink + over-the-SKU-max requests
 * (codex). ⛔ owner-gated (bills more, irreversible).
 */
export interface GrowDiskInput {
  diskId: string;
  newSizeGiB: number; // MUST be > current size (Azure rejects shrink)
}

/**
 * Attach a NEW managed data disk. The UI stays simple (size + SKU); the REAL BACKEND (gated) DERIVES +
 * validates the rest (codex): next free LUN, host caching, zone/redundancy match (a zonal LRS disk only
 * attaches to a VM in its zone), and the per-VM-size MAX-data-disks cap. admin + managedBy; the disk
 * inherits managedBy=spot-gatekeeper; the guest still partitions/formats/mounts it. Billable → ⛔ owner-gated.
 */
export interface AttachDiskInput {
  sizeGiB: number;
  sku: string; // "Premium_LRS" | "StandardSSD_LRS" | "Standard_LRS"
}
/**
 * Change a managed disk's SKU TIER (Premium ↔ StandardSSD ↔ Standard). REAL-BACKEND CONTRACT (gated):
 * disks.beginUpdate({sku}); Azure limits tier changes to 2×/day per disk; admin + managedBy. ⛔ owner-gated.
 */
export interface ChangeDiskTierInput {
  diskId: string;
  sku: string; // the target tier
}
/**
 * Detach a data disk (by diskId). Never the OS disk. REAL-BACKEND CONTRACT (gated): detach; deleteDisk
 * chooses whether to also delete (a kept disk orphans + keeps billing). Because delete is DATA-DESTRUCTIVE,
 * the real backend requires STRONGER friction — a typed disk-name confirm — and offers "snapshot first" as
 * the safe path (codex). ⛔ owner-gated.
 */
export interface DetachDiskInput {
  diskId: string;
  deleteDisk: boolean; // also delete the detached disk (else it orphans + keeps billing)
}

/**
 * A proactive ALERT — derived from CURRENT ground state (budget vs spend, repeated evictions, capacity
 * blocks, a stalled worker), not a stored log. Surfaced in the existing notification area. The external
 * delivery (email/webhook) is a separate ⛔ live concern; these in-app alerts are always-current reads.
 * Categories are kept DISTINCT (spot-feature rule): eviction ≠ capacity ≠ quota ≠ budget.
 */
export type AlertSeverity = 'info' | 'warning' | 'critical';
/**
 * CROSS-ARTIFACT CAPABILITY PARITY canon (global §4.0 rule, 2026-07-05): the connect-time grant set.
 * The Permissions screen's CLAIMS (rows with requestedAt='connect-step-6'), the wizard/Manage grant
 * machine's STEPS, and the mock's rows all derive from / are parity-tested against THIS list — a claim
 * without a fulfilling step (or vice versa) fails a kept test, never waits for a user's screenshot.
 */
export interface ConnectGrantRole {
  roleKey: 'vmc' | 'cmr' | 'netc' | 'monreader';
  azureRole: string;
  /** true = a live probe proves it (VMC inventory / CMR cost read); false = operator-declared only. */
  provable: boolean;
  /**
   * A4: which REQUIRED capability bundles (azure-permission-model.ts) this assigned built-in role covers.
   * The two concepts stay distinct:
   * assigning the role grants MORE than the bundles' minimal actions (`grantsBeyondRequired`) — a built-in
   * role name is never treated as proof of a least-priv action set.
   */
  // DERIVED from the canonical key type, not re-listed. The hand-written union that used to sit here duplicated
  // `AzureCapabilityBundleKey` and therefore drifted the moment a bundle was added (`governance`, 2026-07-27): the
  // canon compiled, the parity test demanded the new key, and assigning it did not type-check. A second copy of a
  // key list is a drift source, and this one had already outlived its own source of truth.
  coversBundles: readonly AzureCapabilityBundleKey[];
  /** Built-in roles always grant beyond the required minimal set — surfaced, never hidden. */
  grantsBeyondRequired: boolean;
}
export const CONNECT_GRANT_ROLES: readonly ConnectGrantRole[] = [
  { roleKey: 'vmc', azureRole: 'Virtual Machine Contributor', provable: true, coversBundles: ['observe', 'power', 'create', 'run-command', 'governance', 'maintain', 'safety-reads', 'boot-diagnostics'], grantsBeyondRequired: true },
  { roleKey: 'cmr', azureRole: 'Cost Management Reader', provable: true, coversBundles: ['cost-billed'], grantsBeyondRequired: true },
  { roleKey: 'netc', azureRole: 'Network Contributor', provable: false, coversBundles: ['network', 'bastion'], grantsBeyondRequired: true },
  // A5 (2026-07-19): the zero-VM-safe Activity-Log probe live-verifies this grant (verify check 4) — provable now.
  { roleKey: 'monreader', azureRole: 'Monitoring Reader', provable: true, coversBundles: ['monitoring'], grantsBeyondRequired: true },
];

export type AlertCategory = 'budget' | 'eviction' | 'capacity' | 'quota' | 'worker-stalled' | 'cost-access';
export interface Alert {
  id: string; // stable per (category, vmId) so the UI can de-dup/ack across polls
  severity: AlertSeverity;
  category: AlertCategory;
  title: string;
  detail: string;
  vmId?: string;
  vmName?: string;
}
export interface AlertsView {
  asOf: string; // these are DERIVED at read time — disclose the as-of, like the dry-run plan
  alerts: Alert[];
  // honest disclosure of what is NOT covered yet (no stored history; external delivery is mocked/deferred)
  notCovered: string[];
}

/**
 * Spot PLACEMENT advice (DOMAIN §4 — capacity). The Azure Spot Placement Score API scores how likely a spot
 * VM of a given size is to get capacity in each region (higher = better). Directly actionable when a VM is
 * capacity-blocked (the #1 spot failure): "move/retry in <best region>". The score API is PREVIEW — the live
 * call DEGRADES with a `reason` (like billed-cost) rather than faking data; the UI shows '—' then.
 */
export type PlacementReason = 'ok' | 'unavailable' | 'forbidden';
/**
 * Azure's OWN word for the chance of getting spot capacity (Spot Placement Score, api 2025-06-05). It was modelled as a
 * 0–100 number until 2026-09-22; Azure returns "High" / "Medium" / "Low", so every real answer read as unknown. A word
 * is kept as a word — mapping it to a number would invent precision Azure never gave.
 */
export type PlacementLevel = 'high' | 'medium' | 'low';
export interface SpotPlacementScore {
  region: string;
  level: PlacementLevel | null; // null = Azure had no fresh data to score it ("DataNotFoundOrStale") — never a low score
  restricted: boolean; // the size is not offered to this subscription in this region — a DIFFERENT block (DOMAIN §4)
  quotaAvailable: boolean | null; // Azure's own quota check for the requested count; null when it did not say
  available: boolean; // level high or medium, and not restricted → spot capacity is likely there
}
export interface PlacementAdvice {
  asOf: string;
  size: string; // the VM SKU these scores are for
  reason: PlacementReason; // 'ok' or why the scores are unavailable (preview API / forbidden) — never fake
  scores: SpotPlacementScore[]; // per candidate region, ranked best-first
  best: string | null; // the highest-scoring region with capacity, or null if none/unavailable
  note: string; // honest disclosure (preview API; live verification owed)
}

/**
 * Request a SPOT vCPU QUOTA increase (DOMAIN §4 — quota is DISTINCT from capacity; a quota cap is actionable,
 * a capacity wait is not). The READ (current used/limit) already lives on the spot advisory; this is the
 * ACTION that submits an increase request for the region's spot/low-priority vCPU family. The LIVE submit is
 * an external mutation → ⛔ owner-gated; the backend degrades with a status rather than faking a submission.
 */
export interface QuotaIncreaseInput {
  newLimit: number; // the requested new vCPU limit (must exceed the current limit)
}
export type QuotaRequestStatus = 'submitted' | 'forbidden' | 'unavailable' | 'no_quota_family' | 'invalid' | 'throttled';
export interface QuotaIncreaseResult {
  status: QuotaRequestStatus;
  region: string;
  family: string | null; // the spot vCPU family the request targets (null if none could be resolved)
  currentLimit: number | null;
  requestedLimit: number;
  message: string; // honest disclosure (submitted / why not)
}

/**
 * BOOT DIAGNOSTICS — the console screenshot + serial-log tail for a STUCK/unreachable VM, so a box that
 * started but won't respond can be debugged WITHOUT SSH (DOMAIN §3.7 diagnosability). A read; degrades with a
 * reason ('not_enabled' when boot diagnostics aren't on the VM). SAS URLs are short-lived (≈10 min).
 */
export type BootDiagnosticsReason = 'ok' | 'not_enabled' | 'forbidden' | 'unavailable';
export interface BootDiagnostics {
  reason: BootDiagnosticsReason;
  consoleScreenshotUrl: string | null; // short-lived SAS URL to the console PNG (the client renders it)
  serialLogUrl: string | null; // short-lived SAS URL to the full serial log
  serialLogTail: string | null; // the last few KB of the serial log, fetched server-side (best-effort)
  note: string; // honest disclosure (how to enable / why unavailable)
}

// M5 — Lifecycle event ingestion (agentless eviction detection): EventSource registry,
// lifecycle-event classification + reconcile contracts shared by api + web/mock.
export * from './m5-event-ingestion';

// M6 — Activator (wake-on-demand): wake-intent + host-registry contracts shared by api + web/mock.
export * from './m6-activator';

// M7 — Secret-less onboarding & identity: install + identity-registration contracts shared by api + web/mock.
export * from './m7-onboarding';
// GAP-CONN A4 — the canonical Azure permission model (required capabilities vs assigned roles)
export * from './azure-permission-model';
export * from './m7-express-connect';
export * from './capability-intent';

// M8 — Multi-domain, DNS & TLS, day-2: verified-domain authority contracts shared by api + web/mock.
export * from './m8-domains';

// M9 — Idle & Workload-Aware Auto-Stop: idle-decision + auto-stop policy contracts shared by api + web/mock.
export * from './m9-idle-autostop';

// M9.1 — devbox-agent (in-VM activity/health reporter): the pure report-builder + the auth/credential envelope
// + the server-side field-bounding constants the agent↔server boundary enforces (additive to M9).
export * from './m9-1-devbox-agent';

// M11 — Per-tenant observability, billing attribution & drift detection contracts shared by api + web/mock.
export * from './m11-observability';

// M10 — Access modes & networking (public default / private variant): access-mode + lockdown-rule + drift contracts.
export * from './m10-access-modes';

// W3 (AUTH-ARCHITECTURE §3b/§4.3/§7-W3) — Entra/Azure-AD SSO for user login: the multi-tenant OIDC start/callback,
// the (tid,oid) identity link, the per-org tenant allow-list + JIT policy, shared by api + web/mock.
export * from './auth-sso';

// M12 (design/CREATE-BOX-LIVE-DESIGN.md) — the Create Box request + region/size/disk/SSH-key grammars shared by
// the wizard, the API DTO, and the mock (additive; the LIVE ARM call stays behind IDLEZERO_ALLOW_LIVE_CREATE).
export * from './m12-create-box';

// GW1 (design/ARCH-GATEWAY-KEYCLOAK.md §3.1/§3.3) — the gateway↔api signed InternalContextV1 contract + the BFF
// /session/* shapes: the one definition @idlezero/gateway (issuer), @idlezero/api (verifier) and web/mock agree on.
export * from './gateway-context';

// M13 (owner GATE-B 2026-07-10) — Saved SSH keys (personal + org-shared): reuse a key across Create Box runs.
export * from './m13-ssh-keys';

// M15 (BEYOND-SPOT wave C3, owner GATE-A 2026-07-10) — VM size price transparency (spot + on-demand hourly + 24/7
// monthly, PAYG-list compute-only). The size catalog + SizePriceV1 shapes shared by api + web/mock.
export * from './m15-size-pricing';

// M14 (BEYOND-SPOT wave C2, owner GATE-A 2026-07-10) — Observe an existing VM (track cost only): the read-only
// discovery + observed-VM + cost shapes (codex-hardened: exclusive-scope, attached-cost, UUID-bounded window).
export * from './m14-observe';
export * from './m16-vm-sizes';
export * from './m17-regions';

// Billing plan catalog (V1) — wire-safe tier table (null = unlimited) for the web upgrade
// prompts + the mock layer; the api's domain PLAN_CATALOG stays the enforcement source
// (a kept parity spec in the api package pins the values together).
export * from './billing-plans';
export * from './billing-interval';
export * from './machine-routes';
export * from './azure-interactive-connect';

export type { ConnectedCloud, CloudConnectionInput, CloudConnectionV1, CloudReadinessV1, CloudInventoryV1, CloudSetupArtifactV1, CloudResourceV1, CloudVmDetailsV1, GcpSigningKeyMetadataV1, GcpSigningKeyVerifyV1 } from './cloud-connections';
export type { AwsControlPrepareV1, AwsControlVerifyV1, CloudPowerInputV1, CloudPowerResultV1, CloudPowerPendingV1, CloudPowerResolveV1 } from './cloud-connections';
export type { AwsSchedulePrepareV1, AwsScheduleVerifyV1 } from './cloud-connections';
export type { CloudScheduleWindowV1, CloudIntentInputV1, CloudScheduleInputV1, CloudOverrideInputV1, CloudIntentResultV1, CloudScheduleViewV1 } from './cloud-connections';
export type { RefundLocalDecisionV1, RefundSourceV1, RefundReviewRequestV1, RefundDecisionPreviewV1, RefundDecisionConfirmV1, RefundOutsideAttestationV1, RefundHoldReviewV1 } from './platform-refund';
export { stripeCurrencyInfo } from './stripe-currency';

// LIFE-1 (2026-10-07): the journaled, resumable delete of a real box — design/BOX-LIFECYCLE-PLAN.md.
export * from './box-operations';
export * from './kept-disk-placement';
export * from './express-manifest';
export * from './express-provider-readiness';
// LIVE-F2 (2026-10-23): regions Azure refused for a subscription (advisory, dated).
export * from './region-refusals';
// REQ-BOX-TEMPLATE (2026-10-27): box templates + create-attempt error codes.
export * from './box-templates';

// Ownership operations (design §13, build step 4) — additive operation id / 409 body / box operation view
export * from './ownership-operations';

export * from './start-operator-action';

export * from './stop-causes';

export type { AwsBillingPrepareV1, AwsBillingVerifyV1 } from './cloud-connections';

export type { CloudCostSnapshotV1, CloudCostCacheV1, CloudCostAllowanceV1 } from './cloud-connections';

// PLAT-P2-014 (2026-11-26): wire contract of the C# AWS adapter, slice 0.
export * from './aws-adapter';

// OSS-P2-005 step 2 (2026-12-25): the two name generations — the settings and how the screens spell the names.
export * from './connection-names';

// UI-P1-003 wave 8 (2026-12-05): the read-only Assistant.
export * from './m-assistant';
