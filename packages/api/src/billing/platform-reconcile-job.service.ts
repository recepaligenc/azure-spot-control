import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { MongoService } from '../mongo/mongo.service';
import { BillingService, type SubscriptionDoc } from './billing.service';
import { StripeService } from './stripe.service';
import { subscriptionUpdateFromStripe, type StripeSubLike } from './stripe-mapping';
import { BillingAdmissionService } from './billing-admission.service';

export interface ReconcileJobDoc {
  _id: 'billing-reconcile'; // SINGLE-FLIGHT: one platform-wide job slot
  runId: string; // FENCE (codex): every write carries it — a taken-over run's leftover workers match nothing
  status: 'running' | 'completed' | 'failed';
  startedAt: Date;
  heartbeatAt: Date; // liveness — an api restart mid-job leaves 'running' behind; stale heartbeat = takeover-able
  finishedAt?: Date | null;
  failReason?: string | null;
  total: number;
  processed: number;
  synced: number;
  skipped: number; // no-sub rows (nothing at Stripe to sync) — so processed === synced+skipped+failed, no silent gap
  failed: Array<{ rootOrgId: string; reason: string }>;
}

const STALE_MS = 60_000; // no heartbeat for 60s = the job's process died (a heartbeat lands per org, well under this)
const CONCURRENCY = 4; // polite to Stripe's rate limits; plenty at any realistic tenant count

/**
 * ASYNC reconcile sweep (owner ask 2026-07-19: many subscriptions must not block the request — start a job,
 * watch progress live). One job at a time (atomic single-flight doc); progress persists per org so the UI
 * polls a cheap read; an api restart mid-job is self-healing (stale heartbeat → next start takes over).
 */
@Injectable()
export class PlatformReconcileJobService {
  private readonly log = new Logger(PlatformReconcileJobService.name);
  constructor(
    private readonly mongo: MongoService,
    private readonly billing: BillingService,
    private readonly stripe: StripeService,
    private readonly admissions: BillingAdmissionService,
  ) {}

  private jobs() {
    return this.mongo.registryCollection<ReconcileJobDoc>('platform_jobs');
  }
  private subs() {
    return this.mongo.registryCollection<SubscriptionDoc>('subscriptions');
  }

  /** Live status — SELF-HEALING (codex): a 'running' doc whose heartbeat died (api restart) is atomically
   *  marked failed here, so a browser polling an abandoned job terminates with an honest re-run prompt. */
  async status(now: Date = new Date()): Promise<ReconcileJobDoc | null> {
    await this.jobs().updateOne(
      { _id: 'billing-reconcile', status: 'running', heartbeatAt: { $lt: new Date(now.getTime() - STALE_MS) } } as never,
      { $set: { status: 'failed', finishedAt: now, failReason: 'stale — the api restarted mid-sweep; re-run the sync' } },
    );
    return this.jobs().findOne({ _id: 'billing-reconcile' });
  }

  /** Start (or take over a stale) sweep. Returns the CURRENT job doc either way — idempotent for the UI. */
  async start(now: Date = new Date()): Promise<{ started: boolean; job: ReconcileJobDoc }> {
    const targets = (await this.subs().find({}).toArray()).filter((d) => d.stripeSubscriptionId);
    const runId = randomUUID();
    const fresh: ReconcileJobDoc = {
      _id: 'billing-reconcile',
      runId,
      status: 'running',
      startedAt: now,
      heartbeatAt: now,
      finishedAt: null,
      failReason: null,
      total: targets.length,
      processed: 0,
      synced: 0,
      skipped: 0,
      failed: [],
    };
    // single-flight: insert wins the slot; else take over ONLY a finished or stale-heartbeat job (atomic filter)
    let won = false;
    try {
      await this.jobs().insertOne(fresh);
      won = true;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      const taken = await this.jobs().findOneAndReplace(
        {
          _id: 'billing-reconcile',
          $or: [{ status: { $ne: 'running' } }, { heartbeatAt: { $lt: new Date(now.getTime() - STALE_MS) } }],
        } as never,
        { runId, status: 'running', startedAt: now, heartbeatAt: now, finishedAt: null, failReason: null, total: targets.length, processed: 0, synced: 0, skipped: 0, failed: [] } as never,
      );
      won = taken !== null;
    }
    if (!won) {
      const current = await this.status();
      return { started: false, job: current as ReconcileJobDoc }; // a live job is already sweeping
    }
    // fire-and-forget: the request returns immediately; progress lands on the job doc
    void this.run(runId, targets.map((t) => t._id)).catch(async (err) => {
      this.log.error(`reconcile job crashed: ${(err as Error).message}`);
      await this.jobs().updateOne({ _id: 'billing-reconcile', runId } as never, { $set: { status: 'failed', finishedAt: new Date(), failReason: (err as Error).message } }).catch(() => {});
    });
    return { started: true, job: fresh };
  }

  private async run(runId: string, orgIds: string[]): Promise<void> {
    const queue = [...orgIds];
    const worker = async () => {
      for (let orgId = queue.shift(); orgId !== undefined; orgId = queue.shift()) {
        let inc = { processed: 1, synced: 0, skipped: 0 };
        let failure: { rootOrgId: string; reason: string } | null = null;
        try {
          const outcome = await this.reconcileOne(orgId);
          if (outcome === 'applied') inc = { processed: 1, synced: 1, skipped: 0 };
          else if (outcome === 'no-sub') inc = { processed: 1, synced: 0, skipped: 1 }; // nothing at Stripe — not a sync, not a failure
          else failure = { rootOrgId: orgId, reason: outcome };
        } catch (err) {
          failure = { rootOrgId: orgId, reason: (err as Error).message };
        }
        // FENCED on runId (codex): after a stale takeover, this run's leftover workers must not touch the new doc
        await this.jobs().updateOne(
          { _id: 'billing-reconcile', runId } as never,
          {
            $inc: inc,
            $set: { heartbeatAt: new Date() },
            ...(failure ? { $push: { failed: failure } } : {}),
          } as never,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, orgIds.length || 1) }, () => worker()));
    await this.jobs().updateOne({ _id: 'billing-reconcile', runId } as never, { $set: { status: 'completed', finishedAt: new Date(), heartbeatAt: new Date() } });
  }

  /** One org's mirror ← Stripe truth (CAS-guarded; shared with the platform cancel's prompt refresh). */
  async reconcileOne(rootOrgId: string): Promise<'applied' | 'no-sub' | 'unknown-price' | 'cas-exhausted'> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const doc = await this.billing.getSubscription(rootOrgId);
      if (!doc?.stripeSubscriptionId) return 'no-sub';
      const baseline = doc.lastStripeEventTs ?? null; // CAS baseline BEFORE the retrieve
      const current = await this.stripe.retrieveSubscription(doc.stripeSubscriptionId);
      const cu = subscriptionUpdateFromStripe(current as unknown as StripeSubLike, this.stripe.priceMap, this.stripe.intervalMap);
      if (!cu) return 'unknown-price';
      const { applied } = await this.billing.applyReconciled(rootOrgId, cu, baseline);
      if (applied) {
        // Release new admissions only AFTER the mirror reflects confirmed cancellation. An ACTIVE read is not
        // proof an earlier timed-out request cannot still land, so it never releases an indeterminate fence.
        if (cu.status === 'canceled') await this.admissions.cancellationOutcome(rootOrgId, doc.stripeSubscriptionId, 'canceled');
        return 'applied';
      }
    }
    return 'cas-exhausted';
  }
}
