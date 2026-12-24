import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { canonicalStopResource, type CauseGroup } from './evidence-store';
import type { AssignmentTransfer } from './assignment-types';
import type { ProjectionLease } from './projection-input';
import { StopPublicationStore, type StopPublication } from './publication-store';
import { causeDigest, defaultPolicy } from './normalization';
import type { Policy } from './types';
import { StopPolicyStore } from './policy-store';

const LEASE_MS = 6000;
interface ResourceHead extends Document {
  _id: string; orgId: string; version: number; captureFence: number; rebindPending?: boolean;
  transferOwner?: string; transferFence?: number; transferUntil?: Date;
  transferBatch?: string; transferPublicationId?: string;
  timelineFence?: number;
}
export interface TransferBatch extends Document {
  revisionIdentityVersion?: 1;
  _id: string; orgId: string; accountId: string; resourceId: string; headId: string;
  historyVersion: number; captureFence: number; timelineFence: number; policy: Policy; policyDigest: string;
  phase: 'building' | 'ready' | 'installed' | 'cleaned'; previousId: string | null;
  cursor: string | null; count: number; digest: string; installedAt?: Date;
  cleanupCursor: string | null;
}
export interface TransferPublicationLease {
  batchId: string; headId: string; owner: string; fence: number;
}
export interface TransferCandidate extends Document {
  _id: string; orgId: string; batchId: string; groupId: string; publication: StopPublication;
}

/**
 * Resource-wide atomic visibility for any number of transfer groups. Bounded candidate pages are private
 * until one head pointer commits. Cleanup only copies already visible facts to group pointers; readers
 * MUST use the resolver below (in one Mongo snapshot) while cleanup is incomplete. No product effects
 * or counters are written here, and this primitive is deliberately absent from production DI.
 */
export class StopTransferPublicationStore {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService,
    private readonly publications: StopPublicationStore) {}
  private heads(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<ResourceHead>('stop_resource_heads'); }
  private batches(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<TransferBatch>('stop_transfer_batches'); }
  private candidates(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<TransferCandidate>('stop_transfer_candidates'); }
  private groups(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CauseGroup>('stop_groups'); }
  private transfers(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<AssignmentTransfer>('stop_transfers'); }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Transfer publication integrity failure');
  }

  async begin(ctx: OrgContext, accountId: string, resource: string, owner: string,
    policy?: Policy): Promise<{ lease: TransferPublicationLease; batch: TransferBatch } | null> {
    if (!/^[a-z0-9_.:-]{1,256}$/i.test(accountId) || !/^[a-z0-9_.:-]{1,128}$/i.test(owner)) {
      throw new ConflictException('Invalid transfer coordinator identity');
    }
    const resourceId = canonicalStopResource(resource), headId = causeDigest([accountId, resourceId]);
    await this.store.ensureProvisioned(ctx.orgId);
    return this.mongo.withTransaction(async session => {
      const head = await this.heads(ctx).findOneAndUpdate({ _id: headId, orgId: ctx.orgId, retentionPending: { $ne: true },
        $expr: { $lte: [{ $ifNull: ['$transferUntil', new Date(0)] }, '$$NOW'] },
      }, [{ $set: { transferOwner: owner, transferFence: { $add: [{ $ifNull: ['$transferFence', 0] }, 1] },
        transferUntil: { $add: ['$$NOW', LEASE_MS] } } }], { session, returnDocument: 'after' });
      if (!head) return null; this.stamp(ctx, head);
      if (!Number.isSafeInteger(head.version) || !Number.isSafeInteger(head.captureFence) ||
        !Number.isSafeInteger(head.transferFence)) throw new ServiceUnavailableException('Invalid transfer resource fence');
      if (head.transferBatch) {
        const current = await this.batches(ctx).findOne({ _id: head.transferBatch }, { session });
        if (!current) throw new ServiceUnavailableException('Missing transfer batch'); this.publications.assertIdentitySchema(ctx, current);
        if (current.phase === 'installed') return { batch: current,
          lease: { batchId: current._id, headId, owner, fence: head.transferFence! } };
      }
      if (head.rebindPending) throw new ConflictException('History rebind must finish before transfer publication');
      const pending = await this.transfers(ctx).findOne({ accountId, resourceId, state: 'pending' }, { session });
      if (!pending) {
        await this.heads(ctx).updateOne({ _id: headId }, { $set: { transferUntil: new Date(0) }, $unset: { transferOwner: '' } }, { session });
        return null;
      }
      this.stamp(ctx, pending);
      const recorded = await new StopPolicyStore(this.store, this.mongo).resolve(ctx, accountId, resourceId, session);
      if (recorded && policy && causeDigest(recorded) !== causeDigest(policy)) throw new ConflictException('Transfer policy differs from the resource policy');
      const selected = recorded ?? policy ?? defaultPolicy(), policyDigest = causeDigest(selected);
      const id = causeDigest([headId, head.version, head.captureFence, head.timelineFence ?? 0, policyDigest]);
      let batch = await this.batches(ctx).findOne({ _id: id }, { session });
      if (!batch) {
        batch = { revisionIdentityVersion: 1, _id: id, orgId: ctx.orgId, accountId, resourceId, headId,
          historyVersion: head.version, captureFence: head.captureFence, timelineFence: head.timelineFence ?? 0, policy: selected, policyDigest,
          phase: 'building', previousId: head.transferPublicationId ?? null,
          cursor: null, count: 0, digest: causeDigest([]), cleanupCursor: null };
        await this.batches(ctx).insertOne(batch, { session });
      }
      this.publications.assertIdentitySchema(ctx, batch);
      await this.heads(ctx).updateOne({ _id: headId }, { $set: { transferBatch: id } }, { session });
      return { batch, lease: { batchId: id, headId, owner, fence: head.transferFence! } };
    });
  }

  private async fence(ctx: OrgContext, lease: TransferPublicationLease, session: ClientSession,
    cleanup = false): Promise<{ head: ResourceHead; batch: TransferBatch }> {
    const batch = await this.batches(ctx).findOne({ _id: lease.batchId }, { session });
    if (!batch || batch.headId !== lease.headId) throw new ConflictException('Missing transfer coordinator batch');
    this.publications.assertIdentitySchema(ctx, batch);
    const head = await this.heads(ctx).findOneAndUpdate({ _id: lease.headId, orgId: ctx.orgId,
      transferBatch: batch._id, transferOwner: lease.owner, transferFence: lease.fence, policyPending: { $ne: true }, retentionPending: { $ne: true },
      ...(cleanup ? {} : { version: batch.historyVersion, captureFence: batch.captureFence, rebindPending: { $ne: true } }),
      $expr: { $and: [{ $gt: ['$transferUntil', '$$NOW'] }, ...(cleanup ? [] : [
        { $eq: [{ $ifNull: ['$timelineFence', 0] }, batch.timelineFence] },
      ])] },
    }, [{ $set: { transferUntil: { $add: ['$$NOW', LEASE_MS] } } }], { session, returnDocument: 'after' });
    if (!head) throw new ConflictException('Transfer coordinator expired or resource superseded');
    this.stamp(ctx, head); return { head, batch };
  }

  async renew(ctx: OrgContext, lease: TransferPublicationLease): Promise<void> {
    await this.mongo.withTransaction(async session => { await this.fence(ctx, lease, session); });
  }

  async release(ctx: OrgContext, lease: TransferPublicationLease): Promise<void> {
    await this.heads(ctx).updateOne({ _id: lease.headId, orgId: ctx.orgId, transferBatch: lease.batchId,
      transferOwner: lease.owner, transferFence: lease.fence },
    { $set: { transferUntil: new Date(0) }, $unset: { transferOwner: '' } });
  }

  /** Exactly the next affected group; callers derive it using claimTransfer and the existing bounded runner. */
  async nextGroup(ctx: OrgContext, lease: TransferPublicationLease): Promise<string | null> {
    return this.mongo.withTransaction(async session => {
      const { batch } = await this.fence(ctx, lease, session);
      if (batch.phase !== 'building') return null;
      const group = await this.groups(ctx).find({ accountId: batch.accountId, resourceId: batch.resourceId,
        transferPending: true, ...(batch.cursor ? { _id: { $gt: batch.cursor } } : {}),
      }, { session }).sort({ _id: 1 }).limit(1).next();
      if (group) this.stamp(ctx, group);
      return group?._id ?? null;
    });
  }

  async add(ctx: OrgContext, lease: TransferPublicationLease, groupLease: ProjectionLease): Promise<TransferCandidate> {
    if (!groupLease.transfer) throw new ConflictException('A transfer projection lease is required');
    const committed = await this.mongo.withTransaction(async session => {
      const { batch } = await this.fence(ctx, lease, session);
      const prior = await this.candidates(ctx).findOne({ _id: causeDigest([batch._id, groupLease.groupId]) }, { session });
      if (prior) {
        this.stamp(ctx, prior); this.publications.assertIdentitySchema(ctx, prior.publication);
        if (prior.publication.generation !== groupLease.generation) throw new ConflictException('Transfer candidate generation changed');
      }
      return prior;
    });
    if (committed) return committed;
    const publication = await this.publications.candidate(ctx, groupLease);
    return this.mongo.withTransaction(async session => {
      const { batch } = await this.fence(ctx, lease, session);
      const id = causeDigest([batch._id, groupLease.groupId]);
      const prior = await this.candidates(ctx).findOne({ _id: id }, { session });
      if (prior) { this.stamp(ctx, prior); this.publications.assertIdentitySchema(ctx, prior.publication); return prior; }
      if (batch.phase !== 'building' || publication.accountId !== batch.accountId || publication.resourceId !== batch.resourceId ||
        publication.policyDigest !== batch.policyDigest) throw new ConflictException('Transfer candidate scope/policy changed');
      const next = await this.groups(ctx).find({ accountId: batch.accountId, resourceId: batch.resourceId,
        transferPending: true, ...(batch.cursor ? { _id: { $gt: batch.cursor } } : {}),
      }, { session }).sort({ _id: 1 }).limit(1).next();
      if (!next || next._id !== groupLease.groupId) throw new ConflictException('Transfer candidates must cover every group in order');
      this.stamp(ctx, next);
      // A write, not a snapshot read: concurrent lease takeover or expiry cannot admit a stale candidate.
      const group = await this.groups(ctx).findOneAndUpdate({ _id: groupLease.groupId, orgId: ctx.orgId,
        generation: groupLease.generation, transferPending: true, owner: groupLease.owner, fence: groupLease.fence,
        $expr: { $gt: ['$leaseUntil', '$$NOW'] },
      }, { $inc: { transferCandidateChecks: 1 } }, { session, returnDocument: 'after' });
      if (!group) throw new ConflictException('Transfer candidate lease superseded'); this.stamp(ctx, group);
      if (!Number.isSafeInteger(batch.count) || batch.count >= Number.MAX_SAFE_INTEGER) throw new ServiceUnavailableException('Transfer candidate count exhausted');
      const candidate: TransferCandidate = { _id: id, orgId: ctx.orgId, batchId: batch._id, groupId: group._id, publication };
      await this.candidates(ctx).insertOne(candidate, { session });
      await this.batches(ctx).updateOne({ _id: batch._id }, { $set: { cursor: group._id,
        count: batch.count + 1, digest: causeDigest([batch.digest, candidate]) } }, { session });
      return candidate;
    });
  }

  async seal(ctx: OrgContext, lease: TransferPublicationLease): Promise<void> {
    await this.mongo.withTransaction(async session => {
      const { batch } = await this.fence(ctx, lease, session);
      if (batch.phase === 'ready') return;
      if (batch.phase !== 'building' || batch.count < 1) throw new ConflictException('Transfer manifest is incomplete');
      const remaining = await this.groups(ctx).findOne({ accountId: batch.accountId, resourceId: batch.resourceId,
        transferPending: true, ...(batch.cursor ? { _id: { $gt: batch.cursor } } : {}),
      }, { session });
      if (remaining) throw new ConflictException('Transfer manifest has uncovered groups');
      await this.batches(ctx).updateOne({ _id: batch._id }, { $set: { phase: 'ready' } }, { session });
    });
  }

  /** The only visibility commit: readers see all old contributions, or all corrected contributions. */
  async install(ctx: OrgContext, lease: TransferPublicationLease): Promise<TransferBatch> {
    return this.mongo.withTransaction(async session => {
      const prior = await this.batches(ctx).findOne({ _id: lease.batchId }, { session });
      if (prior) { this.publications.assertIdentitySchema(ctx, prior); if (prior.phase === 'installed' || prior.phase === 'cleaned') return prior; }
      const { batch } = await this.fence(ctx, lease, session);
      if (batch.phase !== 'ready') throw new ConflictException('Transfer manifest is not sealed');
      const head = await this.heads(ctx).findOneAndUpdate({ _id: lease.headId, orgId: ctx.orgId },
        [{ $set: { transferPublicationId: batch._id, transferInstalledAt: '$$NOW' } }], { session, returnDocument: 'after' });
      if (!head) throw new ConflictException('Transfer resource disappeared');
      const installed: TransferBatch = { ...batch, phase: 'installed', installedAt: head.transferInstalledAt as Date };
      await this.batches(ctx).replaceOne({ _id: batch._id }, installed, { session }); return installed;
    });
  }

  /** Caller passes the same session across all groups/count pages, so the head cannot switch mid-read. */
  async current(ctx: OrgContext, groupId: string, session: ClientSession): Promise<StopPublication | null> {
    const group = await this.groups(ctx).findOne({ _id: groupId }, { session });
    if (!group) return null; this.stamp(ctx, group);
    const head = await this.heads(ctx).findOne({ _id: causeDigest([group.accountId, group.resourceId]) }, { session });
    if (!head) throw new ServiceUnavailableException('Missing transfer visibility head'); this.stamp(ctx, head);
    let candidate: TransferCandidate | null = null;
    let installedAt: Date | undefined;
    if (head.transferPublicationId) {
      const batch = await this.batches(ctx).findOne({ _id: head.transferPublicationId }, { session });
      if (!batch || (batch.phase !== 'installed' && batch.phase !== 'cleaned')) throw new ServiceUnavailableException('Invalid visible transfer batch');
      this.publications.assertIdentitySchema(ctx, batch);
      installedAt = batch.installedAt;
      candidate = await this.candidates(ctx).findOne({ batchId: batch._id, groupId }, { session });
      if (candidate) {
        this.stamp(ctx, candidate); this.stamp(ctx, candidate.publication);
        if (candidate.publication.groupId !== groupId || candidate.publication.accountId !== group.accountId ||
          candidate.publication.resourceId !== group.resourceId) throw new ServiceUnavailableException('Transfer candidate scope changed');
      }
    }
    const publication = group.publicationId ? await this.store.for(ctx.orgId).collection<StopPublication>('stop_publications')
      .findOne({ _id: group.publicationId as string }, { session }) : null;
    if (publication) this.stamp(ctx, publication);
    if (candidate && (!publication || candidate.publication.generation >= publication.generation)) {
      this.publications.assertIdentitySchema(ctx, candidate.publication);
      return { ...candidate.publication, installedAt: installedAt! };
    }
    if (publication) this.publications.assertIdentitySchema(ctx, publication);
    return publication;
  }

  /** One group or one receipt per transaction. A later arrival stays pending; a newer rebind stays blocked. */
  async cleanup(ctx: OrgContext, lease: TransferPublicationLease): Promise<'progress' | 'complete'> {
    return this.mongo.withTransaction(async session => {
      const { batch, head } = await this.fence(ctx, lease, session, true);
      if (batch.phase === 'cleaned') return 'complete';
      if (batch.phase !== 'installed' || head.transferPublicationId !== batch._id) throw new ConflictException('Transfer batch is not current');
      const candidate = await this.candidates(ctx).find({ batchId: batch._id,
        ...(batch.cleanupCursor ? { groupId: { $gt: batch.cleanupCursor } } : {}),
      }, { session }).sort({ groupId: 1 }).limit(1).next();
      if (candidate) {
        this.stamp(ctx, candidate);
        this.publications.assertIdentitySchema(ctx, candidate.publication);
        const publication = { ...candidate.publication, installedAt: batch.installedAt! };
        const group = await this.groups(ctx).findOne({ _id: candidate.groupId }, { session });
        if (!group) throw new ServiceUnavailableException('Missing transfer cleanup group'); this.stamp(ctx, group);
        if (group.generation < publication.generation ||
          ((group.nextEffectSequence as number | undefined) ?? 0) !== publication.sequenceStart - 1) {
          throw new ConflictException('Transfer cleanup group changed');
        }
        if (head.rebindPending) throw new ConflictException('History rebind must finish before transfer cleanup');
        const newerTransfer = await this.transfers(ctx).findOne({ accountId: batch.accountId, resourceId: batch.resourceId,
          state: 'pending', historyVersion: { $gt: batch.historyVersion },
          $or: [{ 'from.groupId': group._id }, { 'to.groupId': group._id }],
        }, { session });
        if (newerTransfer) this.stamp(ctx, newerTransfer);
        await this.store.for(ctx.orgId).collection<StopPublication>('stop_publications').insertOne(publication, { session });
        await this.groups(ctx).updateOne({ _id: group._id, orgId: ctx.orgId }, { $set: {
          publicationId: publication._id, projectedGeneration: publication.generation,
          nextEffectSequence: publication.sequenceEnd, dueAt: publication.nextDueAt, publishedAt: batch.installedAt,
          pending: group.generation !== publication.generation || newerTransfer !== null,
          transferPending: newerTransfer !== null,
          leaseUntil: new Date(0),
        }, $unset: { owner: '' } }, { session });
        await this.batches(ctx).updateOne({ _id: batch._id }, { $set: { cleanupCursor: candidate.groupId } }, { session });
        return 'progress';
      }
      const receipt = await this.transfers(ctx).findOne({ accountId: batch.accountId, resourceId: batch.resourceId,
        state: 'pending', historyVersion: { $lte: batch.historyVersion } }, { session });
      if (receipt) {
        this.stamp(ctx, receipt);
        await this.transfers(ctx).updateOne({ _id: receipt._id, state: 'pending' },
          { $set: { state: 'installed', publicationBatch: batch._id } }, { session });
        return 'progress';
      }
      await this.batches(ctx).updateOne({ _id: batch._id }, { $set: { phase: 'cleaned' } }, { session });
      await this.heads(ctx).updateOne({ _id: lease.headId },
        { $set: { transferUntil: new Date(0) }, $unset: { transferOwner: '' } }, { session });
      return 'complete';
    });
  }
}
