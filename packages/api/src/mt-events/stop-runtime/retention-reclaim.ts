import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore, type TenantCollection } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { MongoEventRecordsRepo } from '../event-store';
import { type CapturedCause, type CauseGroup, type ExpiredCauseReceipt } from './evidence-store';
import type { EvidenceAssignment } from './assignment-types';
import { ProjectionInputStore, type ProjectionInputJob } from './projection-input';
import { StopPublicationStore } from './publication-store';
import { StopTransferPublicationStore } from './transfer-publication';
import { causeDigest } from './normalization';

/** One bounded reclamation step; source payloads never use an independent TTL. */
export class StopRetentionReclaim {
  private readonly visibility: StopTransferPublicationStore;
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {
    this.visibility = new StopTransferPublicationStore(store, mongo, new StopPublicationStore(store, new ProjectionInputStore(store, mongo)));
  }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Retention reclamation integrity failure');
  }
  async step(ctx: OrgContext, groupId: string): Promise<'progress' | 'complete' | 'blocked' | 'idle'> {
    if (!/^[a-f0-9]{64}$/.test(groupId)) throw new ConflictException('Invalid reclamation group');
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), groups = tenant.collection<CauseGroup>('stop_groups');
      const prior = await groups.findOne({ _id: groupId }, { session });
      if (!prior) return 'idle'; this.stamp(ctx, prior);
      if (!prior.retentionHorizon) return 'idle';
      const head = await tenant.collection<Document & { _id: string; orgId: string }>('stop_resource_heads')
        .findOneAndUpdate({ _id: causeDigest([prior.accountId, prior.resourceId]), orgId: ctx.orgId },
          [{ $set: { retentionReclaimAt: '$$NOW', retentionReclaimFence: { $add: [{ $ifNull: ['$retentionReclaimFence', 0] }, 1] } } }],
          { session, returnDocument: 'after' });
      if (!head) throw new ServiceUnavailableException('Missing reclamation resource fence'); this.stamp(ctx, head);
      if (head.accountId !== prior.accountId || head.resourceId !== prior.resourceId || !(prior.retentionHorizon instanceof Date) ||
        !(head.retentionReclaimAt instanceof Date) || prior.retentionHorizon.getTime() > head.retentionReclaimAt.getTime() - 90 * 86400000 ||
        !Number.isSafeInteger(prior.retentionGeneration)) throw new ServiceUnavailableException('Invalid reclamation horizon');
      const scope = { accountId: prior.accountId, resourceId: prior.resourceId };
      if (head.retentionPending || head.policyPending || head.rebindPending ||
        await groups.findOne({ ...scope, $or: [{ pending: true }, { transferPending: true },
          { $expr: { $lt: [{ $ifNull: ['$appliedEffectSequence', 0] }, { $ifNull: ['$nextEffectSequence', 0] }] } }] }, { session }) ||
        await tenant.collection('stop_transfer_batches').findOne({ ...scope, phase: 'installed' }, { session }) ||
        await tenant.collection('stop_transfers').findOne({ ...scope, state: 'pending' }, { session }) ||
        await new MongoEventRecordsRepo(this.mongo).hasPendingStopCapture(ctx.orgId, prior.accountId, prior.resourceId, session)) return 'blocked';
      const publication = await this.visibility.current(ctx, groupId, session);
      if (!publication || publication.generation < Number(prior.retentionGeneration) ||
        publication.retentionHorizon?.getTime() !== prior.retentionHorizon.getTime()) return 'blocked';
      const jobs = tenant.collection<ProjectionInputJob>('stop_jobs');
      const job = await jobs.find({ groupId, generation: { $lt: Number(prior.retentionGeneration) }, rawReclaimed: { $ne: true } }, { session })
        .sort({ generation: 1 }).limit(1).next();
      if (job) {
        this.stamp(ctx, job);
        if (job._id === publication.replayId || await tenant.collection('stop_effects').findOne({ sourceId: publication._id,
          kind: 'stop-revision', 'snapshotRef.epoch': job._id }, { session })) throw new ServiceUnavailableException('Current publication still references an expired epoch');
        const structures = tenant.collection<Document & { _id: string; orgId: string }>('stop_structure_jobs');
        const structure = await structures.find({ inputId: job._id }, { session }).sort({ _id: 1 }).limit(1).next();
        const removePage = async (name: TenantCollection, filter: Document) => {
          const collection = tenant.collection<Document & { _id: string; orgId: string }>(name);
          const rows = await collection.find(filter, { session }).sort({ _id: 1 }).limit(64).toArray();
          for (const row of rows) this.stamp(ctx, row);
          if (!rows.length) return false;
          await collection.deleteMany({ _id: { $in: rows.map(row => row._id) } }, { session }); return true;
        };
        if (structure) {
          this.stamp(ctx, structure);
          // References from historical coverage-limited summaries are explicit, not replayable inputs.
          // A reconstructible current summary may never lose the member pages it advertises.
          const liveRef = await tenant.collection('stop_effects').aggregate([
            { $match: { sourceId: publication._id, kind: 'stop-revision' } },
            { $lookup: { from: tenant.collection('stop_revisions').collectionName,
              let: { epoch: '$snapshotRef.epoch', key: '$snapshotRef.key', revision: '$snapshotRef.revision' },
              pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$epoch', '$$epoch'] }, { $eq: ['$key', '$$key'] }, { $eq: ['$seq', '$$revision'] }] } } }], as: 'revision' } },
            { $unwind: '$revision' },
            { $match: { 'revision.snapshot.membersRef.jobId': structure._id, 'revision.snapshot.coverage.status': { $ne: 'limited' } } }, { $limit: 1 },
          ], { session, maxTimeMS: 5000 }).next();
          if (liveRef) throw new ServiceUnavailableException('Current retained summary still references expired member pages');
          for (const name of ['stop_structure_items', 'stop_members', 'stop_partitions'] as const) {
            if (await removePage(name, { jobId: structure._id })) return 'progress';
          }
          await structures.deleteOne({ _id: structure._id }, { session }); return 'progress';
        }
        if (await removePage('stop_input_pages', { jobId: job._id })) return 'progress';
        await jobs.updateOne({ _id: job._id }, { $set: { rawReclaimed: true, reclaimedHorizon: prior.retentionHorizon } }, { session });
        return 'progress';
      }
      const assignments = tenant.collection<EvidenceAssignment>('stop_assignments');
      const assigned = await assignments.find({ groupId, arrivalAt: { $lt: prior.retentionHorizon } }, { session }).sort({ _id: 1 }).limit(1).next();
      if (assigned) {
        this.stamp(ctx, assigned);
        const evidence = tenant.collection<CapturedCause>('stop_evidence'), original = await evidence.findOne({ _id: assigned._id }, { session });
        if (!original) throw new ServiceUnavailableException('Missing expired original evidence'); this.stamp(ctx, original);
        if (assigned.accountId !== prior.accountId || assigned.resourceId !== prior.resourceId || original.accountId !== prior.accountId ||
          original.resourceId !== prior.resourceId || original.receivedAt.getTime() !== assigned.arrivalAt!.getTime() ||
          original.groupId !== assigned.arrivalGroup || original.ingestSeq !== assigned.arrivalSeq) throw new ServiceUnavailableException('Expired evidence assignment changed');
        const receipt: ExpiredCauseReceipt = { _id: original._id, orgId: ctx.orgId, ...scope, digest: original.digest,
          receivedAt: original.receivedAt, horizon: prior.retentionHorizon };
        await tenant.collection<ExpiredCauseReceipt>('stop_capture_receipts').insertOne(receipt, { session });
        await evidence.deleteOne({ _id: original._id }, { session }); await assignments.deleteOne({ _id: assigned._id }, { session });
        return 'progress';
      }
      await groups.updateOne({ _id: groupId }, { $set: { reclaimedHorizon: prior.retentionHorizon } }, { session });
      return 'complete';
    });
  }
}
