// M11 — Per-tenant observability, billing attribution & drift detection contracts. The ONE definition of the
// observability shapes both the API and the mock layer agree on (global §4.0 — bidirectional isolation via this
// shared, dependency-light module). Authority: design/track-b/m11-observability-DESIGN.md. Type-only; owned by
// neither api nor web/mock.
//
// M11 is the READ-ONLY per-tenant observability plane: for ONE org and NEVER across orgs — "is my fleet healthy
// (metrics/SLO), what is it costing me (honestly), and does the cloud match what we intend (drift)?" It is a
// derivation layer over data the control plane already owns per-org; it mutates nothing in any customer cloud.
//
// The spot-block classes are NEVER re-spelled here — they are the ONE canonical enum from m6 (DOMAIN §4
// anti-collapse). M11 imports `SpotBlockClass` verbatim.
import type { SpotBlockClass } from './m6-activator';

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// 4.1 — Metrics & SLO
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The four MVP SLO kinds (design §4.1). reconcile-liveness (the loop advances) · wake-success · wake-latency ·
 *  eviction-rate. Each is compared to a target to yield a tri-state verdict (+ `unknown` on a thin basis). */
export type SloKind = 'reconcile-liveness' | 'wake-success' | 'wake-latency' | 'eviction-rate';

/** The SLO unit per kind — validated against the kind on a target PUT (a mismatched unit is a 400). */
export type SloUnit = 'pct' | 'seconds' | 'per-running-vm-day' | 'bool';

/** 'unknown' = thin/absent basis → NEVER a false 'healthy' (mirrors the finance "refuse a confident verdict" rule,
 *  DOMAIN §3). A verdict is asserted only when its basis is sufficient. */
export type SloVerdict = 'healthy' | 'degraded' | 'breaching' | 'unknown';

/** The org's editable target config for one SLO kind (PUT /slo/:kind writes this) — versioned. */
export interface SloTargetV1 {
  v: 1;
  kind: SloKind;
  target: number; // validated per kind (type/range) before write — NaN/negative/out-of-range → 400 (O11)
  enabled: boolean;
  unit: SloUnit;
  updatedAt: string; // when it last changed (the slo-target-changed audit row carries WHO)
}

/** A single SLO verdict — a metric vs a target, with the BASIS so a verdict is never asserted on a thin basis. */
export interface SloV1 {
  v: 1;
  kind: SloKind;
  verdict: SloVerdict;
  value: number | null; // the measured metric (null when basis is insufficient → verdict 'unknown')
  target: number; // the org's configured (or default) target
  unit: SloUnit;
  basis: { windowDays: number; sampleCount: number; sufficient: boolean }; // WHY a verdict is / isn't trustworthy
  detail: string; // human-safe, ORG-INTERNAL only (no cross-org names, sanitized §5.3)
}

/** The SLO read envelope — the per-request correlation id lives HERE (not duplicated onto each SloV1). */
export interface SloReportV1 {
  v: 1;
  slos: SloV1[];
  correlationId: string;
  generatedAt: string;
}

/** A point-in-time + windowed metrics snapshot for ONE org. Source-of-truth per class is EXPLICIT (design §4.1):
 *  not all are audit actions — price/sku come from `power-failed` detail + the mirror gauge, never invented
 *  `*-blocked` audit actions the worker does not emit. */
export interface MetricsSnapshotV1 {
  evictionCauseCoverage?: import('./stop-causes').StopCauseSummary;
  evictionExposureMeasured?: boolean;
  v: 1;
  windowDays: number;
  since: string;
  correlationId: string;
  // WINDOW COUNTS:
  //   evictions/recoveries/capacityBlocks/quotaBlocks/externalResizes = distinct AUDIT actions
  //   priceTooLowEvents/skuRegionEvents = from `power-failed` audit rows whose detail carries the class
  evictions: number;
  recoveries: number;
  capacityBlocks: number;
  quotaBlocks: number;
  priceTooLowEvents: number;
  skuRegionEvents: number;
  externalResizes: number;
  // WAKE metrics (from o_<org>_wake_intents): latency EXCLUDES non-ready wakes; success keeps classes DISTINCT.
  wakeRequested: number;
  wakeReady: number;
  wakeFailed: number; // terminal 'failed' (auth/network) — DISTINCT from a spot block
  wakeBlocked: Record<SpotBlockClass, number>; // { capacity, quota, spot_price_too_low, sku_region_unavailable }
  wakeLatencyP50Sec: number | null; // null = no READY wakes in window (basis insufficient)
  wakeLatencyP95Sec: number | null;
  // GAUGES (point-in-time, from the mirror's lastStartError — ALL FOUR classes, none collapsed):
  vmsRunning: number;
  vmsStopped: number;
  vmsBlockedNow: Record<SpotBlockClass, number>; // capacity ≠ quota ≠ price ≠ sku
  vmsQuarantinedNow: number;
  vmsEvictedNow: number;
  runningVmDays: number; // the eviction-rate denominator basis (running-VM-days over the window)
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// 4.2 — Billing attribution + export
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Why a numeric cost figure may UNDERCOUNT — carried on the BilledResult-derived numbers, not only nearby metadata. */
export type BillingPartialReason = 'storage-unsynced' | 'untagged-resource' | 'data-disk-mixed-sku';

/** A cost number with its honesty markers — a non-`ok` BilledResult is NEVER coerced to 0; a complete-looking `ok`
 *  amount that silently omitted disk/IP is flagged `partial`. */
export interface BillingAmountV1 {
  status: 'ok' | 'forbidden' | 'unauthorized' | 'unavailable';
  actual: number | null; // null on a non-ok status — NEVER 0 for a failed read (DOMAIN §3)
  currency: string | null;
  partial: boolean; // true ⇒ this NUMBER may undercount (un-synced/untagged/mixed-SKU disk-IP)
  partialReason: BillingPartialReason | null;
}

/** Per-box disk + public-IP cost-honesty markers (DOMAIN §3 — a stopped box bills BOTH disk AND public IP). */
export interface StorageHonestyV1 {
  synced: boolean; // storageSyncedAt set? synced:false ⇒ NOT measured → "not synced", never $0
  syncedAt: string | null;
  osDiskSku: string | null; // null = ephemeral/local OS disk (no managed disk) — still honest
  osDiskGiB: number | null;
  dataDiskSku: string | null; // REPRESENTATIVE data SKU (mt-cost.service.ts dataDisks[0].sku) — not a per-disk breakdown
  dataDiskGiB: number | null; // total GiB summed across all data disks
  // >1 data disk with DIFFERENT tiers ⇒ the single dataDiskSku does not speak for the set. NOTE the direction is
  // not fixed: pricing everything at the first tier can under- OR over-state the bill (corrected 2026-08-30).
  dataDiskMixedSku: boolean;
  /** ADDITIVE 2026-08-30. A data-disk tier we could not read — the representative SKU may not speak for the set. */
  dataDiskTierUnknown?: boolean;
  /** ADDITIVE 2026-08-30. A data-disk size we could not read — the GiB total is short by an unknown amount. */
  dataDiskSizeUnknown?: boolean;
  hasStaticIp: boolean | null; // billable public IP? null=unknown(not synced), true=bills even STOPPED, false=$0
}

export interface BillingAttributionAccountV1 {
  accountId: string;
  subscriptionId: string;
  region: string | null;
  accountShared: boolean; // true ⇒ shared sub → `total` is the org's spotOrg-SCOPED total, NOT whole-sub
  total: BillingAmountV1; // sole-tenant ⇒ unfiltered whole-sub MTD; shared ⇒ org's scoped total (never cross-org)
  managed: BillingAmountV1; // OUR managedBy+spotOrg slice — org-isolated
  tokenOk: boolean;
  secretExpired: boolean;
  storage: StorageHonestyV1;
  storagePartial: boolean; // true ⇒ disk/IP slice may undercount — disclosed here AND on managed/total.partial
}

export interface BillingAttributionV1 {
  v: 1;
  correlationId: string;
  accounts: BillingAttributionAccountV1[];
  totalsByCurrency: Array<{ currency: string; amount: number; partial: boolean }>; // per-currency ONLY (never cross-summed)
  readable: number; // accounts whose total read OK
  blocked: number; // a forbidden/unavailable read is BLOCKED, not $0
  sharedSubscriptionNote: string;
  costHonestyNote: 'compute stops when a box is stopped; disk + public IP still bill — a stopped box is NOT free';
}

/** One row of the SIEM/FinOps cost export — honesty markers preserved; a failed read exports as its STATUS, never 0. */
export interface CostExportRowV1 {
  orgId: string;
  accountId: string;
  subscriptionId: string;
  accountShared: boolean;
  currency: string | null;
  totalActual: number | null;
  managedActual: number | null;
  totalStatus: 'ok' | 'forbidden' | 'unauthorized' | 'unavailable'; // EXPLICIT status — a failed read exports as the string, NEVER 0
  managedStatus: 'ok' | 'forbidden' | 'unauthorized' | 'unavailable';
  totalPartial: boolean;
  managedPartial: boolean;
  partialReason: BillingPartialReason | null;
  storageSynced: boolean;
  storagePartial: boolean;
  hasStaticIp: boolean | null;
  osDiskGiB: number | null;
  dataDiskGiB: number | null; // summed total
  asOf: string;
}

export interface CostExportV1 {
  v: 1;
  correlationId: string;
  rows: CostExportRowV1[];
  generatedAt: string;
  range: { from: string; to: string };
  nextCursor: string | null;
}

export type ExportKind = 'cost' | 'audit';
export type ExportFormat = 'csv' | 'json';

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// 4.2.1 — Per-org budget isolation (verified, not assumed)
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type BudgetIncomparableReason =
  | 'forbidden'
  | 'unauthorized'
  | 'unavailable'
  | 'storage-partial'
  | 'currency-mismatch'
  | 'subtree-rollup-not-in-mvp'
  | null;

export interface BudgetAttributionItemV1 {
  scope: string; // the org's budget scope ('all' | per-project/tag, from mt-budget)
  limit: number;
  currency: string;
  spend: BillingAmountV1; // the org's MANAGED spend for the scope (same nonce-scoped figure as attribution)
  comparable: boolean; // false when the spend basis is an undercount/forbidden/wrong-currency → REFUSE a verdict
  verdict: 'under' | 'over' | 'unknown'; // 'unknown' when !comparable — never a confident over/under
  incomparableReason: BudgetIncomparableReason;
}

export interface BudgetAttributionV1 {
  v: 1;
  correlationId: string;
  budgets: BudgetAttributionItemV1[];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// 4.3 — Drift detection + quota awareness
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type DriftKind =
  | 'none' // LIVE-confirmed: intent == model == cloud (only reachable on ?live=1)
  | 'model-clean' // MODEL-ONLY default: no recorded external-mutation fact + intent==model; cloud NOT read
  | 'model-lag' // model ≠ cloud but a recent tool action explains it (mirror catching up) — BENIGN (live only)
  | 'power-drift' // cloud power ≠ intent with no tool action explaining it (e.g. someone stopped it)
  | 'external-resize' // SKU changed outside the tool (already audited; surfaced as drift)
  | 'left-managed' // managedBy/spotOrg stripped, VM gone, OR nonce overwritten → external mutation
  | 'tag-intent-drift' // override/schedule tag ≠ the model's recorded intent
  | 'unknown'; // a divergence we can't classify — surfaced, NEVER silently trusted (§1.2)

export type DriftTrust = 'benign-lag' | 'external-mutation' | 'needs-review';

/** The inputs that let classifyDrift distinguish a benign lag from an external mutation (design §4.3). */
export interface DriftProvenanceV1 {
  lastToolActionAt: string | null; // most recent tool-issued power/override action on THIS box (from audit)
  lastToolAction: 'start' | 'stop' | 'deallocate' | 'wake-override' | 'clear-override' | null;
  modelLastActionAt: string | null; // the mirror's lastActionAt (the converge cooldown stamp)
  withinLagWindow: boolean; // true ⇒ model≠cloud is inside the expected mirror-catch-up window → benign-lag
}

export type DriftCloudV1 =
  | { powerState: string; priority: 'spot' | 'regular' | 'unknown'; managedByPresent: boolean; spotOrgMatches: boolean }
  | 'unread' // ?live=1 requested but the cloud read FAILED → never classified 'none' (O5)
  | 'not-read'; // model-only (default) — the cloud leg was deliberately NOT fetched; NOT "agreement", NOT a failure

export interface DriftItemV1 {
  v: 1;
  boxAzureId: string;
  intent: { manualOverride: string | null; manualOverrideUntil: string | null; scheduleEnabled: boolean; idlePolicyEnabled: boolean };
  model: { powerState: string; desiredState: string | null; quarantinedAt: string | null };
  cloud: DriftCloudV1; // 'not-read' on the model-only default; a real read or 'unread' only on ?live=1
  provenance: DriftProvenanceV1;
  kind: DriftKind;
  trust: DriftTrust;
  detail: string; // org-internal, sanitized — never echoes another org's nonce/id (O2)
}

export interface DriftReportV1 {
  v: 1;
  correlationId: string;
  items: DriftItemV1[];
  live: boolean;
  cloudReadOk: boolean | null; // null when no live read attempted; reflects success when live:true
  generatedAt: string;
}

export type QuotaCloudType = 'azure-compute-usage' | 'aws-service-quota' | 'gcp-region-quota';
export type QuotaRecommendedAction = 'ok' | 'request-increase' | 'spread-region-sku' | 'live-unavailable';
export type QuotaLiveStatus = 'ok' | 'live-unavailable' | 'forbidden';

export interface QuotaFamilyV1 {
  family: string; // the vCPU family / SKU series (quota is PER family)
  cloudQuotaType: QuotaCloudType;
  vcpuUsed: number | null; // null = live read unavailable (GATE-D / no creds)
  vcpuLimit: number | null;
  managedDemand: number | null; // OUR managed vCPUs in this family (from the mirror)
  headroomPct: number | null; // (limit-used)/limit; null when not live-readable
  recommendedAction: QuotaRecommendedAction;
}

export interface QuotaHeadroomAccountV1 {
  accountId: string;
  region: string | null;
  quotaBlockedNow: boolean; // from the model (mirror lastStartError==='quota') — SAFE now, no live read
  families: QuotaFamilyV1[];
  liveStatus: QuotaLiveStatus; // NEVER a fabricated headroom — honesty marker
  readFreshnessSec: number | null; // age of the live quota read (cache TTL) — staleness disclosed
}

export interface QuotaHeadroomV1 {
  v: 1;
  correlationId: string;
  accounts: QuotaHeadroomAccountV1[];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// 4.4 — The UI-facing feed enrichment (the versioned obs-notification the evaluator writes)
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type ObservabilityNotificationKind = 'slo' | 'drift';
export type ObservabilityTransition = 'degraded' | 'breaching' | 'recovered' | 'external-mutation';

export interface ObservabilityNotificationV1 {
  v: 1;
  kind: ObservabilityNotificationKind;
  orgId: string; // the active org — a notification is org-scoped, never cross-org (O1)
  subject: { sloKind: SloKind } | { accountId: string; boxAzureId: string }; // the per-subject dedupe key
  transition: ObservabilityTransition; // the crossing that fired it (transition-only, O12)
  detail: string; // human-safe, ORG-INTERNAL only — never another org's nonce/name/id (O2)
  correlationId: string;
  at: string;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Per-org reconcile-liveness (the new seam M11 needs — OrgWorkerStatus lacks stalled/lastSuccessAt today, §1)
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface OrgWorkerLivenessV1 {
  stalled: boolean; // the loop has not advanced in ~3 intervals (pure assessStall) — boot grace before the first pass
  ok: boolean; // this org's last pass was error-free
  consecutiveFailures: number; // consecutive non-ok passes (drives 'degraded' — alive but failing)
  lastRunAt: string | null;
  anchored: boolean; // false before the first pass / boot anchor → verdict 'unknown' (no false healthy)
}
