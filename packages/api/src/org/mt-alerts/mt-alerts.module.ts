import { Controller, Get, Injectable, Logger, Module, OnApplicationBootstrap, OnModuleDestroy, UseGuards } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import type { Alert, AlertsView } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgService } from '../org.service';
import { OrgModule } from '../org.module';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAccountsService } from '../mt-accounts/mt-accounts.service';
import { MtAccountsModule } from '../mt-accounts/mt-accounts.module';
import { isCapacityBlocked, isQuotaBlocked } from '../../spot/spot-block';
import { isStartPending } from '../../reconcile-shared/pending-start';
import { evaluateAlerts, type AlertBudgetState, type AlertInputs } from '../../alerting/alerts.rules';
import { MtReconcileModule } from '../mt-reconcile/mt-reconcile.module';
import { MtReconcileService } from '../mt-reconcile/mt-reconcile.service';
import { MtBudgetModule } from '../mt-budget/mt-budget.module';
import { MtBudgetService } from '../mt-budget/mt-budget.service';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

// A per-org budget row reduced to just what the alert aggregation needs: its target, spend, threshold, currency,
// a comparable flag (only a billed, same-currency, complete figure yields a trustworthy over/under), and a human
// label for the worst-scope detail. Both the global "all" budget and the per-project/tag rows normalize to this.
interface OrgBudgetRow {
  label: string;
  target: number;
  spent: number;
  thresholdPct: number;
  currency: string;
  comparable: boolean;
}

/**
 * The org-scoped twin of the single-tenant proactive AlertsBanner (packages/api/src/alerts/*). It DERIVES the
 * SaaS shell's cross-page alert banner live from the caller org's OWN ground state — no stored alert history, no
 * Azure call. It REUSES the pure rule engine `evaluateAlerts` (packages/api/src/alerting/alerts.rules.ts) verbatim,
 * so the multi-tenant banner cannot diverge from the single-tenant policy (which verdict → which severity lives in
 * ONE place). It also reuses the SAME upstream verdicts the rest of the app uses:
 *   - the shared spot-block helpers `isCapacityBlocked`/`isQuotaBlocked` — the SAME source of truth as the VM cards
 *     and the eviction feed, so the banner can never disagree with them (review B1). Categories stay DISTINCT
 *     (spot gate): eviction ≠ capacity ≠ quota ≠ budget ≠ worker-stalled;
 *   - the per-org reconcile-liveness (`MtReconcileService.getOrgStatus`) — the loop is system-wide, so if it stalls
 *     it stalls for every org, but we NEVER alert `stalled` before it has `anchored` (anchored=false ⇒ "unknown",
 *     never a false-positive on a fresh boot);
 *   - the org budget model (`MtBudgetService`) — the mt budget is PER-SCOPE (a global "all" row plus per-project /
 *     per-tag rows). We aggregate the org's COMPARABLE rows ONLY into ONE `AlertBudgetState`; the per-project/tag
 *     rows are estimate-basis (comparable=false) so they never trip a false alert (cost-honesty, DOMAIN §55).
 *     Only a billed, same-currency, complete figure (today: the global "all" row) can be comparable and alert.
 */
@Injectable()
export class MtAlertsService {
  private readonly logger = new Logger(MtAlertsService.name);

  constructor(
    private readonly vms: MongoVmsRepo,
    private readonly reconcile: MtReconcileService,
    private readonly budget: MtBudgetService,
    private readonly accounts: MtAccountsService,
  ) {}

  /**
   * Per-account cost-access alerts (PERMISSIONS-AT-CONNECT §4): a DURABLE billed-cost failure means spend is
   * UNTRACKED (overpayment risk) — one warning row per cost-blocked account, stable id `cost-access:<accountId>`
   * (dedup across polls), SUPPRESSED by the owner's unauthorized acknowledgment (the classifier already returns
   * a non-cost-blocked status then). Best-effort: an accounts read failure never suppresses the VM/worker alerts.
   */
  private async costAccessAlerts(ctx: OrgContext): Promise<Alert[]> {
    try {
      return (await this.accounts.list(ctx))
        .filter((a) => a.health.status === 'cost-blocked')
        .map((a) => ({
          id: `cost-access:${a.id}`,
          severity: 'warning' as const,
          category: 'cost-access' as const,
          title: `Cost untracked — ${a.name}`,
          detail: a.health.detail,
        }));
    } catch (e) {
      this.logger.warn(`cost-access alerts read failed (org=${ctx.orgId}): ${String(e)}`);
      return [];
    }
  }

  async current(ctx: OrgContext): Promise<AlertsView> {
    const [vmRows, budget] = await Promise.all([
      this.vms.list(ctx),
      // budget is BEST-EFFORT (§3.4): a cost/budget read failure must NEVER suppress the VM/worker alerts. On any
      // failure we log and return budget:null (the rules then emit no budget alert), so the operational signals survive.
      this.orgBudgetState(ctx).catch((e) => {
        this.logger.warn(`budget read for alerts failed (org=${ctx.orgId}): ${String(e)}`);
        return null;
      }),
    ]);
    // The reconcile loop is system-wide; getOrgStatus returns anchored=false before the first pass / boot anchor.
    // NEVER alert stalled before the worker anchored — an unanchored worker is "unknown", not "stalled" (no false-positive).
    const live = this.reconcile.getOrgStatus(ctx.orgId);

    const input: AlertInputs = {
      budget,
      // EXCLUDE quarantined VMs (the mt-saas-feed lesson): a VM that left the org's live managed set must not carry
      // its stale failure into a proactive alert. Map each remaining VM through the SHARED spot-block verdicts.
      vms: vmRows
        .filter((v) => !v.quarantinedAt)
        .map((v) => {
          // a start Azure accepted that has not come up yet: the class on the row is a PRIOR failure, not a live block
          const lastStartError = isStartPending(v) ? null : (v.lastStartError ?? null);
          return {
            id: v._id,
            name: v.name,
            capacityBlocked: isCapacityBlocked({ priority: v.priority, spotStartFailures: v.spotStartFailures ?? 0, lastStartError }),
            quotaBlocked: isQuotaBlocked({ priority: v.priority, spotStartFailures: v.spotStartFailures ?? 0, lastStartError }),
            evicted: v.evictedAt != null, // open Azure preemption (cleared when the worker sees it running again)
          };
        }),
      worker: live.anchored ? { stalled: live.stalled } : null,
    };

    return {
      asOf: new Date().toISOString(),
      alerts: [...evaluateAlerts(input), ...(await this.costAccessAlerts(ctx))],
      notCovered: [
        'Alerts are derived live from current org state — no stored alert history.',
        'External delivery (email/webhook) is mocked/deferred — in-app only.',
      ],
    };
  }

  /**
   * The org's budget CROSSING verdict (over / near / neither) — the SAME comparable-only aggregation the live
   * banner uses, exposed so the proactive push worker (MtBudgetAlertService) can never disagree with the on-view
   * banner (§3.6 one source of truth). null = comparable-under OR nothing comparable (no false alert).
   */
  budgetVerdict(ctx: OrgContext): Promise<AlertBudgetState | null> {
    return this.orgBudgetState(ctx);
  }

  /**
   * Aggregate the org's COMPARABLE budget rows into ONE `AlertBudgetState`, or null if none is comparable/over/near.
   * over = ANY comparable row where spent > target; nearLimit = ANY comparable row at/over its threshold and NOT over;
   * detail names the WORST scope + amounts + currency. NON-comparable rows (estimate / cross-currency) are EXCLUDED —
   * we never alert on a non-comparable basis (cost-honesty). The per-project/tag rows are always estimate-basis today,
   * so in practice only the global "all" row (billed, same-currency, complete) can be comparable — but the aggregation
   * is written over the full row set so it stays correct if a scoped row ever becomes billed-comparable.
   */
  private async orgBudgetState(ctx: OrgContext): Promise<AlertBudgetState | null> {
    const rows = await this.gatherBudgetRows(ctx);
    const comparable = rows.filter((r) => r.comparable && r.target > 0);
    if (comparable.length === 0) return null;

    // over/near use the EXACT boundary semantics of the pure rule engine + BudgetView (over = spent > target;
    // near = NOT over AND at/over the threshold) so a row exactly AT target maps to near (warning), never silent.
    const over = comparable.filter((r) => r.spent > r.target);
    const near = comparable.filter((r) => r.spent <= r.target && r.spent >= (r.target * r.thresholdPct) / 100);

    // Worst = the largest overrun if any row is over, else the closest-to-limit near row. If neither, no alert.
    if (over.length > 0) {
      const worst = over.reduce((a, b) => (b.spent - b.target > a.spent - a.target ? b : a));
      return { over: true, nearLimit: false, detail: this.detailFor(worst) };
    }
    if (near.length > 0) {
      const worst = near.reduce((a, b) => (b.spent / b.target > a.spent / a.target ? b : a));
      return { over: false, nearLimit: true, detail: this.detailFor(worst) };
    }
    return null;
  }

  /** Presentation for the worst comparable budget row — names the scope, the amounts, and the currency. */
  private detailFor(r: OrgBudgetRow): string {
    const scope = r.label && r.label !== 'all' ? `${r.label}: ` : '';
    return `${scope}spend is ${r.spent} of the ${r.target} ${r.currency} target.`;
  }

  /** Normalize the mt budget model (global "all" + per-project rows) into a single comparable-aware row list. */
  private async gatherBudgetRows(ctx: OrgContext): Promise<OrgBudgetRow[]> {
    const rows: OrgBudgetRow[] = [];
    // The global budget carries the ONE billed, same-currency, complete verdict (comparable may be true). It is the
    // ONLY comparable row today, so it is REQUIRED — a failure here legitimately fails the verdict.
    const global = await this.budget.get(ctx);
    rows.push({ label: 'all', target: global.target, spent: global.spent, thresholdPct: global.thresholdPct, currency: global.currency, comparable: global.comparable });
    // Per-project rows — always estimate-basis (comparable=false), so filtered out of the alert, but included so the
    // aggregation is over the FULL row set (future-proof if a scoped row ever becomes billed-comparable). They are
    // ADDITIVE and never comparable today, so their read is BEST-EFFORT: a project-read failure must NOT suppress a
    // valid GLOBAL over/near alert (codex review — a comparable global verdict is independently authoritative).
    try {
      const projects = await this.budget.getProjects(ctx);
      for (const b of projects.budgets) {
        rows.push({ label: b.label, target: b.target, spent: b.spent, thresholdPct: b.thresholdPct ?? 80, currency: b.currency, comparable: b.comparable ?? false });
      }
    } catch (e) {
      this.logger.warn(`project budget rows unavailable for org=${ctx.orgId} (global verdict still authoritative): ${String(e)}`);
    }
    return rows;
  }
}

const BUDGET_ALERT_INTERVAL_NAME = 'mt-budget-alert-loop';
const BUDGET_ALERT_DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // billed actuals lag ~2d — a finer cadence buys nothing
// Re-notify at most ~once/day while an org stays over/near, so a persistently-over org is REMINDED (not silenced)
// but never spammed every pass. Slightly under a full day so a daily-cadence run can't skip a day's reminder.
const BUDGET_ALERT_COOLDOWN_MS = 20 * 60 * 60 * 1000;

/**
 * Proactive BUDGET-THRESHOLD push (the notification the on-view banner could not give). `MtAlertsService.current`
 * only shows an over/near verdict WHEN a user opens a page; this worker turns the SAME verdict into a durable
 * notification-center event by writing an audit row on a crossing, which `MtSaasFeedService.notifications` then
 * surfaces as kind:'budget' — exactly like eviction/capacity are pushed.
 *
 * Invariants:
 *  - Reuses `MtAlertsService.budgetVerdict` (the comparable-only aggregation), so the push can NEVER disagree with
 *    the banner (§3.6 one source of truth) and never fires on a non-comparable/estimate basis (cost-honesty).
 *  - STRICTLY READ-ONLY toward Azure — reads the budget verdict, writes only the org's OWN audit row (mirrors the
 *    reconcile/cost-snapshot read-only invariant). Never touches a VM/tag.
 *  - Dedup is a per-level cooldown window: an org already alerted for THIS level within the window is skipped, so
 *    the first crossing pushes once and a still-over org is reminded ~daily. One org's failure never aborts others.
 *    The check-then-append is NOT atomic (parity with the documented `MongoAuditRepo.lastByActionForVm` quota
 *    cooldown) — but this worker is a SINGLE background writer with a non-overlapping `running` guard, so the only
 *    residual race is two API replicas both firing the boot pass at once; the worst case is a duplicate
 *    notification (benign, self-healing once one row lands), never a wrong-tenant or integrity fault. A
 *    multi-replica deployment that wants exactly-once would add an atomic cooldown lease (deferred, not needed for
 *    the single-instance self-hosted target).
 *  - Co-located with MtAlertsService in this module file, matching the repo convention (MtAlertsService,
 *    MtSaasFeedService also live in their .module.ts). This side-steps a value-import cycle the naive split would
 *    create (worker imports the module for the service; module imports the worker to provide it). Extracting BOTH
 *    services to their own service files would also avoid the cycle — co-location is the lower-churn choice here.
 */
@Injectable()
export class MtBudgetAlertService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MtBudgetAlertService.name);
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly orgs: OrgService,
    private readonly alerts: MtAlertsService,
    private readonly audit: MongoAuditRepo,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    // Never auto-run in tests (a background write mid-test would flake assertions — parity with cost-snapshot).
    if (process.env.MT_BUDGET_ALERT_DISABLED === '1' || process.env.NODE_ENV === 'test') return;
    if (this.scheduler.doesExist('interval', BUDGET_ALERT_INTERVAL_NAME)) return; // guard a double bootstrap
    const ms = envNumber('MT_BUDGET_ALERT_INTERVAL_MS', BUDGET_ALERT_DEFAULT_INTERVAL_MS, { min: 60_000 }); // the shared validity rule (common/env-number)
    const handle = setInterval(() => void this.runOnce(), ms);
    this.scheduler.addInterval(BUDGET_ALERT_INTERVAL_NAME, handle);
    setTimeout(() => void this.runOnce(), 90_000).unref?.(); // STAGGERED boot catch-up — avoid a boot Azure thundering-herd (Cost Mgmt 429) with the other cost workers
    /**
     * SAY SO AT BOOT. Every other background worker in this api announces itself, and this one did not — so the
     * only way to find out whether proactive budget alerting was running was to read the source and reason about
     * the env flags. That is a diagnosability gap, not a cosmetic one (§3.7): "no budget notification arrived" and
     * "the notifier never started" look identical from outside, and an operator would reasonably conclude the
     * former. It is also how a disabled-by-env deployment stays disabled unnoticed.
     */
    this.logger.log(
      `Budget-threshold alerting started (every ${ms}ms; re-notifies an org at most ~once/day while it stays over or near its threshold)`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', BUDGET_ALERT_INTERVAL_NAME)) this.scheduler.deleteInterval(BUDGET_ALERT_INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One pass over every active org — a per-org budget-crossing check. Non-overlapping; per-org failures isolated. */
  async runOnce(): Promise<void> {
    if (this.running) return;
    const end = this.inFlight.begin();
    if (!end) return; // shutting down: start no new pass
    this.running = true;
    try {
      const orgIds = await this.orgs.listActiveOrgIds();
      for (const orgId of orgIds) {
        try {
          await this.alertOnce(this.budgetWorkerContext(orgId));
        } catch (err) {
          // a budget/cost read can fail transiently (Azure throttling) — log the category, never abort other orgs
          this.logger.warn(`MT budget alert failed for org ${orgId}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      this.logger.error(`MT budget alert pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
      end();
    }
  }

  /**
   * Evaluate ONE org's budget crossing and PUSH one audit row on a fresh crossing to near/over. A `null` verdict
   * (comparable-under OR nothing comparable) pushes nothing — never a false alert. Dedup: if the SAME level was
   * already pushed within the cooldown window, suppress (crossing edge + a bounded daily reminder).
   */
  async alertOnce(ctx: OrgContext): Promise<void> {
    const verdict = await this.alerts.budgetVerdict(ctx);
    const action = verdict?.over ? 'budget-over' : verdict?.nearLimit ? 'budget-near' : null;
    if (!action || !verdict) return;
    const since = new Date(this.nowMs() - BUDGET_ALERT_COOLDOWN_MS);
    const recent = await this.audit.listByActionsSince(ctx, [action], since);
    if (recent.length > 0) return; // already alerted for this level within the cooldown → suppress
    await this.audit.append(ctx, { actorUserId: 'system:budget-alert', action, detail: verdict.detail });
  }

  /** Seam for a deterministic clock in tests. */
  private nowMs(): number {
    return Date.now();
  }

  /** A worker (non-request) org context — same shape the reconcile/cost-snapshot workers use. */
  private budgetWorkerContext(orgId: string): OrgContext {
    return { userId: 'system:budget-alert', orgId, role: 'system:budget-alert', subtreeIds: [orgId] };
  }
}

@Controller('mt')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtAlertsController {
  constructor(private readonly alerts: MtAlertsService) {}

  /** Proactive alert banner — ANY org member (like /mt/eviction): the org reading its OWN operational state. */
  @Get('alerts')
  current(@CurrentOrg() ctx: OrgContext): Promise<AlertsView> {
    return this.alerts.current(ctx);
  }
}

@Module({
  // MtReconcileModule EXPORTS MtReconcileService (per-org liveness); MtBudgetModule EXPORTS MtBudgetService (the org
  // budget model). Both are IMPORTED (not re-provided) so they resolve inside their own module — re-providing them
  // here would re-instantiate them without their private deps (the DI lesson: every ctor param must be a real,
  // resolvable provider). MongoVmsRepo is a plain OrgStore-scoped repo → provided locally (OrgModule supplies OrgStore).
  imports: [OrgModule, MtReconcileModule, MtBudgetModule, MtAccountsModule],
  controllers: [MtAlertsController],
  // MtBudgetAlertService is the proactive budget-threshold push worker; MongoAuditRepo is its (org-scoped) writer
  // (OrgModule supplies OrgStore). It reuses MtAlertsService's verdict — same module, so no value-import cycle.
  providers: [MtAlertsService, MtBudgetAlertService, MongoVmsRepo, MongoAuditRepo],
})
export class MtAlertsModule {}
