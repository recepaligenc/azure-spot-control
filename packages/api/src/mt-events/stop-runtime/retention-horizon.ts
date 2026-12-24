import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { MongoEventRecordsRepo } from '../event-store';
import { canonicalStopResource, type CauseGroup } from './evidence-store';
import { causeDigest } from './normalization';

const RETENTION_MS = 90 * 86400000;
interface HorizonHead extends Document {
  _id: string; orgId: string; accountId: string; resourceId: string;
  retentionHorizon?: Date; retentionPending?: boolean; retentionCursor?: string | null;
  retentionEpoch?: string;
}
/** Server-time, resource-fenced horizon. Fanout is one group per transaction; deletion is separate. */
export class StopRetentionHorizon {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {}
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Retention horizon integrity failure');
  }
  async begin(ctx: OrgContext, accountId: string, resource: string): Promise<'started' | 'pending' | 'idle'> {
    if (!/^[a-z0-9_.:-]{1,256}$/i.test(accountId)) throw new ConflictException('Invalid retention account');
    const resourceId = canonicalStopResource(resource), id = causeDigest([accountId, resourceId]);
    await this.store.ensureProvisioned(ctx.orgId);
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), heads = tenant.collection<HorizonHead>('stop_resource_heads');
      const head = await heads.findOneAndUpdate({ _id: id, orgId: ctx.orgId },
        [{ $set: { retentionCheckAt: '$$NOW' } }], { session, returnDocument: 'after' });
      if (!head) throw new ConflictException('Missing retention resource'); this.stamp(ctx, head);
      if (head.accountId !== accountId || head.resourceId !== resourceId) throw new ServiceUnavailableException('Retention resource changed');
      if (head.retentionPending) return 'pending';
      if (head.rebindPending || head.policyPending || await tenant.collection('stop_transfers').findOne({ accountId, resourceId, state: 'pending' }, { session }) ||
        await tenant.collection('stop_transfer_batches').findOne({ accountId, resourceId, phase: 'installed' }, { session })) {
        throw new ConflictException('Finish history, policy and transfer work before retention');
      }
      const groups = tenant.collection<CauseGroup>('stop_groups');
      if (await groups.findOne({ accountId, resourceId, $or: [{ pending: true }, { transferPending: true },
        { $expr: { $lt: [{ $ifNull: ['$appliedEffectSequence', 0] }, { $ifNull: ['$nextEffectSequence', 0] }] } }] }, { session }) ||
        await new MongoEventRecordsRepo(this.mongo).hasPendingStopCapture(ctx.orgId, accountId, resourceId, session)) {
        throw new ConflictException('Finish capture, projection and installed effects before retention');
      }
      const at = head.retentionCheckAt as Date;
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new ServiceUnavailableException('Missing retention server time');
      const horizon = new Date(at.getTime() - RETENTION_MS);
      const expired = await tenant.collection('stop_evidence').findOne({ accountId, resourceId,
        receivedAt: { $lt: horizon, ...(head.retentionHorizon ? { $gte: head.retentionHorizon } : {}) } }, { session });
      if (!expired) return 'idle';
      if (await tenant.collection('stop_evidence').findOne({ accountId, resourceId, assignmentSchema: { $ne: 1 } }, { session })) {
        throw new ServiceUnavailableException('Retention requires migrated evidence assignments');
      }
      const broken = await tenant.collection('stop_evidence').aggregate([
        { $match: { accountId, resourceId, receivedAt: { $lt: horizon } } },
        { $lookup: { from: tenant.collection('stop_assignments').collectionName, localField: '_id', foreignField: '_id', as: 'assignment' } },
        { $unwind: { path: '$assignment', preserveNullAndEmptyArrays: true } },
        { $match: { $expr: { $not: [{ $and: [
          { $eq: ['$assignment.orgId', ctx.orgId] }, { $eq: ['$assignment.accountId', accountId] },
          { $eq: ['$assignment.resourceId', resourceId] }, { $eq: ['$assignment.arrivalAt', '$receivedAt'] },
          { $eq: ['$assignment.arrivalGroup', '$groupId'] }, { $eq: ['$assignment.arrivalSeq', '$ingestSeq'] },
        ] }] } } }, { $limit: 1 },
      ], { session, maxTimeMS: 5000 }).next();
      if (broken) throw new ServiceUnavailableException('Retention requires complete immutable assignments');
      const epoch = causeDigest([id, horizon.toISOString()]);
      await heads.updateOne({ _id: id }, [{ $set: { retentionHorizon: horizon, retentionEpoch: epoch,
        retentionPending: true, retentionCursor: null,
        timelineFence: { $add: [{ $ifNull: ['$timelineFence', 0] }, 1] } } }], { session });
      return 'started';
    });
  }
  async step(ctx: OrgContext, accountId: string, resource: string): Promise<'progress' | 'complete' | 'idle'> {
    const resourceId = canonicalStopResource(resource), id = causeDigest([accountId, resourceId]);
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), heads = tenant.collection<HorizonHead>('stop_resource_heads');
      const head = await heads.findOneAndUpdate({ _id: id, orgId: ctx.orgId, retentionPending: true },
        { $inc: { retentionSteps: 1 } }, { session, returnDocument: 'after' });
      if (!head) return 'idle'; this.stamp(ctx, head);
      if (head.accountId !== accountId || head.resourceId !== resourceId || !(head.retentionHorizon instanceof Date) ||
        !Number.isFinite(head.retentionHorizon.getTime()) || typeof head.retentionEpoch !== 'string') throw new ServiceUnavailableException('Invalid pending retention horizon');
      const groups = tenant.collection<CauseGroup>('stop_groups');
      const group = await groups.find({ accountId, resourceId, ...(head.retentionCursor ? { _id: { $gt: head.retentionCursor } } : {}) }, { session })
        .sort({ _id: 1 }).limit(1).next();
      if (!group) {
        await heads.updateOne({ _id: id }, { $set: { retentionPending: false } }, { session }); return 'complete';
      }
      this.stamp(ctx, group);
      if (group.retentionHorizon?.getTime() !== head.retentionHorizon.getTime()) {
        const summary = await tenant.collection('stop_assignments').aggregate<{ count: number; valid: number; through: Date | null }>([
          { $match: { groupId: group._id, arrivalAt: { $lt: head.retentionHorizon } } },
          { $lookup: { from: tenant.collection('stop_evidence').collectionName, localField: '_id', foreignField: '_id', as: 'original' } },
          { $unwind: { path: '$original', preserveNullAndEmptyArrays: true } },
          { $group: { _id: null, count: { $sum: 1 }, valid: { $sum: { $cond: [{ $and: [
            { $eq: ['$original.orgId', ctx.orgId] }, { $eq: ['$original.accountId', accountId] },
            { $eq: ['$original.resourceId', resourceId] }, { $eq: ['$original.receivedAt', '$arrivalAt'] },
            { $ne: [{ $convert: { input: '$original.item.occurredAt', to: 'date', onError: null, onNull: null } }, null] },
          ] }, 1, 0] } }, through: { $max: { $convert: { input: '$original.item.occurredAt', to: 'date', onError: null, onNull: null } } } } },
        ], { session, maxTimeMS: 5000 }).next();
        if (summary && (summary.count !== summary.valid || !(summary.through instanceof Date))) throw new ServiceUnavailableException('Expired assignment context is incomplete');
        const through = summary?.through && (!group.retentionExpiredThrough || group.retentionExpiredThrough < summary.through)
          ? summary.through : group.retentionExpiredThrough;
        if (!Number.isSafeInteger(group.generation) || group.generation >= Number.MAX_SAFE_INTEGER) throw new ServiceUnavailableException('Retention generation exhausted');
        await groups.updateOne({ _id: group._id, generation: group.generation }, { $inc: { generation: 1 }, $set: {
          pending: true, dueAt: null, retentionHorizon: head.retentionHorizon, retentionGeneration: group.generation + 1,
          ...(through ? { retentionExpiredThrough: through } : {}),
        } }, { session });
        await tenant.collection<Document & { _id: string }>('stop_timeline').insertOne({ _id: causeDigest([group._id, head.retentionEpoch]),
          orgId: ctx.orgId, groupId: group._id, generation: group.generation + 1, kind: 'retention-horizon',
          horizon: head.retentionHorizon, previousPublication: group.publicationId ?? null }, { session });
      }
      await heads.updateOne({ _id: id }, { $set: { retentionCursor: group._id } }, { session }); return 'progress';
    });
  }
}
