import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { OrgService } from '../org.service';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtCostService } from './mt-cost.service';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

const INTERVAL_NAME = 'mt-cost-anomaly-loop';
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // the snapshot cadence — a spike shows up within a snapshot window
const DEDUP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // look back 30d of prior anomaly alerts to dedup by day

/**
 * Proactive COST-ANOMALY push (the notification the on-view trend could not give). `MtCostService.trend` already
 * flags days whose spend SPIKED vs the trailing baseline (eviction churn, a new VM), but only WHEN a user opens the
 * cost page. This worker turns the SAME flag into a durable notification-center event: on a newly-flagged day it
 * writes a `cost-anomaly` audit row, which `MtSaasFeedService.notifications` surfaces as kind:'cost' — exactly like
 * eviction/budget are pushed. A cost SPIKE is a DISTINCT concept from a budget-threshold breach (DOMAIN §4): its own
 * kind, its own action.
 *
 * Invariants:
 *  - Reuses the trend's anomaly flags (ONE source of truth with the chart — §3.6; the push can never disagree with
 *    what the trend shows). STRICTLY READ-ONLY toward Azure — reads persisted snapshots, writes only the org's OWN
 *    audit row. Never touches a VM/tag.
 *  - Dedup by DAY: a day already alerted within the 30d window is skipped; it alerts the newest not-yet-alerted
 *    anomalous day, at most ONE row per pass (never a backlog spam). One org's failure never aborts the others.
 */
@Injectable()
export class MtCostAnomalyService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MtCostAnomalyService.name);
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly orgs: OrgService,
    private readonly cost: MtCostService,
    private readonly audit: MongoAuditRepo,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.MT_COST_ANOMALY_DISABLED === '1' || process.env.NODE_ENV === 'test') return;
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) return; // guard a double bootstrap
    const ms = envNumber('MT_COST_ANOMALY_INTERVAL_MS', DEFAULT_INTERVAL_MS, { min: 60_000 }); // the shared validity rule (common/env-number)
    const handle = setInterval(() => void this.runOnce(), ms);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    setTimeout(() => void this.runOnce(), 120_000).unref?.(); // STAGGERED boot catch-up (reads DB trend, but stagger anyway to smooth boot)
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
          await this.anomalyOnce(this.workerContext(orgId));
        } catch (err) {
          this.logger.warn(`MT cost anomaly failed for org ${orgId}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      this.logger.error(`MT cost anomaly pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
      end();
    }
  }

  /**
   * Push the newest not-yet-alerted anomalous day for ONE org (or nothing when no day is flagged). Dedup by day
   * against the recent 'cost-anomaly' rows so a persistent spike is not re-pushed, and only ONE row is written per
   * pass so a fresh window of several spikes never floods the feed (they drain one-per-pass over successive runs).
   */
  async anomalyOnce(ctx: OrgContext): Promise<void> {
    const trend = await this.cost.trend(ctx);
    const anomalous = trend.points.filter((p) => p.anomaly);
    if (anomalous.length === 0) return;
    const recent = await this.audit.listByActionsSince(ctx, ['cost-anomaly'], new Date(this.nowMs() - DEDUP_WINDOW_MS));
    // Dedup by the subject DAY. Parse it with a STRICT date regex (never a blind slice) so a future copy change or a
    // malformed row can't silently disable dedup or suppress a real date (codex). Only well-formed rows count.
    const alertedDays = new Set(recent.map((r) => /^(\d{4}-\d{2}-\d{2}):/.exec(r.detail ?? '')?.[1]).filter((d): d is string => !!d));
    for (let i = anomalous.length - 1; i >= 0; i--) {
      const day = anomalous[i];
      if (!alertedDays.has(day.date)) {
        await this.audit.append(ctx, {
          actorUserId: 'system:cost-anomaly',
          action: 'cost-anomaly',
          // Report the DAY, not a number: the flag is on the day's INCREMENT vs its recent daily baseline; the stored
          // `estimate` is a cumulative MTD total, so quoting it here would misstate "daily spend" (codex cost-honesty).
          detail: `${day.date}: estimated compute spend spiked vs its recent daily baseline`,
        });
        return;
      }
    }
  }

  /** Seam for a deterministic clock in tests. */
  private nowMs(): number {
    return Date.now();
  }

  /** A worker (non-request) org context — same shape the reconcile/cost-snapshot workers use. */
  private workerContext(orgId: string): OrgContext {
    return { userId: 'system:cost-anomaly', orgId, role: 'system:cost-anomaly', subtreeIds: [orgId] };
  }
}
