/**
 * M11 ObservabilityService (orchestration §3.6) — reads the org's data through the EXISTING published seams
 * (MongoAuditRepo, MongoVmsRepo, MtFinanceService, the new per-org reconcile-liveness seam, the M6 wake seam,
 * mt-budget), calls the PURE domain functions, and returns the versioned DTO. The read endpoints are PURE (no
 * fact writes); the only writes are the SLO-target config + audit, the export-egress audit (committed BEFORE the
 * page is returned — O13), and (in the evaluator) the slo_state dedupe row. Strictly READ-ONLY on every cloud and
 * every fact. Every read is org-scoped via the ctx's orgId (the collection name IS the boundary, O1); the org is
 * NEVER taken from input. A per-request correlation id is minted at the controller and threaded onto every
 * response + log line (§3.7) — audit rows predate the id, so M11 mints its own.
 */
import { HttpException, HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { StopRuntimeMode } from '../../mt-events/stop-runtime/runtime-mode';
import { StopCauseReadStore } from '../../mt-events/stop-runtime/read-store';
import { randomBytes } from 'node:crypto';
import { auditToCsv, stopCauseProvenance } from '../../../../contracts/src';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo, type AuditDoc } from '../repos/audit.repo';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { isStartPending } from '../../reconcile-shared/pending-start';
import { MongoBudgetRepo } from '../repos/budget.repo';
import { MtFinanceService } from '../mt-finance/mt-finance.module';
import {
  MongoSloTargetsRepo,
  MongoExportAuditRepo,
} from './observability-store';
import {
  ORG_RECONCILE_LIVENESS, type OrgReconcileLivenessPort,
  WAKE_TIMING, type WakeTimingPort,
  LIVE_DRIFT_CLOUD, type LiveDriftCloudPort,
  LIVE_QUOTA, type LiveQuotaPort,
} from './observability-ports';
import { computeSlo, type SloMetricInputs } from './compute-slo';
import { summarizeMetrics, type MetricsInputs, type MirrorGaugeRow, type WakeFact } from './summarize-metrics';
import { classifyDrift, type DriftInputs } from './classify-drift';
import { attributeBilling, toExportRows, budgetVerdict, type AttributionInput, type AccountAttributionInput, type RawBilled } from './attribute-billing';
import { assessQuotaHeadroom, type QuotaInput, type QuotaAccountInput } from './assess-quota';
import { costRowsToCsv } from './cost-csv';
import { validateSloTarget } from './validate-slo-target';
import type {
  BillingAttributionV1,
  BillingPartialReason,
  BudgetAttributionV1,
  CostExportV1,
  DriftReportV1,
  ExportFormat,
  ExportKind,
  MetricsSnapshotV1,
  QuotaHeadroomV1,
  SloKind,
  SloReportV1,
  SloTargetV1,
} from '../../../../contracts/src/m11-observability';

const DAY_MS = 86_400_000;
/** The mirror-catch-up window: a model≠cloud divergence within this of a tool action is a BENIGN lag (~2× the
 *  reconcile converge cooldown — generous enough to cover the mirror catching up after a tool-issued action). */
const DRIFT_LAG_WINDOW_MS = 6 * 60 * 1000;
/** A cost/observability export page is bounded — a hard cap on rows per POST (O3/O7 — no unbounded dump). */
const EXPORT_MAX_LIMIT = 1000;
/** The maximum export RANGE in days (O3 — an oversized range is a 413, not an unbounded scan). */
const EXPORT_MAX_RANGE_DAYS = 366;

/** A typed M11 error category set (§3.7) — org-internal only, never a cross-org identifier (O2). */
export type ObservabilityErrorCode =
  | 'slo_target_invalid'
  | 'export_range_invalid'
  | 'export_range_too_large'
  | 'export_cursor_invalid'
  | 'export_range_not_mtd'
  | 'export_audit_failed'
  | 'cloud_read_unavailable';

/** The HTTP status each category maps to (so the global filter returns the RIGHT code, not a generic 500 — codex MAJOR #9). */
const ERROR_STATUS: Record<ObservabilityErrorCode, HttpStatus> = {
  slo_target_invalid: HttpStatus.BAD_REQUEST, // 400
  export_range_invalid: HttpStatus.BAD_REQUEST, // 400 (a malformed/inverted range is a bad request)
  export_range_too_large: HttpStatus.PAYLOAD_TOO_LARGE, // 413 (an oversized range is bounded, not a server fault)
  export_cursor_invalid: HttpStatus.BAD_REQUEST, // 400 (a non-finite/negative page cursor is a bad request, O8)
  export_range_not_mtd: HttpStatus.BAD_REQUEST, // 400 (cost figures are month-to-date — see exportData honesty note)
  export_audit_failed: HttpStatus.SERVICE_UNAVAILABLE, // 503 (fail-closed — could not record the egress)
  cloud_read_unavailable: HttpStatus.SERVICE_UNAVAILABLE, // 503
};

/**
 * A typed M11 error — an HttpException so the project error envelope `{ error, code }` is returned with the
 * RIGHT status (NOT a generic 500). The message is org-internal + sanitized (never a cross-org identifier, O2).
 */
export class ObservabilityError extends HttpException {
  constructor(public readonly code: ObservabilityErrorCode, message: string) {
    super({ error: message, code }, ERROR_STATUS[code]);
  }
}

function newCorrelationId(): string {
  return 'obs-' + randomBytes(12).toString('hex');
}

/**
 * True iff [from,to] is the CURRENT month-to-date window (UTC) — the only range the cost reader can honestly
 * serve (its figures are `timeframe:'MonthToDate'`, i.e. spend from month-start through NOW). To prevent the MTD
 * number being mislabelled as a SHORTER window (codex r2 — e.g. `from=1st, to=5th` on the 30th still returns the
 * full-month-to-date figure), BOTH ends must match the real MTD window:
 *   - `from` is EXACTLY the first instant of the current UTC month, AND
 *   - `to` is at or after the START of the current UTC day (so the requested window actually covers through
 *     "today", which the MTD figure includes) and not in a future month.
 * A truncated same-month sub-window (`to` earlier than today) or a prior/future month is REFUSED — the figure
 * would describe a different period than the label claims (cost honesty, DOMAIN §3).
 */
function isCurrentMtdRange(from: Date, to: Date, now: Date = new Date()): boolean {
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0);
  // the exclusive upper bound of the current month (a `to` may run to end-of-today but not into next month)
  const nextMonthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0);
  if (from.getTime() !== monthStart) return false;
  // `to` must reach at least the start of today (the MTD figure includes today's spend) and stay STRICTLY within
  // the current month — `nextMonthStart` is the EXCLUSIVE upper bound, so `to === nextMonthStart` (the first
  // instant of next month) is a future-month boundary and is refused (codex r3).
  //
  // A CLOCK TOLERANCE on the lower bound only (same-model falsification S6, 2026-09-22). The browser sends its OWN
  // "now" as `to`; one a few seconds behind the server's day change was refused — measured at 23:59:59.9 vs 00:00:00.2,
  // and a browser clock five minutes slow was refused for the first five minutes of every UTC day. Fifteen minutes of
  // slack changes nothing about WHICH month is exported: `from` must still be exactly this month's start.
  return to.getTime() >= todayStart - MTD_CLOCK_TOLERANCE_MS && to.getTime() < nextMonthStart;
}
const MTD_CLOCK_TOLERANCE_MS = 15 * 60_000;

/** Clamp the trailing window days to 1..90 (the existing metrics clamp pattern — O8 injection-safe). */
function clampDays(raw: unknown, def = 7): number {
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 90) : def;
}

/**
 * Parse the export page cursor to a SAFE non-negative integer offset (O8). An absent cursor is page 0; any
 * other value MUST be a finite, non-negative, safe integer — a non-finite (`Infinity` from `1e309`), negative,
 * fractional, or NaN cursor is REJECTED (never silently coerced into a Mongo `.skip()` / array `.slice()`, where
 * `Infinity` would crash or scan unboundedly). Bounded by `Number.isSafeInteger`, not `|| 0` (which let Infinity through).
 */
function parseCursor(raw: string | undefined): number {
  if (raw == null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || !Number.isSafeInteger(n) || n < 0) {
    throw new ObservabilityError('export_cursor_invalid', 'invalid export cursor');
  }
  return n;
}

@Injectable()
export class ObservabilityService {
  private readonly logger = new Logger(ObservabilityService.name);

  constructor(
    private readonly audit: MongoAuditRepo,
    private readonly vms: MongoVmsRepo,
    private readonly budget: MongoBudgetRepo,
    private readonly finance: MtFinanceService,
    private readonly sloTargets: MongoSloTargetsRepo,
    private readonly exportAudit: MongoExportAuditRepo,
    @Inject(ORG_RECONCILE_LIVENESS) private readonly liveness: OrgReconcileLivenessPort,
    @Inject(WAKE_TIMING) private readonly wakeTiming: WakeTimingPort,
    @Inject(LIVE_DRIFT_CLOUD) private readonly liveDrift: LiveDriftCloudPort,
    @Inject(LIVE_QUOTA) private readonly liveQuota: LiveQuotaPort,
    @Optional() private readonly stopMode?: StopRuntimeMode,
    @Optional() private readonly stopReader?: StopCauseReadStore,
  ) {}

  // ── Metrics + SLO ─────────────────────────────────────────────────────────────────────────────────────────

  /** The metric inputs gathered from the org's OWN data (audit + mirror + wake facts). */
  private async gatherMetrics(ctx: OrgContext, windowDays: number, correlationId: string): Promise<MetricsSnapshotV1> {
    const since = new Date(Date.now() - windowDays * DAY_MS);
    const sinceMs = since.getTime();
    const [auditCounts, powerFailedRows, wakeDocs, mirror] = await Promise.all([
      this.audit.countByActionSince(ctx, since),
      this.audit.listByActionsSince(ctx, ['power-failed'], since),
      this.wakeTiming.wakeFactsSince(ctx, sinceMs),
      this.vms.list(ctx),
    ]);
    const inputs: MetricsInputs = {
      windowDays,
      since: since.toISOString(),
      correlationId,
      auditCounts,
      powerFailedDetails: (powerFailedRows as AuditDoc[]).map((r) => r.detail ?? ''),
      wakeFacts: wakeDocs as WakeFact[],
      mirror: (mirror as VmDoc[]).map(v => ({ ...toGaugeRow(v), evictedAt: this.stopMode?.enabled &&
        (!v.stopPublicationId || v.stopClass !== 'evicted' || v.stopCoverage?.status === 'limited') ? null : v.evictedAt ?? null })),
      runningVmDays: this.estimateRunningVmDays(mirror as VmDoc[], windowDays),
    };
    const snapshot = summarizeMetrics(inputs);
    if (this.stopMode?.enabled) {
      if (!this.stopReader) throw new Error('Durable stop metrics provider unavailable');
      const summary = await this.stopReader.summary(ctx, since, new Date());
      snapshot.evictions = summary.confirmed; snapshot.recoveries = summary.recoveries ?? 0;
      snapshot.evictionCauseCoverage = summary; snapshot.evictionExposureMeasured = false;
    }
    return snapshot;
  }

  async metrics(ctx: OrgContext, daysRaw: unknown): Promise<MetricsSnapshotV1> {
    return this.gatherMetrics(ctx, clampDays(daysRaw), newCorrelationId());
  }

  async slo(ctx: OrgContext, daysRaw: unknown): Promise<SloReportV1> {
    const correlationId = newCorrelationId();
    const windowDays = clampDays(daysRaw);
    const [snap, targets] = await Promise.all([
      this.gatherMetrics(ctx, windowDays, correlationId),
      this.sloTargets.effectiveTargets(ctx),
    ]);
    const inputs: SloMetricInputs = {
      windowDays,
      liveness: this.liveness.getOrgStatus(ctx.orgId),
      wakeReady: snap.wakeReady,
      wakeFailed: snap.wakeFailed,
      wakeBlockedTotal: snap.wakeBlocked.capacity + snap.wakeBlocked.quota + snap.wakeBlocked.spot_price_too_low + snap.wakeBlocked.sku_region_unavailable,
      wakeLatencyP95Sec: snap.wakeLatencyP95Sec,
      wakeLatencySampleCount: snap.wakeReady,
      evictions: snap.evictions,
      runningVmDays: snap.runningVmDays,
      evictionExposureMeasured: snap.evictionExposureMeasured,
    };
    return { v: 1, slos: computeSlo(inputs, targets), correlationId, generatedAt: new Date().toISOString() };
  }

  /** Set an org's SLO target (org-admin) — validates per kind (O11), writes config + audits the config change. */
  async setSloTarget(ctx: OrgContext, kind: SloKind, target: number): Promise<SloTargetV1> {
    const valid = validateSloTarget(kind, target);
    if (!valid.ok) throw new ObservabilityError('slo_target_invalid', valid.reason);
    const doc = await this.sloTargets.setTarget(ctx, kind, target, valid.unit);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'slo-target-changed', detail: `${kind}=${target}${valid.unit === 'seconds' ? 's' : ''}` });
    return { v: 1, kind, target: doc.target, enabled: doc.enabled, unit: doc.unit, updatedAt: doc.updatedAt.toISOString() };
  }

  // ── Billing attribution + budget ──────────────────────────────────────────────────────────────────────────

  private async gatherAttribution(ctx: OrgContext, correlationId: string): Promise<AttributionInput> {
    const [overview, mirror] = await Promise.all([this.finance.accountFinancials(ctx), this.vms.list(ctx)]);
    const storageByAccount = storagePerAccount(mirror as VmDoc[]);
    const accounts: AccountAttributionInput[] = overview.accounts.map((a) => ({
      accountId: a.accountId,
      subscriptionId: a.subscriptionId,
      region: storageByAccount.get(a.accountId)?.region ?? null,
      // MVP: nonce-scoped-always — accountShared defaults to shared (label-only; the un-scoped whole-sub path is
      // GATE-B-gated behind an authoritative tenancy registry — Open-Q 9). The `total` is already the org's scoped
      // figure from MtFinance (it always passes the nonce today), so labelling shared is honest + safe.
      accountShared: true,
      total: a.total as RawBilled,
      managed: a.managed as RawBilled,
      secretExpired: a.secretExpired,
      storage: storageByAccount.get(a.accountId)?.storage ?? {
        storageSyncedAt: null, osDiskSku: null, osDiskGiB: null, dataDiskSku: null, dataDiskGiB: null, dataDiskMixedSku: false, dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: null,
      },
    }));
    return { correlationId, accounts, sharedSubscriptionNote: overview.sharedSubscriptionNote };
  }

  async billing(ctx: OrgContext): Promise<BillingAttributionV1> {
    return attributeBilling(await this.gatherAttribution(ctx, newCorrelationId()));
  }

  async budgetAttribution(ctx: OrgContext): Promise<BudgetAttributionV1> {
    const correlationId = newCorrelationId();
    const [attribution, budgets] = await Promise.all([
      attributeBilling(await this.gatherAttribution(ctx, correlationId)),
      this.budget.list(ctx),
    ]);
    // The spend a budget is compared against is the org's OWN managed slice (never the whole-sub figure) — the
    // sum of the managed amounts in the budget's currency. A non-comparable basis refuses a verdict (§4.2.1).
    const items = budgets.map((b) => {
      const managedTotal = sumManagedForCurrency(attribution, b.currency);
      return budgetVerdict({
        scope: b.scope,
        limit: b.target,
        currency: b.currency,
        spend: managedTotal,
        subtreeScoped: b.scope.startsWith('subtree:'), // a subtree-scoped budget is rollup-not-in-MVP (§2)
      });
    });
    return { v: 1, correlationId, budgets: items };
  }

  // ── Drift + quota ─────────────────────────────────────────────────────────────────────────────────────────

  async drift(ctx: OrgContext, live: boolean): Promise<DriftReportV1> {
    const correlationId = newCorrelationId();
    // The recorded external-mutation FACTS for the drift window: a box with an `external-resize` audit row is
    // surfaced as drift even on the model-only default (codex BLOCKER #4 — never silently 'model-clean'). Read the
    // org's OWN audit rows (org-scoped) and index by the affected box's azureId.
    const driftWindowSince = new Date(Date.now() - 90 * DAY_MS);
    const [mirror, resizeRows] = await Promise.all([
      this.vms.list(ctx) as Promise<VmDoc[]>,
      this.audit.listByActionsSince(ctx, ['external-resize'], driftWindowSince) as Promise<AuditDoc[]>,
    ]);
    const resizedBoxes = new Set(resizeRows.map((r) => r.vmAzureId).filter((id): id is string => !!id));
    let cloudReadOk: boolean | null = live ? true : null;
    const items = [];
    for (const row of mirror) {
      if (row.azureId.startsWith('pending:')) continue; // a reservation is not a drift candidate
      const inputs: DriftInputs = {
        boxAzureId: row.azureId,
        inThisOrgMirror: true, // we iterate the org's OWN mirror — every row is in this org's mirror
        intent: intentFromMirror(row),
        model: { powerState: row.powerState, desiredState: row.desiredState, quarantinedAt: row.quarantinedAt ?? null, externalResizeFact: resizedBoxes.has(row.azureId) },
        cloud: 'not-read',
        provenance: this.driftProvenance(row, live),
      };
      if (live) {
        try {
          inputs.cloud = await this.liveDrift.readCloud(ctx, row.accountId, row.azureId);
        } catch {
          inputs.cloud = 'unread'; // a failed live read → never classified none (O5)
          cloudReadOk = false;
        }
      }
      const item = classifyDrift(inputs);
      if (item) items.push(item);
    }
    return { v: 1, correlationId, items, live, cloudReadOk, generatedAt: new Date().toISOString() };
  }

  async quota(ctx: OrgContext, live: boolean): Promise<QuotaHeadroomV1> {
    const correlationId = newCorrelationId();
    const mirror = (await this.vms.list(ctx)) as VmDoc[];
    const byAccount = quotaModelPerAccount(mirror);
    const accounts: QuotaAccountInput[] = [];
    for (const [accountId, model] of byAccount) {
      let liveRead = null;
      if (live) {
        try {
          liveRead = await this.liveQuota.readQuota(ctx, accountId);
        } catch {
          liveRead = { status: 'live-unavailable' as const, readFreshnessSec: null, families: {} };
        }
      }
      accounts.push({ accountId, region: model.region, quotaBlockedNow: model.quotaBlockedNow, families: model.families, live: liveRead });
    }
    const input: QuotaInput = { correlationId, accounts };
    return assessQuotaHeadroom(input);
  }

  // ── Evaluator feeds (the §3.1 job reads these via the SAME pure path so push == screen) ─────────────────────

  /** The org's current SLO verdicts (model-only) — the evaluator compares these to the slo_state dedupe rows. */
  async sloVerdicts(ctx: OrgContext): Promise<Array<{ kind: SloKind; verdict: SloReportV1['slos'][number]['verdict'] }>> {
    const report = await this.slo(ctx, 7);
    return report.slos.map((s) => ({ kind: s.kind, verdict: s.verdict }));
  }

  /** The org's current per-box drift kinds (MODEL-ONLY — the evaluator never does a per-tick live cloud read, O7). */
  async driftKindsByBox(ctx: OrgContext): Promise<Array<{ accountId: string; boxAzureId: string; kind: DriftReportV1['items'][number]['kind'] }>> {
    const report = await this.drift(ctx, false);
    const mirror = (await this.vms.list(ctx)) as VmDoc[];
    const accountByBox = new Map(mirror.map((v) => [v.azureId, v.accountId]));
    return report.items.map((it) => ({ accountId: accountByBox.get(it.boxAzureId) ?? 'unknown', boxAzureId: it.boxAzureId, kind: it.kind }));
  }

  // ── Export (audited bulk egress — POST, O3/O13) ───────────────────────────────────────────────────────────

  async exportData(
    ctx: OrgContext,
    opts: { kind: ExportKind; from: string; to: string; format: ExportFormat; cursor?: string; limit?: number },
  ): Promise<{ body: string; contentType: string; rowCount: number }> {
    const from = new Date(opts.from);
    const to = new Date(opts.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      throw new ObservabilityError('export_range_invalid', 'invalid export range');
    }
    if ((to.getTime() - from.getTime()) / DAY_MS > EXPORT_MAX_RANGE_DAYS) {
      throw new ObservabilityError('export_range_too_large', 'export range too large');
    }
    const limit = Math.min(Math.max(Math.trunc(Number(opts.limit ?? EXPORT_MAX_LIMIT)) || EXPORT_MAX_LIMIT, 1), EXPORT_MAX_LIMIT);
    // The cursor is a numeric page OFFSET (skip) — validated, clamped to a SAFE non-negative integer (O8). A
    // non-finite/Infinity cursor (`1e309` parses to Infinity, `Math.trunc(Infinity)===Infinity`) must NOT reach
    // Mongo `.skip()` / `.slice()` — it is rejected as a bad request, never string-concatenated into a query.
    const skip = parseCursor(opts.cursor);

    // COST-HONESTY (the requested range must match the figures' real timeframe). The cost reader returns
    // MONTH-TO-DATE figures only (cost-management.service.ts `timeframe:'MonthToDate'`); it does NOT accept an
    // arbitrary historical timeframe in the SAFE slice. Returning current-MTD numbers LABELLED as a requested
    // January range would be a silent cost lie (project DOMAIN §3 — "is this the whole truth?"). So a `cost`
    // export REFUSES a range that is not the current month-to-date window; the `audit` export honours from/to
    // honestly (it reads the real time-windowed audit rows via listSince). A custom-timeframe cost read is a
    // documented GATE-B follow-on (plumb from/to into MtFinance/CostManagement), not silently faked here.
    if (opts.kind === 'cost' && !isCurrentMtdRange(from, to)) {
      throw new ObservabilityError('export_range_not_mtd', 'cost export is month-to-date only — the requested range is not the current MTD window');
    }
    // Materialize the ONE bounded page FIRST (cost export = the org's attributed cost; audit export = the audit log).
    let rows: unknown[];
    let body: string;
    let contentType: string;
    if (opts.kind === 'cost') {
      const attribution = await this.gatherAttribution(ctx, newCorrelationId());
      const allRows = toExportRows(ctx.orgId, attribution);
      rows = allRows.slice(skip, skip + limit);
      const nextCursor = allRows.length > skip + limit ? String(skip + limit) : null;
      const payload: CostExportV1 = { v: 1, correlationId: attribution.correlationId, rows: rows as CostExportV1['rows'], generatedAt: new Date().toISOString(), range: { from: opts.from, to: opts.to }, nextCursor };
      body = opts.format === 'csv' ? costRowsToCsv(payload.rows) : JSON.stringify(payload);
      contentType = opts.format === 'csv' ? 'text/csv' : 'application/json';
    } else {
      // ALL actions in the [from,to] window (NOT $in:[] which matches nothing) — one bounded page from the cursor offset.
      const page = await this.audit.listSince(ctx, from, to, skip, limit);
      rows = page;
      const nextCursor = page.length === limit ? String(skip + limit) : null;
      body = opts.format === 'csv'
        ? auditToCsvSafe(page)
        : JSON.stringify({ v: 1, rows: page.map((r) => ({ id: r._id, at: r.createdAt.toISOString(), actor: r.actorUserId, action: r.action, detail: r.detail ?? '', vmId: r.vmAzureId ?? null, ...(stopCauseProvenance(r) ? { stopCause: stopCauseProvenance(r) } : {}) })), nextCursor });
      contentType = opts.format === 'csv' ? 'text/csv' : 'application/json';
    }

    // Commit the egress audit row (with the page's EXACT rowCount) BEFORE returning — a failed audit FAILS the
    // export (fail-closed, no un-audited dump — O13).
    try {
      await this.exportAudit.record(ctx, { actorUserId: ctx.userId, kind: opts.kind, rangeFrom: opts.from, rangeTo: opts.to, cursor: opts.cursor ?? null, rowCount: rows.length, status: 'completed' });
    } catch {
      this.logger.error(`export-audit write failed for org ${ctx.orgId} — refusing the egress (fail-closed)`);
      throw new ObservabilityError('export_audit_failed', 'export could not be recorded — egress refused');
    }
    return { body, contentType, rowCount: rows.length };
  }

  // ── helpers ───────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The drift provenance for one box (the benign-lag vs external-mutation discriminator). `withinLagWindow` is true
   * only on the LIVE path (a model-only item is never a model≠cloud comparison) when a recent tool action on this
   * box is inside the expected mirror-catch-up window — so a legitimate convergence does not page as an external
   * mutation (codex MINOR #10). On the model-only default it stays false (no cloud read to lag against).
   */
  private driftProvenance(row: VmDoc, live: boolean): DriftInputs['provenance'] {
    const lastActionAtIso = row.lastActionAt ? new Date(row.lastActionAt).toISOString() : null;
    const withinLagWindow = live && row.lastActionAt != null && (Date.now() - new Date(row.lastActionAt).getTime()) < DRIFT_LAG_WINDOW_MS;
    return { lastToolActionAt: lastActionAtIso, lastToolAction: mapAction(row.lastAction), modelLastActionAt: lastActionAtIso, withinLagWindow };
  }

  private estimateRunningVmDays(mirror: VmDoc[], windowDays: number): number {
    // MVP basis: a currently-running VM contributes ~windowDays of running-VM-days (a coarse, honest estimate
    // disclosed as the SLO basis — a precise reconstruction from the power-event series is a documented follow-on).
    // A row that left management keeps its last powerState; it is not running now (2026-11-14, eski-kayit-sayim-hatasi).
    const running = mirror.filter((v) => !v.quarantinedAt && v.powerState === 'running').length;
    return running * windowDays;
  }
}

// ── pure mapping helpers (kept module-local; no I/O) ─────────────────────────────────────────────────────────

function toGaugeRow(v: VmDoc): MirrorGaugeRow {
  return { powerState: v.powerState, lastStartError: v.lastStartError ?? null, quarantinedAt: v.quarantinedAt ?? null, evictedAt: v.evictedAt ?? null, startPending: isStartPending(v) };
}

interface AccountStorage { region: string | null; storage: AccountAttributionInput['storage']; }
/**
 * EXPORTED for its own tests (2026-08-30). It is pure and it carries a correctness rule — the fleet mixed-tier
 * warning — that was wrong for months because nothing exercised it directly (§3.6: pure logic should be trivially
 * unit-testable, and a rule with no test drifts). Not part of any public surface; the service is still the caller.
 */
export function storagePerAccount(mirror: VmDoc[]): Map<string, AccountStorage> {
  // Aggregate the per-account disk/IP markers over ALL the account's VMs (codex MAJOR #5 — not just the first box):
  //  - synced is the EARLIEST sync across boxes; if ANY box is un-synced ⇒ NOT synced (the slice may undercount);
  //  - disk GiB is SUMMED across boxes; the representative data SKU is the first seen, with dataDiskMixedSku true
  //    when boxes carry DIFFERENT data-disk tiers (the single representative under-represents);
  //  - hasStaticIp is true if ANY box has one; null (unknown) if ANY box's IP is unknown (not yet synced).
  const acc = new Map<string, {
    region: string | null; allSynced: boolean; earliestSync: number | null;
    osGiB: number; dataGiB: number; osSku: string | null; dataSku: string | null; dataSkus: Set<string>;
    mixedWithinAnyVm: boolean; anyTierUnknown: boolean; anySizeUnknown: boolean; anyStaticIp: boolean; anyIpUnknown: boolean;
  }>();
  for (const v of mirror) {
    if (v.azureId.startsWith('pending:')) continue;
    const cur = acc.get(v.accountId) ?? { region: v.region ?? null, allSynced: true, earliestSync: null, osGiB: 0, dataGiB: 0, osSku: null, dataSku: null, dataSkus: new Set<string>(), mixedWithinAnyVm: false, anyTierUnknown: false, anySizeUnknown: false, anyStaticIp: false, anyIpUnknown: false };
    const syncedAt = v.storageSyncedAt ? new Date(v.storageSyncedAt).getTime() : null;
    if (syncedAt == null) cur.allSynced = false;
    else cur.earliestSync = cur.earliestSync == null ? syncedAt : Math.min(cur.earliestSync, syncedAt);
    cur.osGiB += v.osDiskGiB ?? 0;
    cur.dataGiB += v.dataDiskGiB ?? 0;
    if (!cur.osSku && v.osDiskSku) cur.osSku = v.osDiskSku;
    // LOWERCASED before comparison (review, 2026-08-30). The per-VM reader normalises casing; this aggregation did
    // not, so two VMs reporting `Premium_LRS` and `premium_lrs` raised a false mixed-tier warning across the fleet.
    // A §1.4 consumer sweep should have caught it when the per-VM rule was written — one rule, two comparison sites.
    if (v.dataDiskSku) { if (!cur.dataSku) cur.dataSku = v.dataDiskSku; cur.dataSkus.add(v.dataDiskSku.toLowerCase()); }
    if (v.dataDiskMixedSku) cur.mixedWithinAnyVm = true; // a SINGLE VM's data disks span tiers (codex r2 — the per-VM marker)
    // …and the two markers that say the tier/size could not be READ at all. Aggregating only the mixed flag let an
    // account with an unreadable disk report `partial: false` (review, 2026-08-30).
    if (v.dataDiskTierUnknown) cur.anyTierUnknown = true;
    if (v.dataDiskSizeUnknown) cur.anySizeUnknown = true;
    if (v.hasStaticIp === true) cur.anyStaticIp = true;
    if (v.hasStaticIp == null) cur.anyIpUnknown = true;
    acc.set(v.accountId, cur);
  }
  const out = new Map<string, AccountStorage>();
  for (const [accountId, a] of acc) {
    out.set(accountId, {
      region: a.region,
      storage: {
        storageSyncedAt: a.allSynced && a.earliestSync != null ? new Date(a.earliestSync).toISOString() : null,
        osDiskSku: a.osSku,
        osDiskGiB: a.osGiB || null,
        dataDiskSku: a.dataSku,
        dataDiskGiB: a.dataGiB || null,
        // mixed-SKU is true when tiers differ ACROSS the account's VMs OR WITHIN any single VM (the per-VM marker) —
        // either way the single representative `dataDiskSku` under-represents, so the number is partial.
        dataDiskMixedSku: a.dataSkus.size > 1 || a.mixedWithinAnyVm,
        dataDiskTierUnknown: a.anyTierUnknown,
        dataDiskSizeUnknown: a.anySizeUnknown,
        // an unknown IP on ANY box ⇒ unknown (null); else true if any box has one, false if all are confirmed none
        hasStaticIp: a.anyIpUnknown ? null : a.anyStaticIp,
      },
    });
  }
  return out;
}

function sumManagedForCurrency(attribution: BillingAttributionV1, currency: string) {
  // The budget spend basis is the org's MANAGED slice for the budget's currency. ANY managed account that is
  // forbidden/unavailable makes the WHOLE basis non-comparable (codex BLOCKER #2) — a readable account cannot mask
  // an unreadable one into a confident "under budget" (that would treat the unreadable account as $0). forbidden
  // is reported in preference to unavailable when both occur.
  // First pass: an UNREADABLE managed account dominates (forbidden preferred over unavailable) REGARDLESS of order
  // (codex r2 — the dominance check must not be short-circuited by a currency mismatch on a later account).
  const anyForbidden = attribution.accounts.some((a) => a.managed.status === 'forbidden');
  const anyUnauthorized = attribution.accounts.some((a) => a.managed.status === 'unauthorized');
  const anyUnavailable = attribution.accounts.some((a) => a.managed.status === 'unavailable');
  if (anyForbidden) return { status: 'forbidden' as const, actual: null, currency: null, partial: false, partialReason: null };
  // unauthorized (the cost API rejected the subscription — not grantable) dominates unavailable: it too can never
  // be skipped into a confident $0/under-budget basis (design row 18, dominance forbidden > unauthorized > unavailable).
  if (anyUnauthorized) return { status: 'unauthorized' as const, actual: null, currency: null, partial: false, partialReason: null };
  if (anyUnavailable) return { status: 'unavailable' as const, actual: null, currency: null, partial: false, partialReason: null };
  // All managed reads are OK — sum the ones in the budget's currency; a DIFFERENT currency makes it non-comparable.
  let amount = 0;
  let partial = false;
  let partialReason: BillingPartialReason | null = null;
  for (const a of attribution.accounts) {
    const m = a.managed;
    if (m.status !== 'ok' || m.actual == null) continue;
    if (m.currency !== currency) {
      // a managed amount in a DIFFERENT currency than the budget — not comparable (never cross-summed)
      return { status: 'ok' as const, actual: null, currency: m.currency, partial: false, partialReason: null };
    }
    amount += m.actual;
    // preserve the REAL partial reason deterministically (codex r3 — never rewrite data-disk-mixed-sku to
    // storage-unsynced); the first contributing account's reason wins, falling back to its own marker.
    if (m.partial) { partial = true; partialReason = partialReason ?? m.partialReason ?? 'storage-unsynced'; }
  }
  return { status: 'ok' as const, actual: Math.round(amount * 100) / 100, currency, partial, partialReason };
}

function intentFromMirror(v: VmDoc): DriftInputs['intent'] {
  const tags = (v.tagsJson ?? {}) as Record<string, unknown>;
  return {
    manualOverride: typeof tags.manualOverride === 'string' ? tags.manualOverride : null,
    manualOverrideUntil: typeof tags.manualOverrideUntil === 'string' ? tags.manualOverrideUntil : null,
    scheduleEnabled: tags.scheduleEnabled === 'true' || tags.scheduleEnabled === true,
    idlePolicyEnabled: tags.idlePolicyEnabled === 'true' || tags.idlePolicyEnabled === true,
  };
}

function mapAction(a: VmDoc['lastAction']): DriftInputs['provenance']['lastToolAction'] {
  if (a === 'start') return 'start';
  if (a === 'deallocate') return 'deallocate';
  return null;
}

interface QuotaModel { region: string | null; quotaBlockedNow: boolean; families: QuotaAccountInput['families']; }
function quotaModelPerAccount(mirror: VmDoc[]): Map<string, QuotaModel> {
  const out = new Map<string, QuotaModel>();
  const demand = new Map<string, number>(); // accountId|family → managed vCPU demand (coarse: 1 per box, MVP)
  for (const v of mirror) {
    const family = skuFamily(v.size);
    const quotaBlocked = v.lastStartError === 'quota' && !v.quarantinedAt && !isStartPending(v); // a pending start's class is a prior failure
    const cur = out.get(v.accountId);
    if (!cur) out.set(v.accountId, { region: v.region ?? null, quotaBlockedNow: quotaBlocked, families: [] });
    else if (quotaBlocked) cur.quotaBlockedNow = true;
    const key = `${v.accountId}|${family}`;
    demand.set(key, (demand.get(key) ?? 0) + 1);
  }
  for (const [key, d] of demand) {
    const [accountId, family] = key.split('|');
    out.get(accountId)!.families.push({ family, cloudQuotaType: 'azure-compute-usage', managedDemand: d });
  }
  return out;
}

/** A coarse vCPU-family label from a VM size (MVP — the precise per-cloud family map is GATE-D, Open-Q 2). */
function skuFamily(size: string): string {
  return size || 'unknown';
}

/** A minimal RFC-4180 + formula-injection-hardened audit-CSV (the audit-export path; cost uses the dedicated one). */
function auditToCsvSafe(rows: AuditDoc[]): string {
  return auditToCsv(rows.map((r) => ({ id: r._id, createdAt: r.createdAt.toISOString(),
    actor: r.actorUserId, action: r.action, detail: r.detail ?? '', vmId: r.vmAzureId ?? undefined,
    ...(stopCauseProvenance(r) ? { stopCause: stopCauseProvenance(r) } : {}) })))
    .replace(/^id,createdAt,/, 'id,at,');
}
