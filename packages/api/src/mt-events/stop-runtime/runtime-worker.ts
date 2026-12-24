import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import type { Document } from 'mongodb';
import type { MongoService } from '../../mongo/mongo.service';
import type { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { DurableCauseStore, canonicalStopResource, type CauseGroup } from './evidence-store';
import { ProjectionInputStore, type ProjectionLease } from './projection-input';
import { PagedStopStructure } from './paged-structure';
import { PagedStopLineage } from './paged-lineage';
import { PagedStopReplay } from './paged-replay';
import { StopPublicationStore } from './publication-store';
import { StopRebindStore } from './rebind-store';
import { StopTransferPublicationStore, type TransferBatch } from './transfer-publication';
import { StopTimerStore } from './timer-store';
import { StopPolicyStore } from './policy-store';
import { StopRetentionHorizon } from './retention-horizon';
import type { AssignmentTransfer } from './assignment-types';
import { causeDigest } from './normalization';

type Work = 'history' | 'transfer' | 'projection' | 'timer' | 'policy' | 'retention';
type Step = { outcome: 'idle' | 'progress' | 'contended'; work?: Work };
export interface StopRuntimePass {
  outcome: 'idle' | 'budget-exhausted' | 'contended' | 'blocked'; steps: number; lastWork?: Work;
}

/**
 * Explicit local composition. No scheduler, production DI, cloud operation, marker/audit/notification
 * writer or public policy-management route is installed here. Each pass resumes the existing durable phases;
 * exhausting a budget leaves discoverable work and is never reported as successful completion.
 */
export class StopRuntimeWorker {
  private readonly input: ProjectionInputStore;
  private readonly replay: PagedStopReplay;
  private readonly publications: StopPublicationStore;
  private readonly rebind: StopRebindStore;
  private readonly transfers: StopTransferPublicationStore;
  private readonly timers: StopTimerStore;
  private readonly policies: StopPolicyStore;
  private readonly retention: StopRetentionHorizon;
  constructor(private readonly store: OrgStore, mongo: MongoService) {
    this.input = new ProjectionInputStore(store, mongo);
    this.replay = new PagedStopReplay(store, this.input, new PagedStopStructure(store, this.input), new PagedStopLineage(store, this.input));
    this.publications = new StopPublicationStore(store, this.input);
    this.rebind = new StopRebindStore(store, mongo, new DurableCauseStore(store, mongo));
    this.transfers = new StopTransferPublicationStore(store, mongo, this.publications);
    this.timers = new StopTimerStore(store, mongo);
    this.policies = new StopPolicyStore(store, mongo);
    this.retention = new StopRetentionHorizon(store, mongo);
  }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Runtime work integrity failure');
  }
  private scope(ctx: OrgContext, row: Document & { orgId: string }) {
    this.stamp(ctx, row);
    if (typeof row.accountId !== 'string' || !/^[a-z0-9_.:-]{1,256}$/i.test(row.accountId) ||
      typeof row.resourceId !== 'string') {
      throw new ServiceUnavailableException('Runtime resource scope requires trusted adoption');
    }
    try {
      if (canonicalStopResource(row.resourceId) !== row.resourceId) throw new Error('noncanonical');
    } catch { throw new ServiceUnavailableException('Invalid runtime resource scope'); }
    return { accountId: row.accountId, resourceId: row.resourceId };
  }

  async drain(ctx: OrgContext, owner: string, budget: { maxSteps: number; maxDurationMs: number }): Promise<StopRuntimePass> {
    if (!/^[a-z0-9_.:-]{1,128}$/i.test(owner) || !Number.isSafeInteger(budget.maxSteps) || budget.maxSteps < 1 || budget.maxSteps > 128 ||
      !Number.isSafeInteger(budget.maxDurationMs) || budget.maxDurationMs < 1 || budget.maxDurationMs > 10000) {
      throw new ConflictException('Invalid stop runtime budget or owner');
    }
    const start = performance.now();
    await this.store.ensureProvisioned(ctx.orgId);
    let steps = 0, lastWork: Work | undefined;
    while (steps < budget.maxSteps && performance.now() - start < budget.maxDurationMs) {
      try {
        const result = await this.step(ctx, owner); steps++;
        if (result.work) lastWork = result.work;
        if (result.outcome !== 'progress') return { outcome: result.outcome, steps, ...(lastWork ? { lastWork } : {}) };
      } catch (error) {
        if (error instanceof ConflictException || error instanceof ServiceUnavailableException) {
          return { outcome: error instanceof ConflictException ? 'contended' : 'blocked', steps: steps + 1,
            ...(lastWork ? { lastWork } : {}) };
        }
        throw error; // infrastructure failures stay visible; pending generations remain untouched
      }
    }
    return { outcome: 'budget-exhausted', steps, ...(lastWork ? { lastWork } : {}) };
  }

  private async prepare(ctx: OrgContext, lease: ProjectionLease): Promise<boolean> {
    const job = await this.input.begin(ctx, lease);
    if (job.phase !== 'input-ready') { await this.input.next(ctx, lease); return false; }
    if ((await this.replay.advance(ctx, lease)).phase !== 'replay-ready') return false;
    return (await this.publications.stage(ctx, lease)).phase === 'ready';
  }

  private async step(ctx: OrgContext, owner: string): Promise<Step> {
    const tenant = this.store.for(ctx.orgId);
    const retention = await tenant.collection<Document & { _id: string; orgId: string }>('stop_resource_heads')
      .find({ retentionPending: true }).sort({ _id: 1 }).limit(1).next();
    if (retention) {
      const scope = this.scope(ctx, retention);
      if (retention._id !== causeDigest([scope.accountId, scope.resourceId])) throw new ServiceUnavailableException('Runtime retention head scope changed');
      await this.retention.step(ctx, scope.accountId, scope.resourceId); return { outcome: 'progress', work: 'retention' };
    }
    const policy = await tenant.collection<Document & { _id: string; orgId: string }>('stop_resource_heads')
      .find({ policyPending: true }).sort({ _id: 1 }).limit(1).next();
    if (policy) {
      const scope = this.scope(ctx, policy);
      if (policy._id !== causeDigest([scope.accountId, scope.resourceId])) throw new ServiceUnavailableException('Runtime policy head scope changed');
      await this.policies.step(ctx, scope.accountId, scope.resourceId); return { outcome: 'progress', work: 'policy' };
    }
    const head = await tenant.collection<Document & { _id: string; orgId: string }>('stop_resource_heads')
      .find({ rebindPending: true }).sort({ _id: 1 }).limit(1).next();
    if (head) {
      const scope = this.scope(ctx, head);
      if (head._id !== causeDigest([scope.accountId, scope.resourceId])) throw new ServiceUnavailableException('Runtime resource head changed');
      await this.rebind.step(ctx, scope.accountId, scope.resourceId); return { outcome: 'progress', work: 'history' };
    }
    // Finish an already visible batch even after its last pending receipt was acknowledged.
    const installed = await tenant.collection<TransferBatch>('stop_transfer_batches').find({ phase: 'installed' }).sort({ _id: 1 }).limit(1).next();
    const receipt = installed ? null : await tenant.collection<AssignmentTransfer>('stop_transfers')
      .find({ state: 'pending' }).sort({ _id: 1 }).limit(1).next();
    const transfer = installed ?? receipt;
    if (transfer) {
      const scope = this.scope(ctx, transfer);
      const claimed = await this.transfers.begin(ctx, scope.accountId, scope.resourceId, owner);
      if (!claimed) return { outcome: 'contended', work: 'transfer' };
      const { lease, batch } = claimed;
      try {
        if (batch.phase === 'installed') await this.transfers.cleanup(ctx, lease);
        else if (batch.phase === 'ready') await this.transfers.install(ctx, lease);
        else {
          const groupId = await this.transfers.nextGroup(ctx, lease);
          if (!groupId) await this.transfers.seal(ctx, lease);
          else {
            const groupLease = await this.input.claimTransfer(ctx, groupId, owner);
            if (!groupLease) return { outcome: 'contended', work: 'transfer' };
            try {
              await this.transfers.renew(ctx, lease);
              if (await this.prepare(ctx, groupLease)) await this.transfers.add(ctx, lease, groupLease);
            } finally { await this.input.release(ctx, groupLease); }
          }
        }
        return { outcome: 'progress', work: 'transfer' };
      } finally { await this.transfers.release(ctx, lease); }
    }
    const due = await tenant.collection<CauseGroup>('stop_groups').find({ pending: false, transferPending: { $ne: true }, dueAt: { $type: 'date' },
      $expr: { $lte: ['$dueAt', '$$NOW'] },
    }).sort({ dueAt: 1, _id: 1 }).limit(1).next();
    if (due) {
      this.stamp(ctx, due);
      if (typeof due.publicationId !== 'string') throw new ServiceUnavailableException('Missing due runtime publication');
      const result = await this.timers.fireDue(ctx, due._id, due.publicationId);
      return { outcome: result.outcome === 'blocked' ? 'contended' : 'progress', work: 'timer' };
    }
    const cursors = tenant.collection<Document & { _id: string; orgId: string }>('stop_runtime_cursors');
    const cursor = await cursors.findOne({ _id: 'projection' } as never);
    if (cursor) this.stamp(ctx, cursor);
    const groups = tenant.collection<CauseGroup>('stop_groups');
    const pending = { pending: true, transferPending: { $ne: true } };
    let group = await groups.find({ ...pending, ...(typeof cursor?.after === 'string' ? { _id: { $gt: cursor.after } } : {}) })
      .sort({ _id: 1 }).limit(1).next();
    if (!group && cursor?.after) group = await groups.find(pending).sort({ _id: 1 }).limit(1).next();
    if (group) {
      this.stamp(ctx, group);
      await cursors.updateOne({ _id: 'projection' } as never, { $set: { orgId: ctx.orgId, after: group._id } }, { upsert: true });
      const lease = await this.input.claim(ctx, group._id, owner);
      if (!lease) return { outcome: 'contended', work: 'projection' };
      try { if (await this.prepare(ctx, lease)) await this.publications.install(ctx, lease); }
      finally { await this.input.release(ctx, lease); }
      return { outcome: 'progress', work: 'projection' };
    }
    if (await groups.findOne({ pending: true, transferPending: true })) {
      throw new ServiceUnavailableException('Transfer work has no discoverable receipt');
    }
    return { outcome: 'idle' };
  }
}
