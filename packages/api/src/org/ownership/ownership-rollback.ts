/** Offline D2 rollback. Never registered in AppModule and never writes to Azure.
 * The operator must exclude ALL new writers for the entire conversion/start interval.
 * A database transaction cannot establish that deployment-level precondition.
 */
import { createHash } from 'node:crypto';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { azureRefFromId, normalizeClaim, UNRESOLVED_WRITE_STATES, type ClaimView } from './ownership-record';

export interface RollbackObservation {
  orgId: string;
  accountId: string;
  resourceId: string;
  instanceId?: string;
  observed: 'ours' | 'not-ours' | 'absent';
  readAt: Date;
}
export interface StoppedOwnershipWriters {
  /** Must re-inspect the configured deployment, not accept a caller boolean or a DB lease. */
  assertStopped(): Promise<void>;
}
export interface RollbackOptions { apply?: boolean; force?: boolean; actor: string }

export class OwnershipRollback {
  constructor(
    private readonly mongo: MongoService,
    private readonly audit: MongoAuditRepo,
    private readonly writers: StoppedOwnershipWriters,
    private readonly observe: (claim: ClaimView) => Promise<RollbackObservation>,
  ) {}

  private async rows(): Promise<Document[]> {
    if (await this.mongo.registryCollection('vm_claims').countDocuments({ orgId: { $exists: false } })) throw new Error('rollback: malformed claim scope');
    return this.mongo.registryCollection('vm_claims').find({ orgId: { $exists: true } }).toArray();
  }

  private legacy(raw: Document): boolean {
    return raw.state === 'confirmed' && raw.op === undefined && typeof raw._id === 'string' && raw._id === raw._id.toLowerCase() && !!azureRefFromId(raw._id)
      && typeof raw.orgId === 'string' && raw.orgId.length > 0 && typeof raw.accountId === 'string' && raw.accountId.length > 0
      && typeof raw.nonce === 'string' && raw.nonce.length > 0 && raw.claimedAt instanceof Date && Number.isFinite(raw.claimedAt.getTime());
  }

  private async evidence(claim: ClaimView): Promise<RollbackObservation> {
    if (!claim.accountId || !claim.azure.subscriptionId || !claim.azure.resourceGroup || !claim.azure.name || claim.legacy) throw new Error('rollback: unsupported operation scope');
    const started = Date.now();
    const r = await this.observe(claim);
    if (r.orgId !== claim.orgId || r.accountId !== claim.accountId || r.resourceId.toLowerCase() !== claim._id
      || !['ours', 'not-ours', 'absent'].includes(r.observed) || !(r.readAt instanceof Date)
      || !Number.isFinite(r.readAt.getTime()) || r.readAt.getTime() < started || r.readAt.getTime() > Date.now() || Date.now() - r.readAt.getTime() > 30_000
      || (r.observed !== 'absent' && claim.azure.instanceId && r.instanceId?.toLowerCase() !== claim.azure.instanceId.toLowerCase())) {
      throw new Error('rollback: fresh matching identity evidence required');
    }
    return r;
  }

  async run({ apply = false, force = false, actor }: RollbackOptions) {
    if (!actor || actor.length > 120) throw new Error('rollback: operator identity required');
    await this.writers.assertStopped();
    const plans: Array<{ raw: Document; claim: ClaimView }> = [];
    // Preflight EVERY shape and cloud observation before converting anything.
    for (const raw of await this.rows()) {
      if (this.legacy(raw)) continue;
      const claim = normalizeClaim(raw);
      if (claim.state === 'confirmed') throw new Error('rollback: malformed legacy fields');
      if (claim.op) {
        if (!force) throw new Error('rollback: unfinished operation requires explicit force');
        await this.evidence(claim);
        await this.writers.assertStopped();
      }
      plans.push({ raw, claim });
    }
    const result = { planned: plans.length, converted: 0, archived: 0, apply, legacyStartAllowed: false };
    if (!apply) return result;
    await this.mongo.registryCollection('rollback_unresolved_writes').createIndex({ orgId: 1, azureId: 1, operationId: 1, seq: 1 }, { unique: true });
    for (const { claim } of plans) await this.audit.prepare({ userId: actor, orgId: claim.orgId, role: 'org-admin', subtreeIds: [claim.orgId] });
    for (const { raw, claim } of plans) {
      // Re-read immediately before conversion; slow preflight cannot turn old evidence into permission.
      const evidence = claim.op ? await this.evidence(claim) : null;
      await this.writers.assertStopped();
      const archived = await this.mongo.withTransaction(async session => {
        const fence = { _id: claim._id, orgId: claim.orgId, state: raw.state,
          gen: raw.gen ?? { $exists: false }, accountId: raw.accountId ?? { $exists: false },
          nonce: raw.nonce, claimedAt: raw.claimedAt, azure: raw.azure ?? { $exists: false },
          op: raw.op ?? { $exists: false } };
        const unchanged = await this.mongo.registryCollection('vm_claims').findOne({ ...fence, orgId: claim.orgId } as never, { session });
        if (!unchanged) throw new Error('rollback: claim changed during stopped-writer interval');
        let count = 0;
        for (const write of claim.op?.writes ?? []) {
          if (!UNRESOLVED_WRITE_STATES.includes(write.state)) continue;
          const id = createHash('sha256').update(JSON.stringify([claim.orgId, claim._id, claim.op!.id, write.seq])).digest('hex');
          await this.mongo.registryCollection('rollback_unresolved_writes').updateOne({ _id: id, orgId: claim.orgId } as never,
            { $setOnInsert: { orgId: claim.orgId, azureId: claim._id, operationId: claim.op!.id, seq: write.seq,
              write, evidence, actor, reason: 'forced-ownership-rollback' } }, { session, upsert: true });
          count++;
        }
        await this.audit.append({ userId: actor, orgId: claim.orgId, role: 'org-admin', subtreeIds: [claim.orgId] }, {
          actorUserId: actor, action: 'ownership-rollback', vmAzureId: claim._id,
          detail: `offline conversion: ${evidence?.observed === 'ours' ? 'confirmed' : 'removed'}; unresolved writes archived: ${count}`,
        }, session);
        if (evidence?.observed === 'ours') {
          const r = await this.mongo.registryCollection('vm_claims').updateOne({ ...fence, orgId: claim.orgId } as never,
            [{ $set: { state: { $literal: 'confirmed' }, nonce: { $literal: 'none' }, claimedAt: '$$NOW' } },
              { $unset: ['op', 'releasedAt', 'lastObservedAt'] }] as never, { session });
          if (r.matchedCount !== 1) throw new Error('rollback: conversion fence lost');
        } else {
          const r = await this.mongo.registryCollection('vm_claims').deleteOne({ ...fence, orgId: claim.orgId } as never, { session });
          if (r.deletedCount !== 1) throw new Error('rollback: removal fence lost');
        }
        return count;
      });
      result.archived += archived; result.converted++;
    }
    await this.writers.assertStopped();
    if ((await this.rows()).some(raw => !this.legacy(raw))) throw new Error('rollback: unsafe shape remains; old writer must stay stopped');
    await this.writers.assertStopped();
    result.legacyStartAllowed = true;
    return result;
  }
}
