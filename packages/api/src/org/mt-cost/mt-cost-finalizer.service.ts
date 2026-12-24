import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { OrgService } from '../org.service';
import type { OrgContext } from '../org.service';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoCostRepo } from '../repos/cost.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { CostManagementService } from '../../pricing/cost-management.service';
import { safeAzureMessage } from '../../azure/azure-error';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

/** MongoDB duplicate-key (E11000) — the partial-unique finalized-row index rejecting a concurrent second writer. */
function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err != null && (err as { code?: number }).code === 11000;
}

/** Two SORTED string arrays hold the same elements. */
/** Map a billed-read status onto the reason enum — never collapsing three different operator actions into one. */
function reasonFromBilledStatus(status: string): string {
  if (status === 'forbidden') return 'forbidden';
  if (status === 'unauthorized') return 'unauthorized';
  if (status === 'capability-skipped') return 'capability-skipped';
  return 'provider-unavailable';
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const INTERVAL_NAME = 'mt-cost-finalizer-loop';
const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily — a closed month is finalized once, then never re-read
// Cost Management billed actuals lag ~8–48h. Wait a safe margin past month-end before trusting a month's TRUE final
// total, so the finalized number is not itself an under-report of the last lag day.
const LAG_DAYS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * True when `monthKey` ("YYYY-MM") is a CLOSED month that is past the Cost-Management lag as of `nowMs` — i.e. we can
 * now trust its TRUE final total. Pure + UTC (DST-immune). The current/future month's end is in the future, so it is
 * never eligible. `Date.UTC(y, m, 0, …)` is the last instant of month `m` (1-indexed) — the 0-day-of-next-month idiom.
 */
export function isMonthClosedPastLag(monthKey: string, nowMs: number, lagDays = LAG_DAYS): boolean {
  if (!MONTH_KEY_RE.test(monthKey)) return false; // reject malformed / out-of-range (e.g. 2026-13) keys
  const [y, m] = monthKey.split('-').map(Number);
  const monthEnd = Date.UTC(y, m, 0, 23, 59, 59, 999);
  return nowMs >= monthEnd + lagDays * DAY_MS;
}

/**
 * Closed-month cost FINALIZER (the tracked follow-on the CostHistory `note` names). The 6h snapshot worker records a
 * month's billed as its LAST month-to-date figure, so a just-closed month under-reports its final 1–2 Cost-Management
 * lag days. This daily worker, once a closed month is past that lag, re-reads its TRUE final billed via a
 * Custom-timeframe Cost Management query (`CostManagementService.billedForMonth` — a HYBRID direct-Azure read, like
 * the storage/network legs; the seam only exposes MonthToDate) and writes a `finalized` account-rollup row. `history()`
 * then shows the accurate closed-month total and drops the under-report disclosure for that month.
 *
 * Invariants:
 *  - STRICTLY READ-ONLY toward Azure — reads Cost Management, writes only the org's OWN cost rollup (mirrors the
 *    snapshot/reconcile read-only invariant). Never touches a VM/tag.
 *  - IDEMPOTENT — a month is finalized at most once: the `hasFinalizedForMonth` gate PLUS a partial-unique index on
 *    `{monthKey, scope, azureId} where finalized` (org-store) that makes a duplicate insert fail even across replicas
 *    (a concurrent second writer catches the duplicate-key error and treats it as `already`).
 *  - CANDIDATES come from the org's RETAINED account snapshots (not a fixed lookback), so a month that stays
 *    incomplete keeps being retried every day until it finalizes or ages out of the retention window (§1 codex).
 *  - WHOLE-COST-OR-SKIP honesty (DOMAIN §3, parity with the observe feature): a month is finalized ONLY when the
 *    account SET was stable across EVERY 6h rollup of that month AND still matches the current accounts (the
 *    `accountIds` membership witness — a bare count can't distinguish a delete+add that preserves the count), EVERY
 *    account read is `ok`, and all non-zero amounts share ONE currency — else the month is SKIPPED (retried next day;
 *    the under-reporting mid-month snapshot stays, disclosed, until then).
 *  - GUARANTEE SCOPE (honest limit, not whole-month-under-all-timelines): the witness proves membership stability at
 *    SNAPSHOT GRANULARITY (every 6h rollup + now). A sub-snapshot churn — an account added, incurring cost, AND
 *    deleted entirely BETWEEN two 6h snapshots — is not observable here and would leave its spend out of the final
 *    total. Closing that fully needs a per-account membership-revision log with effective timestamps (deferred, out
 *    of proportion for durable Azure-subscription accounts on a self-hosted plane); it is a documented accepted
 *    residual, not a silent gap (codex round-3). The daily-retry + snapshot-witness is the achievable guarantee.
 *  - Per-org AND per-account failures are isolated; one never aborts the pass.
 */
@Injectable()
export class MtCostFinalizerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MtCostFinalizerService.name);
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly orgs: OrgService,
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly costMgmt: CostManagementService,
    private readonly costRepo: MongoCostRepo,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    // Never auto-run in tests (a background write mid-test would flake assertions — parity with cost-snapshot).
    if (process.env.MT_COST_FINALIZER_DISABLED === '1' || process.env.NODE_ENV === 'test') return;
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) return; // guard a double bootstrap
    const ms = envNumber('MT_COST_FINALIZER_INTERVAL_MS', DEFAULT_INTERVAL_MS, { min: 60_000 }); // the shared validity rule (common/env-number)
    const handle = setInterval(() => void this.runOnce(), ms);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    setTimeout(() => void this.runOnce(), 180_000).unref?.(); // STAGGERED boot catch-up — avoid a boot Cost Mgmt thundering-herd
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One pass over every active org. Non-overlapping; per-org failures isolated. */
  async runOnce(): Promise<void> {
    if (this.running) return;
    const end = this.inFlight.begin();
    if (!end) return; // shutting down: start no new pass
    this.running = true;
    try {
      const orgIds = await this.orgs.listActiveOrgIds();
      for (const orgId of orgIds) {
        try {
          await this.finalizeOrg(this.workerContext(orgId));
        } catch (err) {
          this.logger.warn(`MT cost finalize failed for org ${orgId}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      this.logger.error(`MT cost finalize pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
      end();
    }
  }

  /** Finalize each eligible closed month for ONE org (idempotent + whole-cost-or-skip). Candidates are the org's
   *  RETAINED account-snapshot months that are closed + past lag — so a persistently-incomplete month is retried
   *  every day until it finalizes or ages out of retention (not a fixed 1–2 month horizon). */
  async finalizeOrg(ctx: OrgContext): Promise<void> {
    const now = this.nowMs();
    for (const monthKey of await this.costRepo.distinctAccountMonths(ctx)) {
      if (!isMonthClosedPastLag(monthKey, now)) continue;
      /**
       * The outcome is RECORDED, not discarded. Before this the return value was dropped on the floor, so a closed
       * month that could not be settled looked exactly like one that had been — the figure read as final while
       * being month-to-date (design §6b.2). `incomplete` stamps the reason; a success clears any stale stamp.
       */
      const outcome = await this.finalizeMonth(ctx, monthKey);
      if (outcome === 'incomplete') {
        await this.costRepo.markMonthIncomplete(ctx, monthKey, this.lastIncompleteReason ?? 'provider-unavailable');
      } else if (outcome === 'finalized') {
        await this.costRepo.clearMonthIncomplete(ctx, monthKey);
      }
    }
  }

  /**
   * Finalize ONE month for one org. Returns the outcome (for tests/telemetry). Writes a finalized account-rollup row
   * only when the month has a snapshot baseline AND every account read is `ok` + single-currency.
   */
  /** The reason the LAST `finalizeMonth` gave up, so the caller can stamp it. Set on every incomplete return. */
  private lastIncompleteReason: string | null = null;

  private incomplete(reason: string): 'incomplete' {
    this.lastIncompleteReason = reason;
    return 'incomplete';
  }

  async finalizeMonth(
    ctx: OrgContext,
    monthKey: string,
  ): Promise<'finalized' | 'already' | 'no-baseline' | 'incomplete'> {
    if (await this.costRepo.hasFinalizedForMonth(ctx, monthKey)) {
      /**
       * THE FINALIZED ROW IS A DURABLE REPAIR WITNESS (review, 2026-08-30) — and this is what makes a lost verdict
       * recoverable instead of permanent.
       *
       * Throwing from `settleMonth` stopped the failure being silent, but the month still returned `finalized` and
       * every later pass short-circuited here, so an earlier `unsettled` document could stay authoritative for
       * good — the exact outcome the throw was meant to prevent, one step further out. The row proves the month
       * DID settle, so re-asserting the verdict is safe, idempotent, and the only place that knows to do it.
       */
      try {
        await this.costRepo.settleMonth(ctx, monthKey);
      } catch (e) {
        this.logger.warn(`${monthKey} is finalized but its settlement verdict could not be re-asserted; a later pass will try again: ${String(e)}`);
      }
      return 'already';
    }
    const rollups = (await this.costRepo.forMonth(ctx, monthKey)).filter((r) => r.scope === 'account' && r.azureId == null && !r.finalized);
    if (rollups.length === 0) return 'no-baseline'; // no snapshot ⇒ no activity ⇒ nothing to finalize (never a fabricated $0)
    // The month's final liveEstimate is carried forward from its latest snapshot.
    const baseline = rollups.reduce((a, b) => (b.asOf > a.asOf ? b : a));

    // MEMBERSHIP WITNESS (codex whole-cost-or-skip): finalize ONLY when the account SET was stable all month AND still
    // matches. Every rollup must carry accountIds (a legacy row without them can't be verified) and agree on one set;
    // then the current accounts must equal that set. Any add/delete/replace — during OR after the month — DEFERS
    // (the disclosed mid-month figure stays), so a partial or wrong-account "final" is never written.
    if (rollups.some((r) => r.accountIds == null)) return this.incomplete('membership-witness-mismatch');
    const monthSet = [...(rollups[0].accountIds as string[])].sort();
    if (!rollups.every((r) => sameSet([...(r.accountIds as string[])].sort(), monthSet))) return this.incomplete('membership-witness-mismatch');
    const accounts = await this.accounts.list(ctx);
    const currentIds = accounts.map((a) => a._id).sort();
    if (!sameSet(currentIds, monthSet)) return this.incomplete('membership-witness-mismatch');

    let total = 0;
    let currency: string | null = null;
    for (const acct of accounts) {
      let billed;
      try {
        const ref = await this.creds.toAccountRef(trustedScopeFromContext(ctx), acct);
        // fresh: a finalization must reflect the TRUE live total, never a stale cache entry.
        billed = await this.costMgmt.billedForMonth(ref, monthKey, acct.spOrgNonce, { fresh: true });
      } catch (err) {
        this.logger.warn(`finalize ${monthKey}: account ${acct._id} read failed (org=${ctx.orgId}): ${safeAzureMessage(err)}`);
        return this.incomplete('provider-unavailable'); // a read failure ⇒ cannot finalize cleanly; retry next run
      }
      // The three are kept DISTINCT (§6a.3): "an admin turned cost reading off", "Azure refused us" and "our
      // credential failed" send an operator to three different places.
      if (billed.status !== 'ok') return this.incomplete(reasonFromBilledStatus(billed.status));
      // Any NON-ZERO amount (positive spend OR a negative credit/refund) must carry a currency AND agree with the
      // others — mismatched currencies cannot be summed (codex: the check must not be gated on actual>0). Cost
      // Management returns '' only on a genuine $0 (no rows), which is currency-agnostic.
      if (billed.actual !== 0) {
        if (!billed.currency) return this.incomplete('currency-mismatch');
        if (currency && currency !== billed.currency) return this.incomplete('currency-mismatch');
        currency = billed.currency;
      }
      total += billed.actual;
    }

    try {
      await this.costRepo.record(ctx, {
        azureId: null,
        scope: 'account',
        monthKey,
        liveEstimate: baseline.liveEstimate,
        // …and its partiality WITH it (review, 2026-08-30). `history()` prefers a finalized row, so copying the
        // number without the marker let a correctly-marked snapshot be replaced by an unmarked copy — the marker
        // survived being written and then died at the one boundary that outranks it.
        liveEstimatePartial: baseline.liveEstimatePartial,
        billedActual: Math.round(total * 100) / 100,
        currency: currency ?? baseline.currency,
        accountIds: currentIds,
        finalized: true,
        // Kept for readers of THIS row; the month's authority is the settlement document written below.
        settlement: 'settled',
      });
      /**
       * The MONTH is settled — one document, `settled` terminal in the database. Recorded AFTER the row lands, so a
       * month is never called settled before the figure it settles exists.
       *
       * Its own try/catch, deliberately: this must not be mistaken for the row insert failing, and it must not be
       * silent either. A lost verdict here leaves a previous `unsettled` document standing, and the next pass skips
       * the month because a finalized row now exists — so the month would read `incomplete` permanently from one
       * dropped write (review, 2026-08-30).
       */
      try {
        await this.costRepo.settleMonth(ctx, monthKey);
      } catch (e) {
        this.logger.error(`${monthKey} finalized but its settlement verdict was NOT recorded — the month will keep any earlier "unsettled" mark: ${String(e)}`);
      }
    } catch (err) {
      // The partial-unique index rejects a duplicate finalized row: another replica won the race — treat as already
      // finalized (idempotent across instances), never a hard failure.
      if (isDuplicateKey(err)) return 'already';
      throw err;
    }
    return 'finalized';
  }

  /** Seam for a deterministic clock in tests. */
  private nowMs(): number {
    return Date.now();
  }

  /** A worker (non-request) org context — same shape the reconcile/cost-snapshot workers use. */
  private workerContext(orgId: string): OrgContext {
    return { userId: 'system:cost-finalizer', orgId, role: 'system:cost-finalizer', subtreeIds: [orgId] };
  }
}
