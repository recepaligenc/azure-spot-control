import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { OrgService } from '../org.service';
import type { OrgContext } from '../org.service';
import { MongoSettingsRepo } from '../mt-settings/mt-settings.module';
import { MtCostService } from './mt-cost.service';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

/**
 * A ceiling, so one org cannot make its tenant collections grow without bound via a huge setting.
 *
 * There is deliberately NO default/floor constant beside it. An earlier version had one and used it when the org's
 * setting could not be read — which PRUNED at 90 days and irreversibly deleted history an org had asked to keep.
 * The unreadable case now prunes nothing at all, so a fallback window has no caller and would only invite the
 * destructive behaviour back.
 */
const MAX_RETENTION_DAYS = 3650;

const INTERVAL_NAME = 'mt-cost-snapshot-loop';
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // billed actuals lag ~2d — a finer cadence buys nothing

/**
 * Per-org daily cost ROLLUP job (the trend writer). Every tick it iterates every active org and persists one
 * org-rollup snapshot (live estimate + billed actual) into that org's own cost collection, so MtCostService.trend
 * can draw a REAL trend. STRICTLY READ-ONLY toward Azure (only persists what the cost service already computed —
 * never mutates a VM/tag, mirrors the reconcile read-only invariant). One org's failure never aborts the others.
 */
@Injectable()
export class MtCostSnapshotService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MtCostSnapshotService.name);
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly orgs: OrgService,
    private readonly cost: MtCostService,
    private readonly scheduler: SchedulerRegistry,
    private readonly settings: MongoSettingsRepo,
  ) {}

  onApplicationBootstrap(): void {
    // Never auto-run in tests (a background write mid-test would flake the trend assertions — §1.1 root fix).
    if (process.env.COST_SNAPSHOT_DISABLED === '1' || process.env.NODE_ENV === 'test') return;
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) return; // guard a double bootstrap
    // clamp to a sane floor (≥1 min) so a negative/tiny misconfig can't spin a hot loop (codex)
    const ms = envNumber('MT_COST_SNAPSHOT_INTERVAL_MS', DEFAULT_INTERVAL_MS, { min: 60_000 }); // the shared validity rule (common/env-number)
    const handle = setInterval(() => void this.runOnce(), ms);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    void this.runOnce(); // an immediate catch-up snapshot on boot
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One pass over every active org — a per-org rollup snapshot. Non-overlapping; per-org failures are isolated. */
  async runOnce(): Promise<void> {
    if (this.running) return;
    const end = this.inFlight.begin();
    if (!end) return; // shutting down: start no new pass
    this.running = true;
    try {
      const orgIds = await this.orgs.listActiveOrgIds();
      for (const orgId of orgIds) {
        try {
          /**
           * Honour the ORG's retention setting instead of the hard-coded 90 days.
           *
           * `snapshotOnce` always took a `retentionDays` parameter and the org always had a `retentionDays`
           * setting — they were never connected, so an org that asked for 365 days of cost history still had its
           * snapshots pruned at 90 and the older months silently were not there. Not a wrong NUMBER on a screen:
           * the data was deleted, so nothing downstream could recover it.
           *
           * ON A SETTINGS FAILURE WE SNAPSHOT BUT DO NOT PRUNE — and the first version of this got it dangerously
           * wrong (codex). It fell back to 90 days, which for an org asking 365 means a transient Mongo blip
           * IRREVERSIBLY DELETES history they asked to keep. The comment even framed it as a choice between
           * pruning at 90 and losing the new data point; that was a false dilemma. The two are separable: take the
           * snapshot (so no point is lost) and skip the prune (so nothing is destroyed on a guess). Pruning is the
           * only destructive half, and a destructive action must never run on a value we could not read.
           */
          const ctx = this.workerContext(orgId);
          let retentionDays: number | null = null; // null ⇒ snapshot only, prune nothing
          try {
            const s = await this.settings.load(ctx);
            /**
             * INTEGER required. `1.5` would otherwise become a 36-hour window and delete almost everything — a
             * corrupt or hand-edited value must not be honoured just because it is a number greater than 1.
             */
            if (Number.isInteger(s.retentionDays) && s.retentionDays >= 1) {
              retentionDays = Math.min(s.retentionDays, MAX_RETENTION_DAYS);
            } else {
              this.logger.warn(`org ${orgId} has an unusable retentionDays (${String(s.retentionDays)}) — snapshotting WITHOUT pruning`);
            }
          } catch (err) {
            this.logger.warn(`could not read retention for org ${orgId} (${(err as Error).message}) — snapshotting WITHOUT pruning`);
          }
          // `null` is handled EXPLICITLY by snapshotOnce as "do not prune". An earlier draft passed Infinity and
          // claimed it "prunes nothing" — `new Date(-Infinity)` is an Invalid Date, not a date in the past, so that
          // would have been an unverified guess about a destructive code path.
          await this.cost.snapshotOnce(ctx, retentionDays);
        } catch (err) {
          // a cost read can fail transiently (Azure throttling) — log the category, never abort the other orgs
          this.logger.warn(`MT cost snapshot failed for org ${orgId}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      this.logger.error(`MT cost snapshot pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
      end();
    }
  }

  /** A worker (non-request) org context — same shape the reconcile worker uses. */
  private workerContext(orgId: string): OrgContext {
    return { userId: 'system:cost-snapshot', orgId, role: 'system:cost-snapshot', subtreeIds: [orgId] };
  }
}
