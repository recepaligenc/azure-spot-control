import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { canonicalStopResource, type CauseGroup } from './evidence-store';
import { causeDigest, defaultPolicy, runtimePolicy } from './normalization';
import type { Policy } from './types';

interface PolicyHead extends Document {
  _id: string; orgId: string; accountId?: string; resourceId?: string;
  policyId?: string; policyPending?: boolean; policyCursor?: string | null;
  rebindPending?: boolean; transferBatch?: string;
}
export interface StopPolicyChange extends Document {
  _id: string; orgId: string; accountId: string; resourceId: string;
  requestId: string; policy: Policy; digest: string; previousId: string | null; appliedAt: Date;
}

/** Trusted local command only. One resource fence, then one group per resumable transaction. */
export class StopPolicyStore {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {}
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop policy integrity failure');
  }
  async resolve(ctx: OrgContext, accountId: string, resourceId: string, session: ClientSession): Promise<Policy | null> {
    const tenant = this.store.for(ctx.orgId);
    const head = await tenant.collection<PolicyHead>('stop_resource_heads').findOne({ _id: causeDigest([accountId, resourceId]) }, { session });
    if (!head) return null; this.stamp(ctx, head);
    if (head.policyPending) throw new ConflictException('Stop policy application must finish before projection');
    if (!head.policyId) return null;
    const change = await tenant.collection<StopPolicyChange>('stop_policy_changes').findOne({ _id: head.policyId }, { session });
    if (!change) throw new ServiceUnavailableException('Missing immutable stop policy'); this.stamp(ctx, change);
    if (change.accountId !== accountId || change.resourceId !== resourceId || causeDigest(change.policy) !== change.digest) {
      throw new ServiceUnavailableException('Stop policy scope or digest changed');
    }
    runtimePolicy(change.policy); return change.policy;
  }

  async apply(ctx: OrgContext, accountId: string, resource: string, requestId: string, policy: Policy): Promise<StopPolicyChange> {
    if (![accountId, requestId].every(v => typeof v === 'string' && /^[a-z0-9_.:-]{1,256}$/i.test(v))) {
      throw new ConflictException('Invalid stop policy command identity');
    }
    // Use the same window/allow-list validation as the classifier. Bound command storage separately.
    runtimePolicy(policy);
    const resourceId = canonicalStopResource(resource), digest = causeDigest(policy);
    const frozen: Policy = JSON.parse(JSON.stringify(policy));
    if (frozen.policyVersion.length > 256 || frozen.allowList.length > 256 || Buffer.byteLength(JSON.stringify(frozen)) > 65536) {
      throw new ConflictException('Stop policy command exceeds its storage bound');
    }
    const id = causeDigest([accountId, resourceId, requestId]), headId = causeDigest([accountId, resourceId]);
    await this.store.ensureProvisioned(ctx.orgId);
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), changes = tenant.collection<StopPolicyChange>('stop_policy_changes');
      const prior = await changes.findOne({ _id: id }, { session });
      if (prior) {
        this.stamp(ctx, prior);
        if (prior.digest !== digest) throw new ConflictException('Stop policy request reused with different rules');
        return prior;
      }
      const heads = tenant.collection<PolicyHead>('stop_resource_heads');
      const old = await heads.findOne({ _id: headId }, { session });
      if (!old) throw new ConflictException('Stop policy requires a trusted resource head'); this.stamp(ctx, old);
      if (old.accountId !== accountId || old.resourceId !== resourceId) throw new ServiceUnavailableException('Stop policy resource scope changed');
      if (old.policyPending || old.rebindPending || old.retentionPending) throw new ConflictException('Finish pending history, retention or policy work first');
      if (old.transferBatch) {
        const batch = await tenant.collection<Document & { _id: string; orgId: string }>('stop_transfer_batches').findOne({ _id: old.transferBatch } as never, { session });
        if (!batch) throw new ServiceUnavailableException('Missing transfer batch during policy change'); this.stamp(ctx, batch);
        if (batch.phase === 'installed') throw new ConflictException('Finish installed transfer cleanup before policy change');
      }
      // A named version is immutable within the tenant, including changes on other resources.
      const versions = tenant.collection<Document & { _id: string; orgId: string }>('stop_policy_versions');
      const versionId = causeDigest(frozen.policyVersion), version = await versions.findOne({ _id: versionId }, { session });
      if (version) {
        this.stamp(ctx, version);
        if (version.digest !== digest) throw new ConflictException('Stop policy version reused with different rules');
      } else {
        if (frozen.policyVersion === defaultPolicy().policyVersion && digest !== causeDigest(defaultPolicy())) {
          throw new ConflictException('The default stop policy version is immutable');
        }
        await versions.insertOne({ _id: versionId, orgId: ctx.orgId, digest }, { session });
      }
      const head = await heads.findOneAndUpdate({ _id: headId, orgId: ctx.orgId, policyPending: { $ne: true }, rebindPending: { $ne: true } },
        [{ $set: { policyId: id, policyPending: true, policyCursor: null, policyAt: '$$NOW',
          timelineFence: { $add: [{ $ifNull: ['$timelineFence', 0] }, 1] } } }], { session, returnDocument: 'after' });
      if (!head || !Number.isSafeInteger(head.timelineFence)) throw new ConflictException('Stop policy resource superseded');
      const change: StopPolicyChange = { _id: id, orgId: ctx.orgId, accountId, resourceId, requestId,
        policy: frozen, digest, previousId: old.policyId ?? null, appliedAt: head.policyAt as Date };
      await changes.insertOne(change, { session }); return change;
    });
  }

  async step(ctx: OrgContext, accountId: string, resource: string): Promise<'progress' | 'complete' | 'idle'> {
    const resourceId = canonicalStopResource(resource), headId = causeDigest([accountId, resourceId]);
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), heads = tenant.collection<PolicyHead>('stop_resource_heads');
      const head = await heads.findOneAndUpdate({ _id: headId, orgId: ctx.orgId, policyPending: true },
        { $inc: { policyApplyChecks: 1 } }, { session, returnDocument: 'after' });
      if (!head) return 'idle'; this.stamp(ctx, head);
      const change = await tenant.collection<StopPolicyChange>('stop_policy_changes').findOne({ _id: head.policyId }, { session });
      if (!change || change.accountId !== accountId || change.resourceId !== resourceId || change.digest !== causeDigest(change.policy)) {
        throw new ServiceUnavailableException('Missing or changed pending stop policy');
      }
      this.stamp(ctx, change);
      const groups = tenant.collection<CauseGroup>('stop_groups');
      const group = await groups.find({ accountId, resourceId, ...(head.policyCursor ? { _id: { $gt: head.policyCursor } } : {}) }, { session })
        .sort({ _id: 1 }).limit(1).next();
      if (!group) {
        await heads.updateOne({ _id: headId }, { $set: { policyPending: false } }, { session }); return 'complete';
      }
      this.stamp(ctx, group);
      if (!Number.isSafeInteger(group.generation) || group.generation >= Number.MAX_SAFE_INTEGER) throw new ServiceUnavailableException('Stop policy generation exhausted');
      await groups.updateOne({ _id: group._id, generation: group.generation },
        { $inc: { generation: 1 }, $set: { pending: true, dueAt: null, policyId: change._id } }, { session });
      await tenant.collection<Document & { _id: string; orgId: string }>('stop_timeline').insertOne({ _id: causeDigest([group._id, change._id, 'policy']), orgId: ctx.orgId,
        groupId: group._id, generation: group.generation + 1, kind: 'policy', policyId: change._id,
        previousPolicyId: group.policyId ?? null, appliedAt: change.appliedAt }, { session });
      await heads.updateOne({ _id: headId }, { $set: { policyCursor: group._id } }, { session }); return 'progress';
    });
  }
}
