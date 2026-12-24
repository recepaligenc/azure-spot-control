import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { canonicalStopResource, DurableCauseStore } from './evidence-store';
import { causeDigest } from './normalization';
import type { Priority } from './types';

const RETENTION_MS = 90 * 24 * 60 * 60_000;
interface PowerHead extends Document {
  _id: string; orgId: string; version: number; at: Date;
  powerVersion?: number; stablePower?: 'running' | 'down' | null; stableVmId?: string | null;
  stableReceivedAt?: Date | null; powerReceivedAt?: Date; priorBaselineRetained?: boolean;
}
export interface PowerObservation {
  observationId: string; accountId: string; resourceId: string; vmId: string | null;
  readStartedAt: Date; observedAt: Date; powerState: string; priority: Priority;
}
export interface PowerWriteToken { vmId: string | null; powerVersion: number; readStartedAt: Date; observedAt: Date }
export type OwnershipLossObservation = Pick<PowerObservation, 'observationId' | 'accountId' | 'resourceId' | 'readStartedAt' | 'observedAt'> & {
  kind: 'nonce-mismatch' | 'source-gone';
};
interface ObservationReceipt extends Document {
  _id: string; orgId: string; digest: string; powerVersion: number; receivedAt: Date;
  transition: 'running->down' | 'down->running' | null; evidenceId: string | null;
  coverage: 'retained-baseline' | 'new-or-unknown-incarnation' | 'baseline-expired' | 'ownership-lost' | 'source-view-gone';
}
export type PowerObservationResult = { outcome: 'refused' } | { outcome: 'written' | 'duplicate'; receipt: ObservationReceipt };

/**
 * Trusted worker primitive, not a route. Call prepare BEFORE a fresh cloud read, then commit only after the
 * existing account/ownership/nonce gates. A mirror CAS and its actual power evidence share one transaction.
 * A caller composing a wider transaction must abort that transaction if its protected mirror CAS is refused.
 */
export class StopPowerObservationStore {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService, private readonly causes: DurableCauseStore) {}
  private heads(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<PowerHead>('stop_resource_heads'); }
  private receipts(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<ObservationReceipt>('stop_observations'); }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Power observation integrity failure');
  }

  async prepare(ctx: OrgContext, accountId: string, resourceId: string): Promise<number> {
    await this.store.ensureProvisioned(ctx.orgId);
    const row = await this.heads(ctx).findOne({ _id: causeDigest([accountId, canonicalStopResource(resourceId)]) });
    if (row) this.stamp(ctx, row); return row?.version ?? 0;
  }

  /** A trusted loss ends certainty, never manufactures a stop/recovery or records foreign VM facts. */
  async commitLoss(ctx: OrgContext, expectedVersion: number, input: OwnershipLossObservation,
    mirrorFence: (session: ClientSession) => Promise<boolean>, session: ClientSession): Promise<PowerObservationResult> {
    if (!session.inTransaction() || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
      ![input.accountId, input.observationId].every(v => typeof v === 'string' && /^[a-z0-9_.:-]{1,256}$/i.test(v)) ||
      !['nonce-mismatch', 'source-gone'].includes(input.kind) ||
      !(input.readStartedAt instanceof Date) || !Number.isFinite(input.readStartedAt.getTime()) ||
      !(input.observedAt instanceof Date) || !Number.isFinite(input.observedAt.getTime()) || input.readStartedAt > input.observedAt) {
      throw new BadRequestException('Invalid trusted ownership loss');
    }
    const resourceId = canonicalStopResource(input.resourceId), headId = causeDigest([input.accountId, resourceId]);
    const id = causeDigest([input.accountId, resourceId, input.observationId]);
    const digest = causeDigest({ ...input, resourceId, type: 'ownership-loss',
      readStartedAt: input.readStartedAt.toISOString(), observedAt: input.observedAt.toISOString() });
    const previous = await this.receipts(ctx).findOne({ _id: id }, { session });
    if (previous) {
      this.stamp(ctx, previous);
      if (previous.digest !== digest) throw new ConflictException('Ownership loss identity reused with changed facts');
      return { outcome: 'duplicate', receipt: previous };
    }
    const prior = await this.heads(ctx).findOne({ _id: headId }, { session });
    if (!prior) return { outcome: 'refused' }; this.stamp(ctx, prior);
    if (prior.version !== expectedVersion || prior.at > input.readStartedAt || !await mirrorFence(session)) return { outcome: 'refused' };
    await this.causes.observe(ctx, { observationId: input.observationId, accountId: input.accountId, resourceId,
      vmId: null, at: input.observedAt, ownership: input.kind === 'nonce-mismatch' ? 'mismatch' : 'unknown', priority: null }, session);
    const updated = await this.heads(ctx).findOneAndUpdate({ _id: headId, orgId: ctx.orgId }, [{ $set: {
      stablePower: null, stableVmId: null, stableReceivedAt: null, lossReceivedAt: '$$NOW',
    } }], { session, returnDocument: 'after' });
    if (!updated?.lossReceivedAt) throw new ServiceUnavailableException('Missing ownership loss receipt'); this.stamp(ctx, updated);
    // powerVersion is deliberately unchanged: no new power observation was made. The next trusted
    // read still matches its mirror version, but cannot bridge the now-cleared stable baseline.
    const receipt: ObservationReceipt = { _id: id, orgId: ctx.orgId, digest, powerVersion: prior.powerVersion ?? 0,
      receivedAt: updated.lossReceivedAt as Date, transition: null, evidenceId: null,
      coverage: input.kind === 'nonce-mismatch' ? 'ownership-lost' : 'source-view-gone' };
    await this.receipts(ctx).insertOne(receipt, { session }); return { outcome: 'written', receipt };
  }

  async commit(ctx: OrgContext, expectedVersion: number, input: PowerObservation,
    mirror: (session: ClientSession, token: PowerWriteToken) => Promise<boolean>, session?: ClientSession): Promise<PowerObservationResult> {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || typeof input.accountId !== 'string' || !/^[a-z0-9_.:-]{1,256}$/i.test(input.accountId) ||
      typeof input.observationId !== 'string' || !/^[a-z0-9_.:-]{1,256}$/i.test(input.observationId) ||
      (input.vmId !== null && (typeof input.vmId !== 'string' || !/^[a-z0-9_.:-]{1,256}$/i.test(input.vmId))) ||
      !(input.observedAt instanceof Date) || !Number.isFinite(input.observedAt.getTime()) ||
      !(input.readStartedAt instanceof Date) || !Number.isFinite(input.readStartedAt.getTime()) || input.readStartedAt > input.observedAt ||
      typeof input.powerState !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(input.powerState) || ![null, 'spot', 'regular'].includes(input.priority)) throw new BadRequestException('Invalid trusted power observation');
    const resourceId = canonicalStopResource(input.resourceId), headId = causeDigest([input.accountId, resourceId]);
    const id = causeDigest([input.accountId, resourceId, input.observationId]);
    const digest = causeDigest({ ...input, resourceId, readStartedAt: input.readStartedAt.toISOString(), observedAt: input.observedAt.toISOString() });
    await this.store.ensureProvisioned(ctx.orgId);
    const write = async (tx: ClientSession): Promise<PowerObservationResult> => {
      const previous = await this.receipts(ctx).findOne({ _id: id }, { session: tx });
      if (previous) {
        this.stamp(ctx, previous);
        if (previous.digest !== digest) throw new ConflictException('Power observation identity reused with different facts');
        return { outcome: 'duplicate', receipt: previous };
      }
      const prior = await this.heads(ctx).findOne({ _id: headId }, { session: tx });
      if (prior) this.stamp(ctx, prior);
      if ((prior?.version ?? 0) !== expectedVersion || (prior && prior.at > input.observedAt)) return { outcome: 'refused' };
      const powerVersion = (prior?.powerVersion ?? 0) + 1;
      if (!Number.isSafeInteger(powerVersion)) throw new ServiceUnavailableException('Power observation version exhausted');
      if (!await mirror(tx, { vmId: input.vmId, powerVersion, readStartedAt: new Date(input.readStartedAt), observedAt: new Date(input.observedAt) })) return { outcome: 'refused' };
      await this.causes.observe(ctx, { observationId: input.observationId, accountId: input.accountId,
        resourceId, vmId: input.vmId, at: input.observedAt, ownership: 'owned', priority: input.priority }, tx);
      const stable = input.powerState === 'running' ? 'running' : ['stopped', 'deallocated'].includes(input.powerState) ? 'down' : null;
      const same = input.vmId !== null && prior?.stableVmId === input.vmId;
      const preserve = same && stable === null;
      const updated = await this.heads(ctx).findOneAndUpdate({ _id: headId, orgId: ctx.orgId }, [{ $set: {
        powerVersion, observedPower: input.powerState, powerReceivedAt: '$$NOW',
        priorBaselineRetained: { $gte: [{ $ifNull: ['$stableReceivedAt', new Date(0)] }, { $subtract: ['$$NOW', RETENTION_MS] }] },
        stablePower: stable && input.vmId ? stable : preserve ? { $ifNull: ['$stablePower', null] } : null,
        stableVmId: stable && input.vmId ? input.vmId : preserve ? { $ifNull: ['$stableVmId', null] } : null,
        stableReceivedAt: stable && input.vmId ? '$$NOW' : preserve ? { $ifNull: ['$stableReceivedAt', null] } : null,
      } }], { session: tx, returnDocument: 'after' });
      if (!updated?.powerReceivedAt) throw new ServiceUnavailableException('Missing observation receipt'); this.stamp(ctx, updated);
      const retained = same && updated.priorBaselineRetained === true;
      const transition = retained && stable && prior?.stablePower && stable !== prior.stablePower
        ? prior.stablePower === 'running' ? 'running->down' as const : 'down->running' as const : null;
      const evidence = transition ? await this.causes.capture(ctx, { accountId: input.accountId, resourceId,
        sourceId: 'worker-power', providerEventId: input.observationId,
        facts: { kind: 'worker', occurredAt: input.observedAt.toISOString(), worker: { transition } } }, tx) : null;
      const receipt: ObservationReceipt = { _id: id, orgId: ctx.orgId, digest, powerVersion, receivedAt: updated.powerReceivedAt,
        transition, evidenceId: evidence?.event._id ?? null,
        coverage: !same ? 'new-or-unknown-incarnation' : retained ? 'retained-baseline' : 'baseline-expired' };
      await this.receipts(ctx).insertOne(receipt, { session: tx }); return { outcome: 'written', receipt };
    };
    return session ? write(session) : this.mongo.withTransaction(write);
  }
}
