/**
 * The M11 evaluator RUNNER (the §3.1 job wired into the app) — the in-process loop family (like the reconcile
 * worker) that drives `ObservabilityEvaluator` on a modest interval. It builds the concrete `EvaluatorDeps` from
 * the real seams (OrgService for the active-org list, ObservabilityService for the SAME pure SLO/drift facts the
 * read path uses, MongoSloStateRepo for the dedupe state, the notification port to emit), so a stalled control
 * loop or an externally-mutated box shows up in the existing notification center WITHOUT a read-path side effect.
 * READ-ONLY on every cloud/fact (model-only — no per-tick live read, O7). Inert under NODE_ENV=test + when Mongo
 * is off (coexistence), exactly like the reconcile worker — the unit tests drive `ObservabilityEvaluator.runOnce`
 * directly with fakes.
 */
import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../../mongo/mongo.service';
import { OrgService, type OrgContext } from '../org.service';
import { ObservabilityService } from './observability.service';
import { MongoSloStateRepo, sloStateId } from './observability-store';
import { ObservabilityEvaluator, type EvaluatorDeps } from './observability-evaluator';
import { OBSERVABILITY_NOTIFICATIONS, type ObservabilityNotifications } from './observability-notification.port';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

const INTERVAL_NAME = 'mt-observability-evaluator';

@Injectable()
export class ObservabilityEvaluatorService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ObservabilityEvaluatorService.name);
  private readonly intervalMs = envNumber('MT_OBSERVABILITY_EVAL_INTERVAL_MS', 60_000, { min: 1000 });
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    private readonly obs: ObservabilityService,
    private readonly sloState: MongoSloStateRepo,
    @Inject(OBSERVABILITY_NOTIFICATIONS) private readonly notifications: ObservabilityNotifications,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    // Tests drive the evaluator explicitly; a background loop against un-mocked seams flakes unrelated suites (§1.1).
    if (process.env.NODE_ENV === 'test') return;
    if (!this.mongo.isConnected()) {
      this.logger.log('Mongo not connected — observability evaluator idle');
      return;
    }
    const handle = setInterval(() => void this.runOnce(), this.intervalMs);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    this.logger.log(`Observability evaluator started (every ${this.intervalMs}ms)`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One non-overlapping pass. Idle if Mongo dropped (coexistence). Builds the deps and runs the pure evaluator. */
  async runOnce(): Promise<void> {
    if (this.running || !this.mongo.isConnected()) return;
    const end = this.inFlight.begin();
    if (!end) return; // shutting down: start no new pass
    this.running = true;
    try {
      await new ObservabilityEvaluator(this.buildDeps()).runOnce();
    } catch (err) {
      this.logger.error(`observability evaluator pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
      end();
    }
  }

  /** Wire the pure evaluator's narrow seams to the real services/repos (org-scoped throughout). */
  private buildDeps(): EvaluatorDeps {
    return {
      listActiveOrgIds: () => this.orgs.listActiveOrgIds(),
      sloVerdicts: (ctx: OrgContext) => this.obs.sloVerdicts(ctx),
      driftKindsByBox: (ctx: OrgContext) => this.obs.driftKindsByBox(ctx),
      getState: async (ctx, id) => {
        const s = await this.sloState.getById(ctx, id);
        return s ? { last: s.last ?? null, consecutive: s.consecutive, pending: s.pending ?? null } : null;
      },
      putState: (ctx, id, st) => this.sloState.upsert(ctx, id, { last: st.last ?? null, consecutive: st.consecutive, pending: st.pending ?? null, since: new Date(), lastSeenAt: new Date() }),
      listDriftStateIds: (ctx) => this.sloState.listDriftRows(ctx).then((rows) => rows.map((r) => r._id)),
      deleteState: (ctx, id) => this.sloState.deleteById(ctx, id),
      emit: (n) => this.notifications.emit(n),
    };
  }

  /** Re-export the dedupe-key builder so callers/tests share the one definition. */
  static stateId = sloStateId;
}
