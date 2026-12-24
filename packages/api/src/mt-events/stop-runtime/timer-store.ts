import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import type { CauseGroup } from './evidence-store';
import type { StopPublication } from './publication-store';
import { causeDigest } from './normalization';

export interface StopTimerFiring extends Document {
  _id: string; orgId: string; groupId: string; generation: number;
  kind: 'timer'; publicationId: string; dueAt: Date; firedAt: Date;
}
type TimerResult = { outcome: 'fired' | 'duplicate'; firing: StopTimerFiring } |
  { outcome: 'idle' | 'waiting' | 'blocked' };
interface ResourceHead extends Document { _id: string; orgId: string; version: number; rebindPending?: boolean }

/** Durable due-work discovery, not an effect writer. It remains a local opt-in until full runtime cutover. */
export class StopTimerStore {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {}
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop timer integrity failure');
  }

  async fireDue(ctx: OrgContext, groupId: string, publicationId: string): Promise<TimerResult> {
    if (![groupId, publicationId].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))) {
      throw new ConflictException('Invalid stop timer identity');
    }
    await this.store.ensureProvisioned(ctx.orgId);
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), timeline = tenant.collection<StopTimerFiring>('stop_timeline');
      const id = causeDigest([groupId, publicationId, 'timer']);
      const prior = await timeline.findOne({ _id: id }, { session });
      if (prior) { this.stamp(ctx, prior); return { outcome: 'duplicate', firing: prior }; }
      const groups = tenant.collection<CauseGroup>('stop_groups');
      const group = await groups.findOne({ _id: groupId }, { session });
      if (!group) return { outcome: 'idle' }; this.stamp(ctx, group);
      if (group.publicationId !== publicationId || group.pending || group.projectedGeneration !== group.generation) return { outcome: 'idle' };
      if (group.transferPending) return { outcome: 'blocked' };
      if (group.dueAt == null) return { outcome: 'idle' };
      if (!(group.dueAt instanceof Date) || !Number.isFinite(group.dueAt.getTime())) throw new ServiceUnavailableException('Invalid stop deadline');
      const publication = await tenant.collection<StopPublication>('stop_publications').findOne({ _id: publicationId }, { session });
      if (!publication) throw new ServiceUnavailableException('Missing timer publication'); this.stamp(ctx, publication);
      if (publication.groupId !== groupId || publication.generation !== group.generation ||
        publication.accountId !== group.accountId || publication.resourceId !== group.resourceId ||
        !(publication.nextDueAt instanceof Date) || publication.nextDueAt.getTime() !== group.dueAt.getTime()) {
        throw new ServiceUnavailableException('Stop timer publication changed');
      }
      if (!Number.isSafeInteger(group.generation) || group.generation >= Number.MAX_SAFE_INTEGER) {
        throw new ServiceUnavailableException('Stop timer generation exhausted');
      }
      const heads = tenant.collection<ResourceHead>('stop_resource_heads');
      const headId = causeDigest([group.accountId, group.resourceId]);
      const observed = await heads.findOne({ _id: headId }, { session });
      if (!observed) throw new ServiceUnavailableException('Missing stop timer resource'); this.stamp(ctx, observed);
      if (observed.rebindPending || observed.policyPending) return { outcome: 'blocked' };
      // Every timeline mutation shares the resource write fence with capture, rebind and transfer install.
      // The deadline is compared to Mongo server time, never the caller's wall clock.
      const head = await heads.findOneAndUpdate({ _id: headId, orgId: ctx.orgId, version: observed.version,
        rebindPending: { $ne: true }, policyPending: { $ne: true }, $expr: { $gte: ['$$NOW', group.dueAt] },
      }, [{ $set: { timelineFence: { $add: [{ $ifNull: ['$timelineFence', 0] }, 1] }, timelineAt: '$$NOW' } }],
      { session, returnDocument: 'after' });
      if (!head) return { outcome: 'waiting' }; this.stamp(ctx, head);
      if (!Number.isSafeInteger(head.timelineFence)) throw new ServiceUnavailableException('Stop timeline fence exhausted');
      const changed = await groups.updateOne({ _id: groupId, orgId: ctx.orgId, generation: group.generation,
        publicationId, pending: false, transferPending: { $ne: true }, dueAt: group.dueAt,
      }, { $inc: { generation: 1 }, $set: { pending: true, dueAt: null } }, { session });
      if (changed.matchedCount !== 1) throw new ConflictException('Stop timer superseded');
      const firing: StopTimerFiring = { _id: id, orgId: ctx.orgId, groupId, generation: group.generation + 1,
        kind: 'timer', publicationId, dueAt: group.dueAt, firedAt: head.timelineAt as Date };
      await timeline.insertOne(firing, { session }); return { outcome: 'fired', firing };
    });
  }
}
