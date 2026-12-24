/** PLAT-P2-001: the optional durable relay now drains acknowledged rows; the historical gap below describes its origin. */
/**
 * The outbox backlog watcher (U6 / codex-r3).
 *
 * WHY THIS EXISTS. `MtDomainsService.emit` writes a durable outbox row and hands the event to an in-process
 * diagnostic buffer that nothing consumes. It used to then mark the row `dispatched`, which was a lie; that write
 * is gone, so rows now correctly stay `pending`. The honest consequence is that **every domain event accumulates
 * for the life of the deployment**, because no relay exists yet (wave U6-OUTBOX in PLAN.md).
 *
 * A probe alone does not fix that, and codex was right to call the earlier claim an overclaim: `outboxBacklog()`
 * had no caller, so nothing was actually visible to anyone. An unread metric is not observability (§3.7) — it is
 * the same shape of self-deception as the `dispatched` flag it replaced. This watcher is what makes the sentence
 * true: it runs on a timer, asks each org, and LOGS at a level matching how bad it is.
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *   - It does not DELETE anything. Ageing out an unsent event converts a storage problem into silent event loss
 *     (§1.1). Only a row a relay has acknowledged may ever be aged out, and there is no relay to acknowledge.
 *   - It does not apply backpressure or refuse writes. Refusing to record a domain event because the (undelivered)
 *     pile is large would lose the very events the outbox exists to guarantee — the right lever is the relay, not
 *     the producer. A per-org quota belongs with U6-O3, once delivery exists to drain against.
 *   - It does not alert an external system. There is no alerting transport in this deployment; a structured
 *     boundary log is the honest ceiling here, and the report says so rather than implying a pager.
 *
 * AGE, NOT DEPTH, IS THE SIGNAL. A healthy stream and a relay that died three weeks ago look identical by depth
 * alone; they differ entirely in the age of the oldest unsent row.
 */
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../../mongo/mongo.service';
import { OrgService } from '../org.service';
import { MtDomainsService } from './mt-domains.service';
import { trustedScopeForWorkerIteration } from '../trusted-org-scope';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

const INTERVAL_NAME = 'mt-domains-outbox-backlog';

/** Injectable so a test can drive thresholds without touching the environment. */
export interface OutboxBacklogThresholds {
  /** Oldest unsent row older than this ⇒ something is wrong with delivery, not just busy. */
  warnAgeMs: number;
  /** Pending rows above this ⇒ the collection is growing in a way that will matter for storage. */
  warnDepth: number;
}
export const OUTBOX_BACKLOG_THRESHOLDS = Symbol('OUTBOX_BACKLOG_THRESHOLDS');

export const defaultOutboxBacklogThresholds = (): OutboxBacklogThresholds => ({
  warnAgeMs: envNumber('MT_OUTBOX_WARN_AGE_MS', 60 * 60_000), // 1h — well past any transient delay
  warnDepth: envNumber('MT_OUTBOX_WARN_DEPTH', 1_000, { integer: true }),
});

@Injectable()
export class OutboxBacklogWatcherService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxBacklogWatcherService.name);
  private readonly intervalMs = envNumber('MT_OUTBOX_BACKLOG_INTERVAL_MS', 5 * 60_000, { min: 1000 });
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    private readonly domains: MtDomainsService,
    private readonly scheduler: SchedulerRegistry,
    @Inject(OUTBOX_BACKLOG_THRESHOLDS) private readonly thresholds: OutboxBacklogThresholds,
  ) {}

  onApplicationBootstrap(): void {
    // Tests drive it explicitly — a background loop against un-mocked seams flakes unrelated suites (§1.1).
    if (process.env.NODE_ENV === 'test') return;
    if (!this.mongo.isConnected()) {
      this.logger.log('Mongo not connected — outbox backlog watcher idle');
      return;
    }
    const handle = setInterval(() => void this.runOnce(), this.intervalMs);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    this.logger.log(
      `Outbox backlog watcher started (every ${this.intervalMs}ms; warn at age>${this.thresholds.warnAgeMs}ms or depth>${this.thresholds.warnDepth}). ` +
        `Relay enabled=${process.env.DOMAIN_RELAY_ENABLED === 'true'}; this watcher reports pending broker acknowledgements, it does not drain or delete events.`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One non-overlapping pass over every active org. Returns what it saw so a test asserts behaviour, not logs. */
  async runOnce(): Promise<Array<{ orgId: string; pending: number; oldestPendingAgeMs: number | null; level: 'ok' | 'warn' }>> {
    if (this.running || !this.mongo.isConnected()) return [];
    const end = this.inFlight.begin();
    if (!end) return []; // shutting down: start no new pass
    this.running = true;
    const seen: Array<{ orgId: string; pending: number; oldestPendingAgeMs: number | null; level: 'ok' | 'warn' }> = [];
    try {
      for (const orgId of await this.orgs.listActiveOrgIds()) {
        try {
          const { pending, oldestPendingAgeMs } = await this.domains.outboxBacklog(trustedScopeForWorkerIteration(orgId));
          const overAge = oldestPendingAgeMs !== null && oldestPendingAgeMs > this.thresholds.warnAgeMs;
          const overDepth = pending > this.thresholds.warnDepth;
          const level = overAge || overDepth ? 'warn' : 'ok';
          seen.push({ orgId, pending, oldestPendingAgeMs, level });
          if (level === 'warn') {
            this.logger.warn(
              `outbox backlog org=${orgId} pending=${pending} oldestPendingAgeMs=${oldestPendingAgeMs ?? 'unknown'} ` +
                `(${overAge ? 'OLD' : ''}${overAge && overDepth ? '+' : ''}${overDepth ? 'DEEP' : ''}) — pending broker acknowledgement`,
            );
          }
        } catch (err) {
          // One org's failure must never stop the sweep — and it is logged, never swallowed (§1.2/§3.7).
          this.logger.error(`outbox backlog probe failed org=${orgId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
      end();
    }
    return seen;
  }
}
