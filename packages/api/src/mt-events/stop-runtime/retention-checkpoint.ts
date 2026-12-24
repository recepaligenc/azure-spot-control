import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { MongoEventRecordsRepo } from '../event-store';
import type { CauseGroup } from './evidence-store';
import { causeDigest } from './normalization';
import { ProjectionInputStore } from './projection-input';
import { StopPublicationStore } from './publication-store';
import { StopTransferPublicationStore } from './transfer-publication';

const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export interface StopRetentionCheckpoint extends Document {
  _id: string; orgId: string; groupId: string; horizon: Date; checkedAt: Date;
  generation: number; projectedGeneration: number; publicationId: string | null;
  publicationDigest: string | null; policyDigest: string | null; mirrorVersion: number | null;
  oldestReceivedAt: Date | null; status: 'no-expired-input' | 'retention-lag';
  blockers: string[]; deletionEligible: false;
}

/**
 * First retention phase: a compact durable checkpoint, before ANY horizon cutover or reclamation.
 * There is deliberately no delete method. Pending effects and immutable page references cannot be
 * bypassed with a receipt-time TTL. A later cutover/reclamation phase must discharge these blockers.
 */
export class StopRetentionCheckpoints {
  private readonly visibility: StopTransferPublicationStore;
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {
    const publications = new StopPublicationStore(store, new ProjectionInputStore(store, mongo));
    this.visibility = new StopTransferPublicationStore(store, mongo, publications);
  }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop retention checkpoint integrity failure');
  }
  async inspect(ctx: OrgContext, groupId: string): Promise<StopRetentionCheckpoint> {
    if (!/^[a-f0-9]{64}$/.test(groupId)) throw new ConflictException('Invalid retention group');
    await this.store.ensureProvisioned(ctx.orgId);
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), groups = tenant.collection<CauseGroup>('stop_groups');
      const prior = await groups.findOne({ _id: groupId }, { session });
      if (!prior) throw new ConflictException('Missing retention group'); this.stamp(ctx, prior);
      const head = await tenant.collection<Document & { _id: string; orgId: string }>('stop_resource_heads')
        .findOneAndUpdate({ _id: causeDigest([prior.accountId, prior.resourceId]), orgId: ctx.orgId },
          [{ $set: { retentionCheckedAt: '$$NOW' } }], { session, returnDocument: 'after' });
      if (!head) throw new ServiceUnavailableException('Missing retention resource fence'); this.stamp(ctx, head);
      const group = await groups.findOneAndUpdate({ _id: groupId, orgId: ctx.orgId },
        { $inc: { retentionChecks: 1 } }, { session, returnDocument: 'after' });
      if (!group) throw new ConflictException('Retention group disappeared'); this.stamp(ctx, group);
      const checkedAt = head.retentionCheckedAt as Date;
      if (!(checkedAt instanceof Date) || !Number.isFinite(checkedAt.getTime())) throw new ServiceUnavailableException('Missing retention server time');
      const horizon = new Date(checkedAt.getTime() - RETENTION_MS), blockers: string[] = [];
      const assignments = tenant.collection<Document & { _id: string; orgId: string }>('stop_assignments');
      const oldest = await assignments.find({ groupId }, { session }).sort({ arrivalAt: 1, _id: 1 }).limit(1).next();
      if (oldest) this.stamp(ctx, oldest);
      if (oldest && (!(oldest.arrivalAt instanceof Date) || !Number.isFinite(oldest.arrivalAt.getTime()))) {
        throw new ServiceUnavailableException('Retention requires migrated immutable arrival times');
      }
      const legacy = await tenant.collection('stop_evidence').findOne({ groupId, assignmentSchema: { $ne: 1 } }, { session });
      const expired = Boolean(legacy || (oldest && oldest.arrivalAt < horizon));
      if (legacy) blockers.push('assignment-migration');
      if (group.pending) blockers.push('projection-pending');
      if (group.transferPending || head.rebindPending) blockers.push('history-or-transfer-pending');
      if (head.policyPending) blockers.push('policy-pending');
      if (await tenant.collection('stop_effects').findOne({ groupId, state: 'pending' }, { session })) blockers.push('effects-pending');
      const escaped = group.resourceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const resourceFilter = { $regex: `^${escaped}$`, $options: 'i' };
      if (await new MongoEventRecordsRepo(this.mongo).hasPendingStopCapture(ctx.orgId, group.accountId, group.resourceId, session)) {
        blockers.push('capture-pending');
      }
      const mirrors = await tenant.collection<Document & { orgId: string }>('vms')
        .find({ accountId: group.accountId, azureId: resourceFilter }, { session }).limit(2).toArray();
      for (const mirror of mirrors) this.stamp(ctx, mirror);
      if (mirrors.length > 1) blockers.push('ambiguous-mirror');
      const publication = await this.visibility.current(ctx, groupId, session);
      if (expired) {
        if (await tenant.collection('stop_revision_identities').findOne({ groupId }, { session })) blockers.push('immutable-snapshot-references');
        blockers.push('horizon-cutover-required');
      }
      // Day-bucket identity bounds repeated scheduler checks without discarding a changed state.
      const value = { orgId: ctx.orgId, groupId, horizon,
        generation: group.generation, projectedGeneration: group.projectedGeneration,
        publicationId: publication?._id ?? null, publicationDigest: publication?.commandDigest ?? null,
        policyDigest: publication?.policyDigest ?? null,
        mirrorVersion: mirrors.length === 1 && Number.isSafeInteger(mirrors[0].observedPowerVersion) ? mirrors[0].observedPowerVersion as number : null,
        oldestReceivedAt: oldest?.arrivalAt as Date ?? null,
        status: expired ? 'retention-lag' as const : 'no-expired-input' as const, blockers, deletionEligible: false as const };
      const { horizon: _horizon, ...identity } = value; void _horizon;
      const checkpoints = tenant.collection<StopRetentionCheckpoint>('stop_retention_checkpoints');
      const id = causeDigest({ ...identity, oldestReceivedAt: value.oldestReceivedAt?.toISOString() ?? null, horizonDay: horizon.toISOString().slice(0, 10) });
      let checkpoint = await checkpoints.findOne({ _id: id }, { session });
      if (!checkpoint) {
        checkpoint = { _id: id, ...value, checkedAt };
        await checkpoints.insertOne(checkpoint, { session });
      } else this.stamp(ctx, checkpoint);
      await groups.updateOne({ _id: groupId }, { $set: { retentionCheckpointId: id } }, { session });
      return checkpoint;
    });
  }
}
