import { ConflictException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';
import { MongoService } from '../../mongo/mongo.service';
import { safeAzureMessage } from '../../azure/azure-error';
import { OrgService, type OrgContext } from '../org.service';
import { MongoBoxOperationsRepo, RETRY_PAGE_SIZE, type BoxOpDoc } from '../repos/box-operations.repo';
import { BoxActivityRegistry } from './box-activity-registry';
import { isPermanentFailure } from './box-delete.executor';
import { BoxOperationsService } from './box-operations.service';

/**
 * AUTOMATIC RETRY OF UNFINISHED DELETES (LIFE-1 plan Part R, owner-approved 2026-10-07).
 *
 * For every delete operation that is open (running, unknown, or partial-failed and not acknowledged), not running in
 * this process, and due, it performs a Resume — the same registry, attempt token and transition rules as the owner's
 * Resume button. Back-off 2, 5, 15, 30, 60, 120 minutes; it stops, and the operation says why, on a failure only a
 * person can fix (a permission, a lock, a rejected request) or after 6 tries. The owner can still Resume, Cancel or
 * Acknowledge. A failed, completed or acknowledged operation is never touched (it is not open).
 *
 * ITS OWN TIMER, not the reconcile tick (a recorded deviation from the plan's wording, not its intent): one resumed
 * delete can take minutes, and the reconcile pass must never wait behind it to start or stop someone's box.
 * "Running" means registered in THIS process (plan A2): an operation left `running` by a crashed or aborted attempt is
 * unregistered, and is retried like any other — timestamps are never used as evidence that an attempt is alive.
 */
export const RETRY_BACKOFF_MIN = [2, 5, 15, 30, 60, 120] as const;
export const MAX_AUTO_TRIES = 6;

@Injectable()
export class BoxOperationsRetrySweep implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(BoxOperationsRetrySweep.name);
  private readonly intervalMs = envNumber('BOX_OP_RETRY_INTERVAL_MS', 60_000, { min: 5_000, integer: true });
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    private readonly ops: MongoBoxOperationsRepo,
    private readonly registry: BoxActivityRegistry,
    private readonly boxOps: BoxOperationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test' || !this.mongo.isConnected()) return; // tests drive sweepOnce() explicitly
    this.timer = setInterval(() => void this.sweepOnce(), this.intervalMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One pass over every active org; never overlaps itself. */
  async sweepOnce(now = new Date()): Promise<void> {
    if (this.sweeping) return;
    const end = this.inFlight.begin();
    if (!end) return; // shutting down: start no new pass
    this.sweeping = true;
    try {
      for (const orgId of await this.orgs.listActiveOrgIds()) {
        const ctx: OrgContext = { userId: 'system:box-ops-retry', orgId, role: 'system:box-ops-retry', subtreeIds: [orgId] };
        try {
          await this.sweepOrg(ctx, now);
        } catch (err) {
          this.log.warn(`box-operation retry sweep failed for org ${orgId}: ${safeAzureMessage(err)}`);
        }
      }
    } finally {
      this.sweeping = false;
      end();
    }
  }

  /** The decision for each due operation of one org (exported behaviour, tested directly). */
  async sweepOrg(ctx: OrgContext, now: Date): Promise<void> {
    // walk EVERY page: a page of operations that must be skipped never hides one behind it (review W4B-D1)
    let after: { updatedAt: Date; _id: string } | undefined;
    for (;;) {
      const page = await this.ops.listDueForRetry(ctx, now, after, RETRY_PAGE_SIZE);
      for (const op of page) await this.consider(ctx, op, now);
      if (page.length < RETRY_PAGE_SIZE) return;
      const last = page[page.length - 1];
      after = { updatedAt: last.updatedAt, _id: last._id };
    }
  }

  private async consider(ctx: OrgContext, op: BoxOpDoc, now: Date): Promise<void> {
    if (this.registry.deleteRunning(op.boxId)) return; // an attempt is alive in this process
    const count = op.autoRetry.count;
    const dueAt = op.autoRetry.nextAt ?? new Date(op.updatedAt.getTime() + RETRY_BACKOFF_MIN[0] * 60_000);
    if (dueAt > now) return;
    const waitUntil = latestNotBefore(op);
    if (waitUntil && waitUntil > now) {
      // Azure asked us to wait (Retry-After): the next try is no earlier than that
      await this.ops.scheduleRetry(ctx, op._id, count, { count, nextAt: waitUntil }, op.rev ?? 0);
      return;
    }
    const needsYou = op.steps.find((s) => (s.status === 'failed' || s.status === 'unknown') && isPermanentFailure(s.lastMaterial));
    if (needsYou) {
      const what = [needsYou.lastMaterial?.category, needsYou.lastMaterial?.code].filter(Boolean).join(', ');
      await this.ops.stopRetry(ctx, op._id, `stopped: the ${needsYou.kind} ${needsYou.name} needs you (${what}) — fix it in Azure, then Resume`, op.rev ?? 0);
      return;
    }
    if (count >= MAX_AUTO_TRIES) {
      await this.ops.stopRetry(ctx, op._id, `stopped after ${MAX_AUTO_TRIES} automatic tries — use Resume, Cancel or Acknowledge`, op.rev ?? 0);
      return;
    }
    // claim this try BEFORE running it (conditional on the count), so a crash mid-try cannot loop without back-off
    const next = { count: count + 1, nextAt: new Date(now.getTime() + RETRY_BACKOFF_MIN[Math.min(count + 1, RETRY_BACKOFF_MIN.length - 1)] * 60_000) };
    if (!(await this.ops.scheduleRetry(ctx, op._id, count, next, op.rev ?? 0))) return; // changed since read: next sweep
    try {
      await this.boxOps.resume(ctx, op._id);
    } catch (err) {
      // busy, finished meanwhile or taken over: not a failure of the sweep; anything else is logged, never thrown
      if (!(err instanceof ConflictException)) this.log.warn(`automatic retry of box operation ${op._id} failed: ${safeAzureMessage(err)}`);
    }
  }
}

function latestNotBefore(op: BoxOpDoc): Date | null {
  // only steps still waiting on Azure carry a deadline that matters
  const times = op.steps.filter((s) => s.status === 'unknown').map((s) => s.notBefore).filter((d): d is Date => d instanceof Date);
  return times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null;
}
