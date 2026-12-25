import { Inject, Injectable, Logger, NotFoundException, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { CREATE_BOX_REGIONS } from '../../../../contracts/src/m12-create-box'; // relative VALUE import (bare @idlezero/contracts value imports break `nest start`)
import type { CostForecast, CostHistory } from '@idlezero/contracts';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoCostRepo, type CostDoc } from '../repos/cost.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { RetailPricesService } from '../../pricing/retail-prices.service';
import type { BilledResult } from '../../pricing/cost-management.service';
import { AzureDiskService } from '../../azure/azure-disk.service';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureNetworkService } from '../../azure/azure-network.service';
import { vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import { decidePriorityMatch, pricingKind, readPriority } from '../vm-priority';
import { readStorageShape, dataDiskFigureUntrustworthy, diskFigure } from '../mt-vms/storage-shape';
import { safeAzureMessage } from '../../azure/azure-error';
import { runningHours, monthWindow, type PowerEvent } from '../../cost-shared/running-hours';
import { scheduleAwareForecast, intendedRunningHours, detectAnomalies, dailyDeltas } from '../../cost-shared/cost-forecast';
import { parseHolidays } from '../../reconcile-shared/now';
import { deploymentScheduleTz, resolveScheduleTz } from '../../reconcile-shared/schedule-tz';
import { workerPowerGate } from '../capabilities/worker-power-gate';
import { MongoSettingsRepo } from '../mt-settings/mt-settings.module';
import type { CostTrend, CostTrendPoint } from '../../cost-shared/cost-types';
import { accountRefFromAccountDoc } from '../../providers/account-ref';
import type { BilledResultV1, ProviderSeamFactory } from '../../providers/provider-seam';
import type { OrgContext } from '../org.service';
import type { VmCostEstimate, CostSummary } from '../../cost-shared/cost-types';
import { perVmHourlyProjection, type PerVmCostFacts, type PerVmHourlyProjection } from './per-vm-hourly-projection';
import { costFactsFromCreateConfig, monthlyEstimateFromHourly } from './pre-create-estimate';
import type { CostEstimateRequestV1, CostEstimateResultV1, SizePriceListV1, SelectedSizePriceV1 } from '@idlezero/contracts';
// VALUE imports via the relative contract file (repo convention — see mt-vms.controller.ts note).
import { SIZE_CATALOG, SIZE_PRICE_DISCLOSURE, monthly247 } from '../../../../contracts/src/m15-size-pricing';
import { trustedScopeFromContext } from '../trusted-org-scope';

/** The DI token for the per-context provider seam factory mt-cost reads the live re-gate + billed slice through. */
export const COST_SEAMS = Symbol('COST_SEAMS');

/**
 * Map the cloud-agnostic seam `BilledResultV1` back to the api's `BilledResult` — the SHAPE `billedActuals` has
 * always consumed (status + actual/currency on `ok`). They differ ONLY in the non-`ok` arm: `BilledResultV1` carries
 * `actual:null, currency:null` on `forbidden`/`unavailable`, whereas the api `BilledResult` carries only `{ status }`.
 * Stripping the null fields keeps the rewired billed path BYTE-IDENTICAL to the direct-call path (the downstream
 * `billedActuals` aggregation reads only `status`/`actual`/`currency` on `ok`) — a pure, behavior-preserving adaptation.
 */
function billedV1ToApi(r: BilledResultV1): BilledResult {
  if (r.status === 'ok') return { status: 'ok', actual: r.actual ?? 0, currency: r.currency ?? '' };
  return { status: r.status };
}

const round = (n: number) => Math.round(n * 100) / 100;

/** A persisted cost snapshot row (the daily trend store). */
export interface CostView {
  id: string;
  azureId: string | null;
  scope: string;
  monthKey: string;
  liveEstimate: number;
  /** See CostDoc: the estimate could not price every component. `undefined` = not recorded, never "complete". */
  liveEstimatePartial?: boolean;
  /** See CostDoc: the BILLED sum omitted an account that could not be read. Same rule for `undefined`. */
  billedActualPartial?: boolean;
  billedActual: number | null;
  currency: string;
  asOf: Date;
}
// Carries `liveEstimatePartial` (2026-08-30): the snapshot recorded it and every READ path dropped it, so a
// disclosed estimate became an undisclosed one the moment anyone looked at it. Writing a marker nobody reads is
// the same defect as never writing it — this is the fifth place that pattern turned up in one line of work.
const toCostView = (c: CostDoc): CostView => ({ id: c._id, azureId: c.azureId, scope: c.scope, monthKey: c.monthKey, liveEstimate: c.liveEstimate, liveEstimatePartial: c.liveEstimatePartial, billedActual: c.billedActual, billedActualPartial: c.billedActualPartial, currency: c.currency, asOf: c.asOf });

/** Which of two same-month cost rows represents the month's authoritative rollup: a FINALIZED row (the true closed-
 *  month total from the finalizer) always beats a non-finalized snapshot; between equal finalized-ness, the latest
 *  `asOf` wins (the month's end-of-period state). Pure — the history() month reducer. */
function preferCostDoc(candidate: CostDoc, current: CostDoc): boolean {
  if (!!candidate.finalized !== !!current.finalized) return !!candidate.finalized;
  return candidate.asOf > current.asOf;
}

/**
 * The dashboard shape now lives in `@idlezero/contracts` and is RE-EXPORTED here (2026-08-30).
 *
 * It used to be declared here AND again in the web's `api.ts`, and the two had already drifted — the API required
 * `mtdBilledIsEstimate` while the web made it optional, so removing it would have left the build green and the UI
 * silently back to labelling an estimate "MTD billed". Adding it to the parity gate would only have policed a
 * duplication; deleting the duplication removes the failure mode. The gate's own header names this as the right
 * fix, so this is that fix applied to the one shape it was easiest to reach.
 */
import type { MtCost } from '@idlezero/contracts';
export type { MtCost };


/**
 * Is the billed month-to-date usable beside our estimate? ONE rule for the dashboard and the forecast (falsification
 * F7, 2026-09-22: the forecast took billed EUR as "spent so far" beside a USD estimate, which the dashboard refused).
 * Present, complete (every account read), and in the estimate's own currency.
 */
export function billedIsComparable(s: { billed: number | null; billedCurrency: string | null; billedPartial?: boolean; currency: string }): boolean {
  return s.billed != null && s.billedCurrency === s.currency && s.billedPartial !== true;
}

/**
 * Org-scoped cost (the cost cut-over): the LIVE compute estimate (Retail Prices × running-hours from THIS org's
 * audit power events) + the authoritative BILLED actuals (Cost Management, per org account) + a schedule-aware
 * forecast. Disk/IP are NOT yet mirrored on the MT VmDoc, so — exactly like the single-tenant unsynced case — the
 * estimate is COMPUTE-ONLY and `excludesIdleStorage` is disclosed (never implies a deallocated VM is free; the
 * billed actuals ARE all-in). Storage disk/IP estimation pairs with the MT worker storage-sync (a tracked follow-on).
 */
@Injectable()
export class MtCostService implements OnApplicationBootstrap {
  /**
   * PRE-WARM the default region's bulk price map on boot (staggered, background, best-effort) so the FIRST size-chooser
   * open is already fully priced — no "—" while the bulk Retail warm fills in. Other regions warm on first request +
   * the client auto-refetch. Skipped in tests. The warm is bounded (deadline+page-cap in RetailPricesService).
   */
  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test' || process.env.MT_PRICE_PREWARM_DISABLED === '1') return;
    setTimeout(() => this.rates.warmRegionVmRates(CREATE_BOX_REGIONS[0]), 20_000).unref?.();
  }

  /**
   * SEAM REWIRE (seam-rewire-DESIGN Step 2, PARTIAL/HYBRID): the two IN-SCOPE Azure reads — the `syncStorage`
   * live ownership RE-GATE (`getManagedVm` → `PowerControlV1.getManagedBox`) and the BILLED managed slice
   * (`monthToDate` → `CostReaderV1.managedSliceMtd`) — go through the multi-cloud provider seam. The seam's Azure
   * adapter DELEGATES to the SAME unchanged `AzureComputeService`/`CostManagementService`, so the live behavior is
   * byte-identical (this is a pure refactor, no functional gain until multi-cloud goes live). Invariants preserved:
   *  - NAME-REUSE / IDOR guard (BLOCKER #1): the re-gate compares the LIVE box's own id (`getManagedBox().resourceId`,
   *    which the Step-0 Azure adapter fix returns as the live `vm.azureId`, NOT the echoed request id) against the
   *    mirror's `vm.azureId` — so a delete+recreate at the same RG+name (a DIFFERENT live id) is still detected.
   *  - SECRETLESS CREDENTIAL ROUTING (§5.3): the module hands the seam ONLY a secretless `AccountRefV1` via the one
   *    sanctioned producer `accountRefFromAccountDoc(ctx, account)`; the credential is minted+attached INSIDE the
   *    adapter. The seam factory is obtained PER-CONTEXT (`forContext(ctx)`) so its resolver is bound to the
   *    server-resolved `OrgContext`, never a caller-supplied `orgScopeId` (the IDOR defense).
   * HYBRID (NOT rewired — no DiskReader/NetworkReader seam exists, a separate Phase-1 capability): `disk.listDisks`
   * (storage-sync) and `compute.getPrimaryNicId` + `network.describe` (static-IP detect) STAY on direct Azure.
   */
  constructor(
    private readonly vms: MongoVmsRepo,
    private readonly audit: MongoAuditRepo,
    private readonly accounts: MongoAccountsRepo,
    // HYBRID (disk/network stay on direct Azure, no seam): the module still decrypts a credential-bearing AccountRef
    // for the direct disk.listDisks / getPrimaryNicId / network.describe legs (the secretless seam ref cannot drive a
    // live Azure call). The decrypt stays in the one existing seam (MtAzureCredentialFactory, §5.3). When DiskReader/
    // NetworkReader seams are built (Phase 1) this dependency goes away — tracked HYBRID, NOT a silent omission.
    private readonly creds: MtAzureCredentialFactory,
    private readonly rates: RetailPricesService,
    @Inject(COST_SEAMS) private readonly seams: ProviderSeamFactory<OrgContext>,
    private readonly costRepo: MongoCostRepo,
    private readonly disk: AzureDiskService,
    private readonly compute: AzureComputeService, // HYBRID: kept ONLY for getPrimaryNicId (static-IP detect; no seam)
    private readonly network: AzureNetworkService,
    // The org's default schedule zone, so the forecast reads a box's window in the SAME zone the worker does (DA1).
    // A stateless repo: MtSettingsModule already exports it to this module (mt-cost.module imports).
    @Optional() private readonly settingsRepo?: MongoSettingsRepo,
  ) {}

  /** The org-default schedule zone — the worker's middle fallback (mt-reconcile), env when settings are unavailable. */
  private async orgScheduleTz(ctx: OrgContext): Promise<string> {
    const env = deploymentScheduleTz();
    try {
      return (await this.settingsRepo?.load(ctx))?.scheduleTzDefault || env;
    } catch {
      return env; // a settings blip must not break a read; the worker degrades the same way
    }
  }

  private readonly log = new Logger(MtCostService.name);

  /** Mirror each org VM's storage/network cost metadata (OS-disk SKU/size, total data-disk GiB, public-IP presence)
   *  so computeForVm can include the disk + public-IP cost. Best-effort per VM (an unreadable VM is skipped, never
   *  fatal). READ-ONLY toward Azure. Run by the cost-snapshot job (6h) before the rollup. */
  async syncStorage(ctx: OrgContext): Promise<void> {
    // PER-CONTEXT seam: the credential mint/resolver is closed over THIS server-resolved ctx (IDOR defense) — a
    // forged/stale orgScopeId on any ref can never select a foreign org's accounts collection (§1.1.1).
    const power = this.seams.forContext(ctx).power;
    for (const vm of await this.vms.list(ctx)) {
      if (vm.azureId.startsWith('pending:')) continue; // not yet provisioned
      try {
        const acct = await this.accounts.get(ctx, vm.accountId);
        if (!acct) continue;
        // the SECRETLESS ref (the one sanctioned producer): stamps orgScopeId from ctx, accountRecordId from the doc,
        // and copies ONLY non-secret identity fields — never the encrypted secret (§5.3).
        const ref = accountRefFromAccountDoc(ctx, acct);
        // RE-GATE before reading live Azure (codex cross-cutting): the same fresh ownership check resolveLive does —
        // a stale/quarantined/name-reused mirror row must NOT cause another org's live disk/IP to be read + persisted
        // into this org's cost metadata. Skip a VM that is no longer this org's managed spot VM. Through the seam the
        // identity bind compares the LIVE box's own id (`managed.resourceId`, the live `vm.azureId` per BLOCKER #1)
        // against the mirror's `vm.azureId` — so a delete+recreate name-reuse (a DIFFERENT live id) is still detected.
        const managed = await power.getManagedBox(ref, { resourceId: vm.azureId, name: vm.name });
        // The trailing `managed.priority !== 'spot'` clause that stood here refused exactly what docs/DOMAIN.md
        // says is allowed — a non-spot VM MAY be observed for cost. Owner decision D10 = `ISLET` (2026-09-09).
        // What replaces it is the same live-vs-record consistency reading the other two gates use, with its scope
        // and its limits documented at mt-vmops.service.ts. CONSEQUENCE THE OWNER SHOULD EXPECT: an on-demand box
        // now contributes its DISK and PUBLIC IP to the cost picture, where before it was skipped entirely — the
        // numbers move upward, and they move upward because they are becoming complete (DOMAIN §3: a deallocated
        // VM is not free, and neither is a box we were silently omitting).
        if (!managed || !vmBelongsToOrgAccount({ name: vm.name, tags: managed.tags }, acct.spOrgNonce).ok || managed.resourceId !== vm.azureId
            || !decidePriorityMatch(managed.priority, vm.priority).ok) {
          continue;
        }
        // HYBRID: disk/network stay on direct Azure (no DiskReader/NetworkReader seam) — they need the decrypted,
        // credential-bearing Azure AccountRef, NOT the secretless seam ref. Decrypt only AFTER the seam re-gate passes,
        // so a foreign/name-reused VM never reaches a live disk/IP read (the re-gate above is the gate, unchanged).
        const azureRef = await this.creds.toAccountRef(trustedScopeFromContext(ctx), acct);
        const disks = await this.disk.listDisks(azureRef, vm.resourceGroup, vm.name);
        /**
         * ONE reader for the disk→cost-fields mapping (2026-08-29). This used to be five inline expressions here,
         * and the inline version silently omitted `dataDiskMixedSku` — a field the billing partiality marker READS
         * (attribute-billing.ts:61) and nothing wrote, so a VM whose data disks span tiers was priced from one
         * representative SKU and reported as complete. A hand-rolled mapping beside the fields it feeds is exactly
         * where a consumer's contract goes unmet without anything failing.
         */
        const shape = readStorageShape(disks);
        let hasStaticIp: boolean | null = null;
        try {
          const nicId = await this.compute.getPrimaryNicId(azureRef, vm.resourceGroup, vm.name);
          if (nicId) hasStaticIp = (await this.network.describe(azureRef, nicId)).network.publicIp != null;
        } catch {
          hasStaticIp = null; // network unreadable → leave unknown (cost discloses rather than assume $0)
        }
        await this.vms.setStorageMeta(ctx, vm._id, { ...shape, hasStaticIp });
      } catch (err) {
        this.log.warn(`storage-sync skipped ${vm.name}: ${safeAzureMessage(err)}`); // sanitized — getManagedVm can throw raw SDK/MSAL detail
      }
    }
  }

  // ---- persisted snapshots (the trend store; the snapshot job writes via record) ----
  async listSnapshots(ctx: OrgContext, month?: string): Promise<CostView[]> {
    const rows = month ? await this.costRepo.forMonth(ctx, month) : await this.costRepo.list(ctx);
    return rows.map(toCostView);
  }
  async record(ctx: OrgContext, snap: Omit<CostDoc, '_id' | 'orgId' | 'asOf'>): Promise<void> {
    await this.costRepo.record(ctx, snap);
  }

  /** Daily cost trend (estimate vs billed) from the org's persisted snapshots — collapsed to one point/day, with
   *  anomaly flags. billed=null is preserved (Cost Mgmt lags ~2d) → the UI renders a gap, never a $0/"free" bar. */
  async trend(ctx: OrgContext, days = 14): Promise<CostTrend> {
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await this.costRepo.listAccountSnapshotsSince(ctx, since);
    const byDay = new Map<string, CostTrendPoint>();
    let currency = 'USD';
    for (const r of rows) {
      currency = r.currency || currency;
      const date = r.asOf.toISOString().slice(0, 10); // last snapshot per calendar day wins (chart keys by date)
      byDay.set(date, { date, billed: r.billedActual == null ? null : Number(r.billedActual), billedPartial: r.billedActualPartial, estimate: Number(r.liveEstimate), estimatePartial: r.liveEstimatePartial });
    }
    const points = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
    // Anomaly detection runs on the per-DAY increment, NOT the cumulative MTD estimate (which grows all month and
    // would flag every late day as a false spike — codex). dailyDeltas handles the month-boundary reset.
    const flags = detectAnomalies(dailyDeltas(points.map((p) => ({ date: p.date, value: p.estimate }))));
    points.forEach((p, i) => { if (flags[i]) p.anomaly = true; });
    const flagged = flags.filter(Boolean).length;
    return { currency, points, anomalyNote: flagged > 0 ? `${flagged} day(s) spiked vs the trailing baseline — worth a look (eviction churn? a new VM?).` : null };
  }

  /** Per-MONTH spend history (the FINAL account rollup per calendar month) — a FinOps retrospective, distinct from the
   *  daily trend. Groups the org's account-rollup snapshots by monthKey and keeps the LATEST snapshot per month (its
   *  end-of-month state); billed stays null when Cost Management hasn't reported that month (a gap, never $0). A month
   *  with no snapshots is simply absent (not a $0 bar). The current budget target is overlaid by the UI (no stored
   *  per-month target). READ-ONLY toward Azure — reads only this org's persisted snapshots. */
  async history(ctx: OrgContext, months = 6): Promise<CostHistory> {
    // Default ONLY for a non-finite/absent request, THEN clamp 1..24 — so ?months=0 / 0.5 → 1 (not the default), and a
    // huge or NaN value is bounded (codex). A generous lower bound (n × 31d) is fetched; the grouping + final slice
    // decide the exact set, so an over-wide window can't over-count.
    const n = Number.isFinite(months) ? Math.max(1, Math.min(24, Math.floor(months))) : 6;
    const since = new Date(Date.now() - n * 31 * 86_400_000);
    const rows = await this.costRepo.listAccountSnapshotsSince(ctx, since);
    const byMonth = new Map<string, CostDoc>();
    let currency = 'USD';
    for (const r of rows) {
      currency = r.currency || currency;
      const prev = byMonth.get(r.monthKey);
      // A FINALIZED row always wins its month (the true closed-month total); otherwise the latest snapshot wins.
      if (!prev || preferCostDoc(r, prev)) byMonth.set(r.monthKey, r);
    }
    const chosen = [...byMonth.values()].sort((a, b) => a.monthKey.localeCompare(b.monthKey)).slice(-n); // most recent n, ascending
    const currentMonthKey = new Date().toISOString().slice(0, 7);
    /**
     * CARRY THE FINALIZER'S OWN VERDICT (review CMR-H2, 2026-08-30). The finalizer stamps `incompleteReason` when a
     * CLOSED month could not be settled — membership changed, currencies differed, a read was refused — and the
     * contract has defined `completeness`/`incompleteReason` all along. This mapper dropped both, so an unsettled
     * closed month was indistinguishable from a settled one behind generic caveat copy. The contract's own comment
     * says the caller once discarded this outcome; it was still discarding it, one layer further out.
     */
    /**
     * THE MONTH's settlement is the authority (2026-08-30); the row field is read only for months settled before
     * that document existed, so a legacy month is not reported as `unknown` when we do in fact know.
     */
    const settlementRead = await this.costRepo.settlementsFor(ctx, chosen.map((r) => r.monthKey));
    /**
     * ONE DECISION produces the verdict, the reason AND the timestamp — they are three faces of one answer, and
     * assembling them from different places is how they came to contradict each other (review, 2026-08-30):
     * a canonical `settled` document reported `final` while the reason still fell back to the row's stale failure,
     * and a canonical reason could be paired with another attempt's `incompleteAt`.
     */
    const settlementOf = (r: CostDoc): { completeness: 'final' | 'in-progress' | 'incomplete' | 'unknown'; reason?: string; at?: string } => {
      if (r.monthKey >= currentMonthKey) return { completeness: 'in-progress' }; // month-to-date by nature
      // A FAILED lookup is not an absence: the row is precisely what the document exists to override, so we do not
      // reach for it when we could not read the thing that outranks it.
      if (settlementRead.status !== 'read') return { completeness: 'unknown' };

      const month = settlementRead.months.get(r.monthKey);
      if (month?.state === 'settled') return { completeness: 'final' }; // settled carries no reason, by definition
      if (month?.state === 'unsettled') {
        return { completeness: 'incomplete', reason: month.reason, at: month.at ? new Date(month.at).toISOString() : undefined };
      }

      // CONFIRMED ABSENT — a month settled before the document existed still carries its verdict on the row, and
      // only the unsettled case has a reason and a time to report.
      if (r.settlement === 'settled') return { completeness: 'final' };
      if (r.settlement === 'unsettled') {
        return {
          completeness: 'incomplete',
          reason: r.incompleteReason ?? undefined,
          at: r.incompleteAt ? new Date(r.incompleteAt).toISOString() : undefined,
        };
      }
      return { completeness: 'unknown' };
    };

    const points = chosen.map((r) => ({
      monthKey: r.monthKey,
      estimate: Number(r.liveEstimate),
      estimatePartial: r.liveEstimatePartial,
      billed: r.billedActual == null ? null : Number(r.billedActual),
      billedPartial: r.billedActualPartial,
      // All three from the ONE decision above — never assembled from different sources.
      ...(({ completeness, reason, at }) => ({ completeness, incompleteReason: reason as never, incompleteAt: at }))(settlementOf(r)),
    }));
    // Honesty (DOMAIN §3): keep the under-report caveat ONLY while a CLOSED month is not yet finalized; drop it once
    // the finalizer has backfilled the true total. The current month is legitimately MonthToDate, not "under-reporting".
    const currentMonth = new Date().toISOString().slice(0, 7);
    const hasClosed = chosen.some((r) => r.monthKey < currentMonth);
    const anyUnfinalizedClosed = chosen.some((r) => r.monthKey < currentMonth && !r.finalized);
    const anyFinalized = chosen.some((r) => r.finalized);
    // Only claim finalization when there is actually a closed month to speak about; a history of only the current
    // (legitimately month-to-date) month — or no rows — gets neutral copy, never a false "finalized" assertion (codex).
    const closedNote = !hasClosed
      ? 'Billed for the current month is month-to-date (Cost Management reports ~1–2 days late).'
      : anyUnfinalizedClosed
        ? 'Billed is the last-recorded month-to-date — a closed month may under-report its final 1–2 lag days until finalized.'
        : 'Billed for closed months is the finalized Cost Management total.';
    const note = [
      closedNote,
      anyFinalized && anyUnfinalizedClosed ? 'Finalized months show the exact billed total.' : '',
      'Covers retained cost snapshots only.',
    ].filter(Boolean).join(' ');
    return { currency, points, note };
  }

  /** Persist ONE org-rollup cost snapshot (live estimate + billed actual) + prune old rows. The per-org daily job
   *  calls this; READ-ONLY toward Azure (only persists what summary already computed — never mutates a VM/tag). */
  /**
   * `retentionDays: null` means SNAPSHOT BUT DO NOT PRUNE — used when the org's setting could not be read.
   *
   * Pruning is the only destructive half of this method, and a destructive action must never run on a guessed
   * window: for an org that asked for 365 days, defaulting to 90 would irreversibly delete history they asked to
   * keep, on the strength of a transient settings failure (codex 2026-07-27).
   */
  async snapshotOnce(ctx: OrgContext, retentionDays: number | null = 90): Promise<void> {
    await this.syncStorage(ctx); // refresh disk/IP cost metadata so this rollup (and live /mt/cost) includes them
    const s = await this.summary(ctx);
    // record in ONE (the estimate) currency: keep billedActual only when it is in that same currency, else null —
    // so the trend never compares estimate vs a different-currency billed (codex). Never invent $0 when unknown.
    const billedSameCurrency = s.billed != null && s.billedCurrency === s.currency;
    // Record WHICH accounts produced this rollup (sorted ids) so the closed-month finalizer can prove the account
    // SET was stable across the month AND still matches before it trusts a summed final total (whole-cost-or-skip
    // membership witness — codex: a bare count can't distinguish a delete+add that preserves the count).
    const accountIds = (await this.accounts.list(ctx)).map((a) => a._id).sort();
    await this.costRepo.record(ctx, {
      azureId: null,
      scope: 'account',
      monthKey: new Date().toISOString().slice(0, 7),
      liveEstimate: s.total,
      // …and WHY it may not be the whole figure. Recording the number without its partiality is how a disclosed
      // estimate became an undisclosed one the moment it was stored (review, 2026-08-30).
      /**
       * EVERY reason the estimate is partial, not only the storage one (review CMR-H1, 2026-08-30).
       *
       * `summary.partial` is raised for a missing compute rate or a cross-currency VM, and this recorded only
       * `excludesIdleStorage` — so a fully storage-synced fleet whose compute rate could not be fetched was stored
       * and later rendered as COMPLETE. Two partiality signals existed and the snapshot listened to one.
       */
      // …and a box that left management, counted only until last seen while it may still bill (codex F2, 2026-11-14).
      liveEstimatePartial: s.partial === true || s.excludesIdleStorage === true || (s.leftManagementCount ?? 0) > 0,
      billedActual: billedSameCurrency ? (s.billed as number) : null,
      // …and whether that billed sum was COMPLETE (review, 2026-08-30). A partial multi-account sum was stored as
      // an unqualified billed figure and later drawn on the trend as an actual — the same loss as the estimate's,
      // on the billed side, one field along.
      billedActualPartial: billedSameCurrency ? s.billedPartial === true : undefined,
      currency: s.currency,
      accountIds,
    });
    if (retentionDays === null) return; // window unknown → keep everything rather than delete on a guess
    await this.costRepo.pruneOlderThan(ctx, new Date(Date.now() - retentionDays * 86_400_000));
  }

  async estimate(ctx: OrgContext, vmId: string): Promise<VmCostEstimate> {
    const vm = await this.vms.get(ctx, vmId);
    if (!vm) throw new NotFoundException('vm not found'); // cross-org id is simply absent from this org's collection
    return (await this.computeForVm(ctx, vm, monthWindow())).view;
  }

  /**
   * The SHARED per-VM hourly projection (design Decision A, codex fix 6): compute $/hr + the disk+IP idle $/hr that
   * keeps billing while a box is asleep. ONE source of truth — the worker's display-only mirror and any cost-side
   * per-hour read both go through `perVmHourlyProjection` over the SAME Retail-Prices source, so they can never
   * disagree. UNKNOWN → null (never 0); a PARTIAL idle component → rateStatus 'partial' + idleRatePerHr null
   * (a partial disk+IP figure must never present as a complete idle rate, DOMAIN §3). Read-only, no Azure SDK.
   */
  perVmHourly(facts: PerVmCostFacts): Promise<PerVmHourlyProjection> {
    return perVmHourlyProjection(this.rates, facts);
  }

  /**
   * PRE-CREATE cost estimate for a HYPOTHETICAL box the user is still configuring on the create wizard (POST
   * /mt/cost/estimate). Pure orchestration over the SAME Retail-Prices source + the SAME `perVmHourlyProjection`
   * the post-create `$/hr` columns use, so the two can never disagree. Public retail pricing → no org data is
   * read (no `ctx` needed); the controller still gates it by role. Money-honest: unknown component → the line is
   * `null` ("—"), never $0 (DOMAIN §3). Best-effort — the rate source is bounded/timed-out and degrades to null.
   */
  async estimateConfig(req: CostEstimateRequestV1): Promise<CostEstimateResultV1> {
    const facts = costFactsFromCreateConfig(req, new Date());
    const proj = await this.perVmHourly(facts);
    return monthlyEstimateFromHourly(proj);
  }

  /** The SaaS dashboard cost summary (MtCost) — scale-to-zero-framed: MTD billed, savings from sleeping, and the
   *  disk+IP monthly floor that bills 24/7 even while a box is asleep. Honest: billed lags; idle excludes boxes not
   *  yet storage-synced (disclosed in `note`). The rich per-VM breakdown stays on /mt/cost/detail (CostSummary). */
  async dashboard(ctx: OrgContext): Promise<MtCost> {
    const { summary, rows: summaryRows } = await this.summaryWithRows(ctx);
    // The SAME instant the summary was costed at (codex 2026-11-14 round 8): a later "now" adds read latency to every
    // window and dilutes a new box's hours.
    const window = monthWindow(Date.parse(summary.asOf));
    // MtCost reports ONE currency = the estimate currency (saved + idle are estimate-derived). Use the authoritative
    // billed for mtdBilled ONLY when it is in that SAME currency (codex: never label a non-USD billed figure as the
    // estimate currency); otherwise fall back to the estimate total so every field is one consistent currency.
    const currency = summary.currency;
    /**
     * A PARTIAL BILLED SUM IS NOT "BILLED" (review, 2026-08-30). `billedActuals` already returns `billedPartial`
     * when some accounts could not be read, and this only checked non-null and currency — so one readable account
     * beside one unavailable one was summed and shown as the authoritative bill. The marker existed and the
     * consumer ignored it: the same pattern as the storage markers, on the other side of the number.
     */
    const billedComparable = billedIsComparable(summary);
    const mtdBilledUsd = round(billedComparable ? (summary.billed as number) : summary.total);
    const mtdBilledIsEstimate = !billedComparable; // the headline number is OURS, not Azure's — say so (see the field)
    const elapsedHours = Math.max(0, (window.nowMs - window.monthStartMs) / 3_600_000);
    // savings = compute NOT spent because boxes slept (rate × the idle hours this month); same-currency only
    let savedUsd = 0;
    // A box that left management is not "sleeping" after it was last seen — it is gone; its hours since then are not
    // savings (same cause as computeForVm's observed window, 2026-11-14).
    const mirror = summaryRows; // the SAME rows the summary was costed from (see summaryWithRows)
    const leftManagement = new Set(mirror.filter((v) => v.quarantinedAt).map((v) => v._id));
    for (const v of summary.vms) {
      if (v.currency !== currency || v.ratePerHour == null) continue;
      if (leftManagement.has(v.vmId)) continue;
      // Only the hours the box EXISTED can be hours it slept (disk-ay-basi-hatasi): a box created on the 5th saved nothing on the 1st.
      const row = mirror.find((m) => m._id === v.vmId);
      const existedHours = row ? Math.max(0, (window.nowMs - existedFromMs(row, window.monthStartMs, window.nowMs)) / 3_600_000) : elapsedHours;
      savedUsd += Math.max(0, v.ratePerHour * (existedHours - v.runningHours));
    }
    // idle floor = FULL-MONTH disk (OS + data, each at its OWN SKU) + public-IP across the storage-synced boxes
    // (bills 24/7 even asleep). Unsynced boxes are excluded + disclosed (partial floor). Same-currency only.
    let idlePerMonthUsd = 0;
    // This floor uses its own price lookups over the SAME rows the summary was costed from, so it records its OWN gaps.
    // It used to take its "approximate" wording only from `summary`: a price missing here then showed as a complete
    // figure — $0 for a box whose only disk failed to price (LIVE-F3 round 4, R4-01). Since 2026-11-14 the rows are
    // not re-read, so a record can no longer change between the summary and this floor.
    let idleMissing = false;
    const diskMonthly = async (sku: string | null | undefined, giB: number | null | undefined, region: string) => {
      const figure = diskFigure(sku, giB);
      if (figure === 'none') return;
      if (figure === 'unpriceable') { idleMissing = true; return; }
      const r = await this.rates.getDiskMonthly(sku!, giB!, region);
      if (r && r.currency === currency) idlePerMonthUsd += r.rate;
      else idleMissing = true;
    };
    for (const vm of mirror) {
      if (vm.quarantinedAt) continue; // left management: its disk and IP are no longer this product's ongoing floor
      if (vm.storageSyncedAt == null) { idleMissing = true; continue; } // not synced → excluded, and the note says so
      if (dataDiskFigureUntrustworthy(vm)) idleMissing = true;
      await diskMonthly(vm.osDiskSku, vm.osDiskGiB, vm.region);
      await diskMonthly(vm.dataDiskSku, vm.dataDiskGiB, vm.region);
      if (vm.hasStaticIp === true) {
        const ipr = await this.rates.getPublicIpHourly(vm.region);
        if (ipr && ipr.currency === currency) idlePerMonthUsd += ipr.rate * 730;
        else idleMissing = true;
      } else if (vm.hasStaticIp == null) {
        idleMissing = true; // synced, but whether a public IP bills is unknown
      }
    }
    // BOTH fallback reasons now speak. Previously only the currency mismatch did, so an unavailable billed figure
    // was replaced by our estimate with no disclosure whatsoever (review, 2026-08-30).
    /**
     * SAY WHICH failure it was (review, 2026-08-30). `billedActuals` returns `billedReason` —
     * `forbidden` (the Cost Management Reader role is missing), `unauthorized` (the credential failed), or
     * `unavailable` (Azure could not answer) — and this collapsed all three into "not available yet". Those need
     * completely different actions from an operator: one is a role to grant, one is a credential to fix, one is
     * waiting. A diagnostic that exists and is not shown is the same defect as one that was never computed.
     */
    const billedNote = !billedComparable
      ? (summary.billed != null && summary.billedCurrency !== currency
        ? ' (billed is in a different currency — showing our estimate instead)'
        // A PARTIAL sum only makes sense when something WAS read. With nothing read the figure is absent, not
        // partial, and the useful thing to say is WHY — which is the actionable half.
        // BOTH, not one or the other (review, 2026-08-30). With several accounts failing for different reasons the
        // scalar `billedReason` cannot describe them all, so the generic statement is right — but dropping the
        // dominant reason threw away the only actionable half. It is appended as a QUALIFIED signal ("at least
        // one"), which is exactly as strong a claim as the data supports.
        : summary.billed != null && summary.billedPartial === true
          ? ' (billed could not be read for every account — showing our estimate instead'
            + (summary.billedReason === 'forbidden'
              ? '; at least one account needs the "Cost Management Reader" role)'
              : summary.billedReason === 'unauthorized'
                ? '; at least one account credential was rejected)'
                : ')')
          : summary.billedReason === 'forbidden'
            ? ' (billed needs the "Cost Management Reader" role on the subscription — showing our estimate instead)'
            : summary.billedReason === 'unauthorized'
              ? ' (the account credential could not read billing — showing our estimate instead)'
              : ' (billed is not available yet — showing our estimate instead)')
      : '';
    // DOMAIN honesty (a cost feature must handle-or-DISCLOSE every billable component): the ESTIMATE prices
    // compute + disk + public-IP only — snapshot storage + network egress are NOT estimated (billed actuals,
    // which lag ~2d, DO include them). Never let the estimate read as the whole bill.
    const estimateScope = ' Estimate covers compute + disk + IP only — snapshot storage and network egress are not estimated (billed actuals include them).'
      // What "disk" means here (LIVE-F3 review, 2026-10-23): the flat monthly price of the tier a disk's size falls in.
      // Several data disks on one box are stored as one total, so they are priced as one disk of that size (the
      // per-disk fix is PLAN item LIVE-F7); usage charges and a performance tier raised above the size are not read.
      + ' Disk = the monthly price of the tier each disk\'s size falls in (Premium SSD, Standard SSD and Standard HDD; Premium SSD v2 and Ultra disks are not priced). Several data disks on one box are priced as one disk of their combined size, so the real figure can differ. Not included: Standard SSD/HDD transaction charges, disk bursting, shared-disk fees, or a performance tier set higher than the size. A public IP is priced as a Standard static IPv4 address.';
    // Same correction on the visible copy: a compute rate we could not fetch is just as much a reason the number
    // is approximate as an unpriceable disk, and only the storage case ever spoke.
    const note = (summary.excludesIdleStorage || summary.partial || idleMissing
      // "partial floor" implied the figure can only be LOW. It cannot: where a VM's data disks span tiers, pricing
      // them all at the representative tier can overstate as easily as understate (review CMR-07, 2026-08-30).
      ? "Billed lags ~2d. Idle = disk + IP (bills 24/7, not free); some boxes' disk/IP cost isn't available yet (not synced, a rate was unavailable, or their disks can't be priced from one tier), so idle is approximate and may be high or low."
      : 'Billed lags ~2d. Idle = disk + IP — these bill 24/7 even while a box sleeps (not free).') + estimateScope + billedNote
      + (leftManagement.size > 0 ? ` ${leftManagementWords(leftManagement.size, billedComparable)}` : '');
    return { mtdBilledUsd, mtdBilledIsEstimate, savedUsd: round(savedUsd), idlePerMonthUsd: round(idlePerMonthUsd), currency, note };
  }

  async summary(ctx: OrgContext): Promise<CostSummary> {
    return (await this.summaryWithRows(ctx)).summary;
  }

  /**
   * The summary AND the exact mirror rows it was computed from. Forecast and dashboard read creation windows and
   * quarantine marks from these SAME rows: a second read could see a replacement instance under the same row id and
   * divide the old instance's spend by the new one's minute-long life (codex 2026-11-14 round 6: a $3.8M forecast).
   */
  private async summaryWithRows(ctx: OrgContext): Promise<{ summary: CostSummary; rows: VmDoc[]; exact: Map<string, ExactComponents> }> {
    const window = monthWindow();
    const vms = (await this.vms.list(ctx)).sort((a, b) => a.name.localeCompare(b.name));
    const results = await Promise.all(vms.map((v) => this.computeForVm(ctx, v, window)));

    const currency = results.find((r) => r.raw !== null)?.view.currency ?? 'USD';
    let total = 0;
    let partial = false;
    for (const r of results) {
      if (r.incomplete) partial = true;
      if (r.raw === null) partial = true;
      else if (r.view.currency !== currency) partial = true;
      else total += r.raw;
    }
    const billed = await this.billedActuals(ctx);
    const summary: CostSummary = {
      total: round(total),
      currency,
      asOf: new Date(window.nowMs).toISOString(),
      partial,
      vms: results.map((r) => r.view),
      // disclose an undercount only on a GENUINE storage gap (unsynced, or a disk/IP that should price but didn't) —
      // NOT for a synced box that legitimately has no managed disk / confirmed-no-IP (codex: no false partial-floor).
      excludesIdleStorage: results.some((r) => r.storageIncomplete),
      leftManagementCount: vms.filter((v) => v.quarantinedAt).length,
      ...billed,
    };
    // Unrounded per-box components for the forecast: a box ten seconds old has sub-cent spend that rounds to $0, and a
    // pace extrapolated from a rounded $0 is no pace at all (codex 2026-11-14 round 7).
    return { summary, rows: vms, exact: new Map(results.map((r) => [r.view.vmId, r.exact])) };
  }

  /** Schedule-aware month-end forecast (a projection, not a bill — assumptions disclosed). */
  async forecast(ctx: OrgContext): Promise<CostForecast> {
    const { summary, rows: summaryRows, exact } = await this.summaryWithRows(ctx);
    /**
     * A PARTIAL BILLED SUM IS NOT AN AUTHORITATIVE BASIS (review, 2026-08-30) — the same correction the dashboard
     * headline needed, repeated here because this path made its own decision about the same number.
     */
    // The SAME instant the summary was costed at (codex 2026-11-14 round 8): a later "now" would put read latency into
    // every denominator and halve a seconds-old box's pace.
    const now = new Date(summary.asOf);
    /**
     * WHAT EACH BASIS ACTUALLY COVERS (same-model falsification S4/S7, 2026-09-22). Both were overstated before:
     *  · elapsed was `getUTCDate()`, so today counted as a whole day — at 01:00 on the 1st an hour of spend was
     *    spread over a full day and the month came out ~24× too small;
     *  · billed actuals lag ~2 days (DOMAIN §3), yet they were divided by every day so far — on the 3rd, one billed
     *    day was spread over three and the projection came out a third of the truth, under a "from billed" badge;
     *  · days-in-month was computed in the server's LOCAL zone, so a host east of UTC gave September 29 days.
     * Now: elapsed is fractional UTC days; the billed basis covers `elapsed − lag` days and is used only once that is
     * at least one whole day — before that the estimate is the better basis, and the assumptions say so.
     */
    const DAY_MS = 86_400_000;
    const BILLED_LAG_DAYS = 2; // DOMAIN §3 — Cost Management lags ~2 days
    /**
     * Billed becomes the basis only once it covers a WEEK (domain adversarial pass DA7, 2026-09-22). The lag is not a
     * clean 2 days: the month-to-date bill usually already holds part of the last day or two, so dividing it by
     * `elapsed − 2` inflates the pace — early in the month by up to ~2×, under a "from billed" badge. Over seven or
     * more covered days that error is at most ~1/7; before that the estimate is the better basis, and says so.
     */
    const MIN_BILLED_COVER_DAYS = 7;
    const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const monthEndMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const elapsedDays = (now.getTime() - monthStartMs) / DAY_MS;
    const billedCovers = elapsedDays - BILLED_LAG_DAYS;
    const billedReadable = billedIsComparable(summary);
    const billedUsable = billedReadable && billedCovers >= MIN_BILLED_COVER_DAYS;
    const spent = billedUsable ? (summary.billed as number) : summary.total;
    const elapsed = billedUsable ? billedCovers : elapsedDays;
    const vms = summaryRows; // the SAME rows the summary was costed from (see summaryWithRows)

    /**
     * COMPUTE IS COUNTED FORWARD (DA1), box by box, from where the basis stops to month end:
     *  - a box the worker WILL power (its account's gate is "on" — the ONE rule in capabilities/worker-power-gate) is
     *    counted by its intent: rate × the hours its override or schedule keeps it running, in its own zone;
     *  - a box whose power this product does not control (gate off / failing — F2) runs however people run it, so it
     *    continues at its OWN pace so far; counting its schedule would be counting a promise nobody keeps;
     *  - a quarantined box, a reservation not yet created and a box of unreadable priority are never started by the
     *    worker and are likewise at their own pace.
     * Rates in another currency than the basis count as unpriced (F7), never summed across currencies.
     */
    const ratedVms = new Map(summary.vms.map((v) => [v.vmId, v]));
    const gateOf = new Map((await this.accounts.list(ctx)).map((a) => [a._id, workerPowerGate(a, now)]));
    const orgTz = await this.orgScheduleTz(ctx);
    const holidays = parseHolidays();
    const cutMs = monthStartMs + elapsed * DAY_MS;
    let computeAhead = 0;
    let unpricedAhead = 0;
    let atOwnPace = 0;
    for (const v of vms) {
      if (v.azureId.startsWith('pending:')) continue; // not created yet — nothing ran, nothing is scheduled to
      const view = ratedVms.get(v._id);
      // Left management: costed up to when it was last seen (computeForVm), never continued forward.
      if (v.quarantinedAt) continue;
      const intentCounted = readPriority(v.priority) !== null && gateOf.get(v.accountId) === 'on';
      if (!intentCounted) {
        // Its own pace: month-to-date compute continued to month end (0 for a box that has not run).
        const ex = exact.get(v._id);
        const mtd = view && ex && ex.currency === summary.currency ? ex.compute : 0;
        // Its pace is month-to-date compute over the time it EXISTED (codex 2026-11-14): a box created on the 11th ran 72 h,
        // not 324 h, so dividing by the whole month so far understated its pace.
        const fromMs = existedFromMs(v, monthStartMs, now.getTime());
        const existedMs = Math.max(1, now.getTime() - fromMs);
        // ...and it continues from the later of the cut-off and its creation (codex round 4): never before it existed.
        if (mtd > 0) { computeAhead += (mtd / existedMs) * Math.max(0, monthEndMs - Math.max(cutMs, fromMs)); atOwnPace++; }
        continue;
      }
      const tags = (v.tagsJson ?? {}) as Record<string, string>;
      const aheadFromMs = Math.max(cutMs, existedFromMs(v, monthStartMs, now.getTime()));
      const hours = intendedRunningHours(tags, resolveScheduleTz(tags, orgTz, deploymentScheduleTz()), holidays, aheadFromMs, monthEndMs);
      const rate = view && view.currency === summary.currency ? view.ratePerHour : null;
      if (typeof rate === 'number') computeAhead += rate * hours;
      else if (hours > 0) unpricedAhead++;
    }
    /**
     * A box that left management stopped accruing when it was last seen (codex review 2026-11-14, F1). ALL of its
     * spend so far — compute, disk and IP — is spend that does not continue, so it is counted as "already spent"
     * beside compute instead of being extrapolated as this month's pace. On the billed basis only the part that falls
     * before the billed cut-off is inside `spent`: its observed window [month start, last seen] is taken pro rata
     * against the cut-off, which is the whole of it when it was last seen before the cut-off.
     */
    const goneById = new Map(vms.filter((v) => v.quarantinedAt).map((v) => [v._id, v]));
    const rowById = new Map(vms.map((v) => [v._id, v]));
    let ongoingCompute = 0;
    let ongoingStorage = 0;
    let storageAhead = 0;
    let goneSoFar = 0;
    let goneAfterCut = 0; // a gone box's observed spend between the billed cut-off and its last sighting: not in `spent` yet
    for (const view of summary.vms) {
      if (view.currency !== summary.currency) continue;
      const gone = goneById.get(view.vmId);
      if (!gone) {
        // Compute inside the basis window, per box from its creation (codex round 4): on the billed basis only the part of
        // its life before the cut-off — a box created after the cut-off has none of its compute in the billed figure.
        const compute = exact.get(view.vmId)?.compute ?? 0;
        const cRow = rowById.get(view.vmId);
        if (cRow) {
          const cFrom = existedFromMs(cRow, monthStartMs, now.getTime());
          ongoingCompute += billedUsable ? compute * Math.min(1, Math.max(0, cutMs - cFrom) / Math.max(1, now.getTime() - cFrom)) : compute;
        }
        // No mirror row in this read (it vanished between the two reads): the forward loop cannot continue it either, so
        // its compute stays in the generic month pace rather than being counted as spent and never continued (codex round 5).
        /**
         * Disk + IP of a box still managed continue at ITS OWN pace from when it existed (codex 2026-11-14, F5). Left to
         * the generic "rest continues at this month's pace", a box created on the 11th had three days of storage spread
         * over thirteen and projected a third of its real month-end. Counted here as known spend with a known pace; the
         * generic pace then covers only what the estimate cannot attribute to a box.
         */
        const storage = exact.get(view.vmId)?.storage ?? 0;
        const row = rowById.get(view.vmId);
        if (storage > 0 && row) {
          // Per box, from its own creation (codex round 3): the share of its storage inside the basis window is the part
          // of its life before the cut-off, and it continues from the later of the cut-off and its creation.
          const fromMs = existedFromMs(row, monthStartMs, now.getTime());
          const existedMs = Math.max(1, now.getTime() - fromMs);
          ongoingStorage += billedUsable ? storage * Math.min(1, Math.max(0, cutMs - fromMs) / existedMs) : storage;
          storageAhead += (storage / existedMs) * Math.max(0, monthEndMs - Math.max(cutMs, fromMs));
        }
        continue;
      }
      const ex = exact.get(view.vmId);
      const total = ex ? ex.compute + ex.storage : 0;
      if (!billedUsable) { goneSoFar += total; continue; }
      const untilMs = observedUntilMs(gone, now.getTime(), monthStartMs);
      const fromMs = existedFromMs(gone, monthStartMs, untilMs);
      const observedMs = untilMs - fromMs;
      const inBasis = observedMs > 0 ? total * Math.min(1, Math.max(0, cutMs - fromMs) / observedMs) : 0;
      goneSoFar += inBasis;
      goneAfterCut += total - inBasis; // observed, so it is added once — never continued (codex 2026-11-14 round 9)
    }
    // Compute inside the basis window: all of it on the estimate basis; on the billed basis the part before the cut-off,
    // taken pro rata (the running hours are known to "now", not to the cut-off — an approximation of the split only).
    const ongoingSoFar = ongoingCompute; // already the in-basis share, per box (above)
    const storageSoFar = ongoingStorage; // already the in-basis share, per box (above)
    const computeShare = spent > 0 ? Math.min(1, ongoingSoFar / spent) : 0; // compute of boxes still managed only
    // The gone spend is a FIXED amount: both projections (schedule-aware AND the naive pace shown beside it) run on the
    // rest and add it back unchanged, so neither carries a box that left management forward (codex round 3, F2).
    const goneFixed = Math.min(goneSoFar, spent);

    const ongoingForecast = scheduleAwareForecast({ spentSoFar: spent - goneFixed, elapsedDays: elapsed, daysInMonth, computeSoFar: ongoingSoFar + storageSoFar, computeAhead: computeAhead + storageAhead });
    const projectedTotal = round(ongoingForecast.projectedTotal + goneFixed + goneAfterCut);
    const naiveProjection = round(ongoingForecast.naiveProjection + goneFixed + goneAfterCut);
    // The SAME predicate the basis used, not a second one. Two places deciding "is billed usable?" differently is
    // how the forecast came to label a partial sum as billed while the dashboard did not.
    const usingBilled = billedUsable;
    const assumptions = [
      'boxes whose power this product controls run exactly when their schedule or override says — the figure can be off EITHER way: capacity, eviction and idle sleep keep a box down for less; a start made outside this product runs for more',
      'no rate change',
      `compute ≈ ${Math.round(computeShare * 100)}% of spend so far; disk and public IP continue at each box's own pace since it was created${usingBilled ? "; what the estimate does not measure or attribute to a box continues at this month's pace" : ''}`,
      usingBilled
        ? `from MTD billed, which lags ~${BILLED_LAG_DAYS} days — so over the ${elapsed.toFixed(1)} of ${daysInMonth} days it covers`
        : `from MTD estimate over ${elapsed.toFixed(1)} of ${daysInMonth} days`,
    ];
    if (usingBilled) assumptions.push('billed covers only the resources this product manages, not the whole subscription invoice');
    if (billedReadable && !billedUsable) assumptions.push(`billed data covers fewer than ${MIN_BILLED_COVER_DAYS} days this month (it lags ~${BILLED_LAG_DAYS} days, unevenly) — the projection uses our estimate`);
    if (goneById.size > 0) assumptions.push(leftManagementWords(goneById.size, usingBilled));
    if (atOwnPace > 0) assumptions.push(`${atOwnPace} box${atOwnPace === 1 ? '' : 'es'} whose power this product does not control (switched off, failing, or not managed) ${atOwnPace === 1 ? 'is' : 'are'} projected at ${atOwnPace === 1 ? 'its' : 'their'} own pace so far`);
    if (unpricedAhead > 0) assumptions.push(`${unpricedAhead} box${unpricedAhead === 1 ? ' has' : 'es have'} no known rate — their remaining running hours are not in the projection`);
    // "UNDERCOUNT-derived" claimed a direction the estimate does not have (review, 2026-08-30): a VM whose data
    // disks span tiers is priced from ONE representative tier, which can overstate as easily as understate.
    // `summary.partial` too, not only the storage reason — a compute rate we could not fetch makes the projection
    // just as approximate, and this repeated the exact omission CMR-H1 fixed on the snapshot (review, 2026-08-30).
    /**
     * WHAT THE ESTIMATE NEVER MEASURED, said out loud (DOMAIN §3, 2026-09-19).
     *
     * The estimate is compute + disk + public IP. Network egress and snapshots are not in it and never were —
     * DOMAIN §3 states that plainly and requires "any total built on these fields" to say so. This projection
     * IS such a total whenever it falls back to the estimate, and it said nothing: a reader could reasonably
     * take the number for the whole bill. It went unnoticed because nothing rendered the forecast at all.
     *
     * It is pushed HERE rather than written into the screen so every consumer carries it — the API caller and
     * the export as much as the UI. A disclosure that lives in one renderer is a disclosure the next consumer
     * silently drops (§1.4).
     */
    if (!usingBilled) assumptions.push('the estimate covers compute + disk + public IP — network egress and snapshots are NOT measured');
    if (!usingBilled && (summary.excludesIdleStorage || summary.partial)) assumptions.push("estimate can't price some boxes → an APPROXIMATE projection, possibly high or low");
    if (summary.billed != null && summary.billedPartial === true) assumptions.push('billed could not be read for every account — the projection uses our estimate instead');
    return {
      spentSoFar: round(spent),
      projectedTotal,
      naiveProjection,
      currency: usingBilled ? summary.billedCurrency : summary.currency,
      basis: usingBilled ? 'billed' : 'estimate',
      scheduleAware: true,
      assumptions,
      asOf: now.toISOString(),
    };
  }

  /** Sum the authoritative billed actuals across THIS org's accounts (own currency). */
  private async billedActuals(ctx: OrgContext): Promise<{
    billed: number | null;
    billedCurrency: string;
    billedPartial: boolean;
    billedReason: 'forbidden' | 'unauthorized' | 'unavailable' | null;
  }> {
    const accounts = await this.accounts.list(ctx);
    // PER-CONTEXT seam: the credential resolver is bound to THIS server-resolved ctx (IDOR defense) — never a
    // caller-supplied orgScopeId (§1.1.1).
    const cost = this.seams.forContext(ctx).cost;
    // pass each account's spotOrg nonce so the billed query is org-isolated in a shared subscription (codex) — and
    // so two same-org accounts on the same subscription (distinct nonces) sum DISJOINT resource sets, never double.
    // Through the seam this is `managedSliceMtd(ref, nonce)` — the Azure adapter forwards the nonce to the SAME
    // spotOrg-tag-scoped `monthToDate`, so the org-isolated managed slice is byte-identical to the direct call.
    const results = await Promise.all(
      accounts.map(async (a) => billedV1ToApi(await cost.managedSliceMtd(accountRefFromAccountDoc(ctx, a), a.spOrgNonce))),
    );
    const oks = results.flatMap((r) => (r.status === 'ok' ? [r] : []));
    const currency = oks.find((r) => r.actual > 0 && r.currency)?.currency ?? oks.find((r) => r.currency)?.currency ?? 'USD';
    let total = 0;
    let any = false;
    let partial = false;
    const anyForbidden = results.some((r) => r.status === 'forbidden');
    const anyUnauthorized = results.some((r) => r.status === 'unauthorized');
    const anyUnavailable = results.some((r) => r.status === 'unavailable');
    for (const r of oks) {
      any = true;
      if (r.actual !== 0 && r.currency && r.currency !== currency) partial = true;
      else total += r.actual;
    }
    if (anyForbidden || anyUnauthorized || anyUnavailable) partial = true;
    // dominance: forbidden (grantable) > unauthorized (rejected — not grantable) > unavailable (transient)
    const reason = anyForbidden ? 'forbidden' : anyUnauthorized ? 'unauthorized' : anyUnavailable ? 'unavailable' : null;
    return {
      billed: any ? round(total) : null,
      billedCurrency: currency,
      billedPartial: partial,
      billedReason: any ? (partial ? reason : null) : reason ?? 'unavailable',
    };
  }

  private async computeForVm(ctx: OrgContext, vm: VmDoc, window: { monthStartMs: number; nowMs: number }): Promise<{ raw: number | null; incomplete: boolean; storageIncomplete: boolean; view: VmCostEstimate; exact: ExactComponents }> {
    const { monthStartMs } = window;
    // A box that LEFT management (quarantined — most often deleted in Azure) keeps its last mirrored powerState, so
    // "running" here means "running when last seen", not "running now". Its window therefore ends at the last
    // observation; extending it to now charged deleted boxes for every hour since (2026-11-14: $16 shown, ~$0 billed).
    const nowMs = observedUntilMs(vm, window.nowMs, monthStartMs);
    // ...and it STARTS when the box was created, if that was this month: a box made on the 5th neither ran nor held a
    // disk on the 1st (disk-ay-basi-hatasi, 2026-11-14). Unknown creation time keeps the month start (over-, never under-).
    const fromMs = existedFromMs(vm, monthStartMs, nowMs);
    // power-event history from the org's audit log; 'deallocate' is a stop transition for running-hours
    const raw = await this.audit.powerEventsForVm(ctx, vm.azureId, monthStartMs);
    // Power history is keyed by ADDRESS, so a VM re-created at the same name inherits the previous instance's events. When
    // this instance's creation time is known, events before it belong to another machine and are dropped (codex 2026-11-14:
    // an old "stop" made a re-created running box read 0 h). Unknown creation keeps the whole history, as before. The cut
    // allows CREATION_CLOCK_SKEW_MS of slack: the app's audit clock and Azure's are different clocks, and a start stamped a
    // few ms before `timeCreated` belongs to THIS instance (codex round 2, F4).
    const createdMs = vm.cloudCreatedAt == null ? NaN : new Date(vm.cloudCreatedAt).getTime();
    const events: PowerEvent[] = raw
      .filter((e) => {
        if (!Number.isFinite(createdMs)) return true;
        const t = new Date(e.createdAt).getTime();
        // Only a START may sit inside the slack: the new instance cannot have been stopped before it existed, but a stop
        // of the OLD instance moments before the re-create would otherwise read the new box as stopped for its whole life
        // (codex round 3, F2).
        return t >= createdMs || (e.action === 'start' && t >= createdMs - CREATION_CLOCK_SKEW_MS);
      })
      .map((e) => ({ action: e.action === 'deallocate' ? 'stop' : e.action, createdAt: e.createdAt }));
    const hours = runningHours(events, vm.powerState === 'running', fromMs, nowMs);
    const kind = pricingKind(vm.priority); // unreadable → no rate, never a guessed on-demand one (2026-09-19)
    const rate = kind === null ? null : await this.rates.getHourlyRate(vm.size, vm.region, kind);
    const compute = rate ? rate.rate * hours : null;

    // disk + public IP bill 24/7 (even while deallocated) → prorate by ELAPSED month-to-date, NOT running hours.
    // Populated by the cost-snapshot storage-sync; when not yet synced (osDiskSku null) we DISCLOSE the omission
    // (storageSynced=false → excludesIdleStorage) rather than imply $0=free (DOMAIN §3). Mirrors single-tenant.
    const start = new Date(monthStartMs);
    const monthMs = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1) - monthStartMs;
    const elapsedMs = Math.max(0, nowMs - fromMs); // the part of the month the box existed (and was observed)
    const elapsedHours = elapsedMs / 3_600_000;
    const storageSynced = vm.storageSyncedAt != null; // codex: the synced FLAG, not osDiskSku (ephemeral OS → null)
    let disk: number | null = null;
    let ip: number | null = null;
    let currency = rate?.currency ?? null;
    // A disk that SHOULD price (it has a tier and a size) but did not. Skipping it while another disk priced left a
    // complete-looking figure for the OS disk alone (LIVE-F3 review, 2026-10-23): `disk === null` below only fires when
    // EVERY disk failed. Premium SSD v2 and Ultra are now unknown by design, so this is the common way it happens.
    let diskMissing = false;
    if (storageSynced) {
      const monthFrac = monthMs > 0 ? elapsedMs / monthMs : 0; // prorate the monthly disk rate by the elapsed fraction
      let diskAccum: number | null = null;
      const addDisk = async (sku: string | null | undefined, giB: number | null | undefined) => {
        // No managed disk here → nothing to price; a disk we know exists but cannot price → a gap, never skipped
        // (LIVE-F3 round 2, R2-01: an OS disk with a SKU and no size used to vanish beside a priced data disk).
        const figure = diskFigure(sku, giB);
        if (figure === 'none') return;
        if (figure === 'unpriceable') { diskMissing = true; return; }
        const r = await this.rates.getDiskMonthly(sku!, giB!, vm.region);
        if (r && (currency === null || r.currency === currency)) {
          diskAccum = (diskAccum ?? 0) + r.rate * monthFrac;
          currency ??= r.currency;
        } else {
          diskMissing = true; // no price, or a price in another currency: either way this disk is not in the figure
        }
      };
      await addDisk(vm.osDiskSku, vm.osDiskGiB); // OS disk at its own SKU (null/ephemeral → skipped)
      await addDisk(vm.dataDiskSku, vm.dataDiskGiB); // data disks at their own SKU → priced even with an ephemeral OS
      disk = diskAccum;
      if (vm.hasStaticIp === true) {
        const ipRate = await this.rates.getPublicIpHourly(vm.region); // IP cost is independent of any disk SKU
        if (ipRate && (currency === null || ipRate.currency === currency)) {
          ip = ipRate.rate * elapsedHours;
          currency ??= ipRate.currency;
        }
      } else if (vm.hasStaticIp === false) {
        ip = 0; // synced + confirmed no static IP → genuinely $0 (not "unknown")
      }
    }
    currency ??= 'USD';

    const parts = [compute, disk, ip].filter((c): c is number => c !== null);
    const live = parts.length ? parts.reduce((a, b) => a + b, 0) : null;
    const known = [compute, disk, ip].map((c, i) => (c !== null ? ['compute', 'disk', 'ip'][i] : null)).filter(Boolean);
    const basis = storageSynced
      ? known.join('+') || 'none'
      : 'compute only (excludes disk/IP — these still bill while stopped; see billed for all-in)';
    // a component that SHOULD be priced but came back null → incomplete. A synced VM with NO managed disk (ephemeral
    // OS + no data disks) legitimately has disk === null — that is not "incomplete". IP is incomplete only when there
    // IS (or maybe is) an IP we couldn't price.
    // From the shared rule, not a second local test of the SKU (LIVE-F3 round 3, R3-02): a whitespace SKU with no size
    // is "no disk" to `diskFigure` and must be "no disk" here too, or the two disagree about the same record.
    const hasManagedDisk = diskFigure(vm.osDiskSku, vm.osDiskGiB) !== 'none' || diskFigure(vm.dataDiskSku, vm.dataDiskGiB) !== 'none';
    // STORAGE-specific gap (drives excludesIdleStorage): a disk/IP that SHOULD price came back null, OR the VM isn't
    // storage-synced at all. A synced ephemeral-OS VM with no managed disk + confirmed-no-IP is NOT a storage gap.
    /**
     * ...AND a data-disk figure the markers say is untrustworthy (review, 2026-08-30). `syncStorage` writes
     * `dataDiskMixedSku` / `dataDiskTierUnknown` / `dataDiskSizeUnknown`, and this consumer ignored all three, so a
     * mixed-tier or partly-unreadable VM still produced a complete-looking spend figure. A representative tier that
     * cannot speak for the set is a gap in the same sense as a price we could not fetch.
     */
    const storageIncomplete = !storageSynced
      || (hasManagedDisk && disk === null)
      || diskMissing
      || dataDiskFigureUntrustworthy(vm) // the ONE shared rule, not a fourth local copy of it
      || (vm.hasStaticIp !== false && ip === null);
    const incomplete = compute === null || (storageSynced && storageIncomplete);
    return {
      exact: { compute: compute ?? 0, storage: (disk ?? 0) + (ip ?? 0), currency },
      raw: live,
      incomplete,
      storageIncomplete,
      view: {
        vmId: vm._id,
        name: vm.name,
        runningHours: round(hours),
        ratePerHour: rate?.rate ?? null,
        computeEstimate: compute !== null ? round(compute) : null,
        diskEstimate: disk !== null ? round(disk) : null,
        ipEstimate: ip !== null ? round(ip) : null,
        liveEstimate: live !== null ? round(live) : null,
        currency,
        basis,
        storageSynced,
        // Carried on the VIEW, not just computed beside it (review CMR-05, 2026-08-30). The single-VM endpoint
        // returns `.view` alone, so a marker that lived outside it was discarded before the caller ever saw it.
        storageIncomplete,
        ...(vm.quarantinedAt ? { leftManagementAt: new Date(nowMs).toISOString() } : {}),
      },
    };
  }

  /**
   * M15 (BEYOND-SPOT wave C3) — per-size SPOT + ON-DEMAND hourly price + 24/7 monthly for a region, from the public
   * Retail Prices API (PAYG list, COMPUTE-ONLY). Non-spot-capable sizes get spotHourly=null by construction. Every
   * rate is null-not-$0 when unknown (DOMAIN cost honesty). Cheap: RetailPricesService caches per (sku,region,priority).
   */
  async sizePrices(region: string): Promise<SizePriceListV1> {
    // PRIMARY: the region-BULK Retail price map (covers the whole live catalog, ~1000s, not just SIZE_CATALOG ~18).
    // NON-BLOCKING — used only if already cached; the first call returns the fast fallback below and warms the bulk in
    // the background, so this request NEVER stalls the UI on the paginated fetch (the create-screen hang fix).
    const bulk = this.rates.regionVmRatesCached(region);
    if (bulk && bulk.size > 0) {
      const sizes = [...bulk.entries()].map(([size, r]) => ({
        size, region, currency: r.currency,
        spotHourly: r.spot, onDemandHourly: r.ondemand, onDemandMonthly247: monthly247(r.ondemand),
        basis: 'payg-list-compute-only' as const,
      }));
      return { v: 1, region, sizes, disclosure: SIZE_PRICE_DISCLOSURE };
    }
    // FALLBACK (bulk unavailable/empty): the curated SIZE_CATALOG, priced per-SKU — never leaves the list unpriced.
    const sizes = await Promise.all(
      SIZE_CATALOG.map(async (entry) => {
        const [spot, ondemand] = await Promise.all([
          entry.spotCapable ? this.rates.getHourlyRate(entry.size, region, 'spot') : Promise.resolve(null),
          this.rates.getHourlyRate(entry.size, region, 'ondemand'),
        ]);
        const onDemandHourly = ondemand?.rate ?? null;
        return {
          size: entry.size, region, currency: ondemand?.currency ?? spot?.currency ?? null,
          spotHourly: spot?.rate ?? null, onDemandHourly, onDemandMonthly247: monthly247(onDemandHourly),
          basis: 'payg-list-compute-only' as const,
        };
      }),
    );
    return { v: 1, region, sizes, disclosure: SIZE_PRICE_DISCLOSURE };
  }

  /**
   * M16 — price for ONE selected size (the live catalog shows specs for hundreds; the price is fetched only on
   * selection). spot + on-demand + 24/7 monthly, each null-not-$0 when unknown. `spotCapable` here is best-effort
   * (a spot rate was found); the UI's authoritative spot-eligibility comes from the SKU catalog (LowPriorityCapable).
   */
  async sizePriceOne(region: string, size: string): Promise<SelectedSizePriceV1> {
    const [spot, ondemand] = await Promise.all([
      this.rates.getHourlyRate(size, region, 'spot'),
      this.rates.getHourlyRate(size, region, 'ondemand'),
    ]);
    const onDemandHourly = ondemand?.rate ?? null;
    return {
      size,
      region,
      currency: ondemand?.currency ?? spot?.currency ?? null,
      spotHourly: spot?.rate ?? null,
      onDemandHourly,
      onDemandMonthly247: monthly247(onDemandHourly),
      spotCapable: spot?.rate != null,
      basis: 'payg-list-compute-only',
    };
  }
}

/**
 * The end of the window a box's month-to-date cost may cover. A managed box: now. A box that left management
 * (`quarantinedAt` set): the last time the worker observed it (`lastSeenAt`, else the quarantine stamp), never later
 * than now and never before the month start — so a box last seen in an earlier month costs nothing this month.
 */
/**
 * The start of the window a box's month-to-date cost may cover: its cloud creation time when that falls inside this
 * month, else the month start. Never after `untilMs` (a window cannot be negative). An unreadable or absent creation
 * time keeps the month start — the estimate may then be high, never silently low.
 */
/** A box's month-to-date cost components BEFORE rounding (forecast input only; responses carry the rounded view). */
type ExactComponents = { compute: number; storage: number; currency: string };

/** Slack between the app's audit clock and the cloud's creation stamp (see computeForVm). */
export const CREATION_CLOCK_SKEW_MS = 5 * 60_000;

export function existedFromMs(vm: { cloudCreatedAt?: Date | string | null }, monthStartMs: number, untilMs: number): number {
  const ms = vm.cloudCreatedAt == null ? NaN : new Date(vm.cloudCreatedAt).getTime();
  if (!Number.isFinite(ms)) return monthStartMs;
  return Math.min(untilMs, Math.max(monthStartMs, ms));
}

export function observedUntilMs(vm: { quarantinedAt?: Date | string | null; lastSeenAt?: Date | string | null }, nowMs: number, monthStartMs: number): number {
  if (!vm.quarantinedAt) return nowMs;
  const toMs = (d: Date | string | null | undefined) => (d == null ? NaN : new Date(d).getTime());
  let ms = toMs(vm.lastSeenAt);
  if (!Number.isFinite(ms)) ms = toMs(vm.quarantinedAt); // an unreadable lastSeenAt falls back to the quarantine stamp
  if (!Number.isFinite(ms)) return monthStartMs; // neither readable: claim no observed time, not all of it
  return Math.max(monthStartMs, Math.min(nowMs, ms));
}

/**
 * The disclosure every figure carries when it excludes boxes that left management. "Left management" covers a
 * deleted box, a box whose management tag was removed or changed, and a box this credential could no longer read —
 * the last two may still bill in Azure, so the figure must say it stops at what was observed (codex F2, 2026-11-14).
 */
export function leftManagementWords(n: number, billedBasis = false): string {
  const head = `${n} box${n === 1 ? '' : 'es'} left management (deleted, untagged, or no longer readable) — our estimate counts ${n === 1 ? 'it' : 'them'} only until last seen`;
  // On the billed basis the account's billed total CAN contain such charges and cannot attribute them per box, so the
  // unattributed remainder continues at the observed pace — saying "not in this figure" there would be false (codex R4-F1).
  return billedBasis
    ? `${head}; billed charges cannot be split per box, so any they still incur stay in the billed total and its pace.`
    : `${head}; anything ${n === 1 ? 'it' : 'they'} may still bill in Azure is not in this figure.`;
}
