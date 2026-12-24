import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { DurableCauseStore, canonicalStopResource, type CapturedCause, type CauseGroup } from './evidence-store';
import type { AssignmentTransfer, CauseBinding, EvidenceAssignment } from './assignment-types';
import { causeDigest } from './normalization';

interface HistoryHead extends Document {
  _id: string; orgId: string; version: number; rebindPending?: boolean; rebindAt?: Date; retentionHorizon?: Date;
}
interface RebindJob extends Document {
  _id: string; orgId: string; accountId: string; resourceId: string; historyVersion: number;
  cursor: string | null; scanned: number; transfers: number; phase: 'scanning' | 'complete';
}
export type RebindResult = { outcome: 'idle' } | { outcome: 'progress' | 'complete'; job: RebindJob };
const BATCH = 32;
const bindingDigest = (value: CauseBinding & { groupId: string }) =>
  causeDigest([value.groupId, value.identity, value.ownership, value.priority]);

/**
 * One bounded, serializable history rebind step. Evidence and its original arrival token never change.
 * The current pointer and a durable retraction/switch obligation change together with both generations.
 * Transfer publication is a separate consumer contract: affected projections stay blocked until it exists.
 * This trusted primitive is deliberately absent from production DI until the complete cutover.
 */
export class StopRebindStore {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService, private readonly causes: DurableCauseStore) {}
  private heads(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<HistoryHead>('stop_resource_heads'); }
  private jobs(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<RebindJob>('stop_rebind_jobs'); }
  private assignments(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments'); }
  private groups(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CauseGroup>('stop_groups'); }
  private stamp(ctx: OrgContext, value: { orgId: string }) {
    if (value.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop assignment integrity failure');
  }
  private groupId(ctx: OrgContext, event: CapturedCause, proof: CauseBinding): string {
    return causeDigest([ctx.orgId, event.accountId, event.resourceId,
      proof.identity.status === 'bound' ? proof.identity.vmId : 'unresolved:' + event._id]);
  }
  private async group(ctx: OrgContext, event: CapturedCause, id: string, session: ClientSession): Promise<CauseGroup> {
    const row = await this.groups(ctx).findOne({ _id: id }, { session });
    if (!row) throw new ServiceUnavailableException('Missing assignment group');
    this.stamp(ctx, row);
    if (row.accountId !== event.accountId || row.resourceId !== event.resourceId) throw new ServiceUnavailableException('Assignment group scope changed');
    return row;
  }
  private async invalidate(ctx: OrgContext, id: string, session: ClientSession, identity?: CauseBinding['identity']): Promise<number> {
    const row = await this.groups(ctx).findOneAndUpdate({ _id: id, orgId: ctx.orgId, generation: { $lt: Number.MAX_SAFE_INTEGER } }, [{ $set: {
      generation: { $add: ['$generation', 1] }, pending: true, transferPending: true, assignmentProjection: true,
      receivedAt: { $max: ['$$NOW', '$receivedAt'] }, ...(identity ? { identity: { $literal: identity } } : {}),
    } }], { session, returnDocument: 'after' });
    if (!row || !Number.isSafeInteger(row.generation)) throw new ServiceUnavailableException('Transfer generation unavailable');
    this.stamp(ctx, row); return row.generation;
  }

  private async rebind(ctx: OrgContext, event: CapturedCause, head: HistoryHead, session: ClientSession): Promise<boolean> {
    this.stamp(ctx, event);
    if (!Number.isSafeInteger(event.bindingVersion) || event.bindingVersion < 0 || event.bindingVersion > head.version) {
      throw new ServiceUnavailableException('Invalid evidence binding version');
    }
    let current = await this.assignments(ctx).findOne({ _id: event._id }, { session });
    if (!current) {
      // Pre-assignment-schema rows can be adopted once. A missing pointer after the new atomic capture
      // contract is corruption, not permission to resurrect an initial binding over a later transfer.
      if (event.assignmentSchema || await this.store.for(ctx.orgId).collection<AssignmentTransfer>('stop_transfers')
        .findOne({ evidenceId: event._id }, { session })) throw new ServiceUnavailableException('Missing current evidence assignment');
      const initial = await this.group(ctx, event, event.groupId, session);
      current = { _id: event._id, orgId: ctx.orgId, accountId: event.accountId, resourceId: event.resourceId,
        groupId: event.groupId, identity: initial.identity, ownership: event.item.ownership, priority: event.item.priority,
        version: 0, bindingVersion: event.bindingVersion, updatedAt: event.receivedAt,
        arrivalAt: event.receivedAt, arrivalGroup: event.groupId, arrivalSeq: event.ingestSeq };
      await this.assignments(ctx).insertOne(current, { session });
    }
    this.stamp(ctx, current);
    if (current.accountId !== event.accountId || current.resourceId !== event.resourceId ||
      current.groupId !== this.groupId(ctx, event, current) ||
      !Number.isSafeInteger(current.version) || current.version < 0 || !Number.isSafeInteger(current.bindingVersion) ||
      current.bindingVersion < event.bindingVersion || current.bindingVersion > head.version) {
      throw new ServiceUnavailableException('Current assignment scope/version changed');
    }
    if (current.arrivalAt === undefined && current.arrivalGroup === undefined && current.arrivalSeq === undefined) {
      current = { ...current, arrivalAt: event.receivedAt, arrivalGroup: event.groupId, arrivalSeq: event.ingestSeq };
      await this.assignments(ctx).replaceOne({ _id: event._id, orgId: ctx.orgId,
        version: current.version, bindingVersion: current.bindingVersion }, current, { session });
    }
    if (!(current.arrivalAt instanceof Date) || current.arrivalAt.getTime() !== event.receivedAt.getTime() ||
      current.arrivalGroup !== event.groupId || current.arrivalSeq !== event.ingestSeq) {
      throw new ServiceUnavailableException('Assignment arrival identity changed');
    }
    if (current.bindingVersion === head.version) return false;
    const occurred = new Date(event.item.occurredAt);
    if (!Number.isFinite(occurred.getTime())) throw new ServiceUnavailableException('Invalid immutable evidence occurrence');
    const proof = await this.causes.bindingAt(ctx, event.accountId, event.resourceId, occurred, session);
    const next: EvidenceAssignment = { ...current, ...proof, groupId: this.groupId(ctx, event, proof),
      bindingVersion: head.version, updatedAt: head.rebindAt! };
    const changed = bindingDigest(current) !== bindingDigest(next);
    if (changed) {
      if (current.version >= Number.MAX_SAFE_INTEGER) throw new ServiceUnavailableException('Assignment revision exhausted');
      next.version++;
      await this.group(ctx, event, current.groupId, session);
      await this.groups(ctx).updateOne({ _id: next.groupId }, { $setOnInsert: {
        orgId: ctx.orgId, accountId: event.accountId, resourceId: event.resourceId, identity: proof.identity, historyVersion: head.version,
        generation: 0, projectedGeneration: 0, pending: false, receivedAt: new Date(0),
        ...(head.retentionHorizon ? { retentionHorizon: head.retentionHorizon, retentionGeneration: 1 } : {}),
      } }, { upsert: true, session });
      if (head.retentionHorizon && event.receivedAt < head.retentionHorizon) {
        await this.groups(ctx).updateOne({ _id: next.groupId }, { $max: { retentionExpiredThrough: occurred } }, { session });
      }
      const target = await this.group(ctx, event, next.groupId, session);
      if (target.identity.status === 'bound' && causeDigest(target.identity) !== causeDigest(next.identity)) {
        throw new ServiceUnavailableException('Destination incarnation changed');
      }
      const fromGeneration = await this.invalidate(ctx, current.groupId, session,
        current.groupId === next.groupId ? next.identity : undefined);
      const toGeneration = current.groupId === next.groupId ? fromGeneration : await this.invalidate(ctx, next.groupId, session, next.identity);
      await this.store.for(ctx.orgId).collection<AssignmentTransfer>('stop_transfers').insertOne({
        _id: causeDigest([event._id, next.version]), orgId: ctx.orgId, evidenceId: event._id,
        accountId: event.accountId, resourceId: event.resourceId, historyVersion: head.version,
        assignmentVersion: next.version, from: current, to: next, fromGeneration, toGeneration,
        recordedAt: head.rebindAt!, state: 'pending',
      }, { session });
    }
    const written = await this.assignments(ctx).replaceOne({ _id: event._id, orgId: ctx.orgId,
      version: current.version, bindingVersion: current.bindingVersion }, next, { session });
    if (written.matchedCount !== 1) throw new ConflictException('Current assignment changed');
    return changed;
  }

  async step(ctx: OrgContext, accountId: string, resource: string, session?: ClientSession): Promise<RebindResult> {
    if (typeof accountId !== 'string' || !/^[a-z0-9_.:-]{1,256}$/i.test(accountId)) throw new ConflictException('Invalid rebind account');
    const resourceId = canonicalStopResource(resource), headId = causeDigest([accountId, resourceId]);
    await this.store.ensureProvisioned(ctx.orgId);
    const write = async (tx: ClientSession): Promise<RebindResult> => {
      const observed = await this.heads(ctx).findOne({ _id: headId }, { session: tx });
      if (!observed) return { outcome: 'idle' }; this.stamp(ctx, observed);
      if (!Number.isSafeInteger(observed.version) || observed.version < 0) throw new ServiceUnavailableException('Invalid history version');
      if (!observed.rebindPending) return { outcome: 'idle' };
      // Serializes every bounded step with history, capture and other rebind workers. It consumes no
      // history/power version. A history change starts a new scan; fresh captures already use that version.
      const head = await this.heads(ctx).findOneAndUpdate({ _id: headId, orgId: ctx.orgId,
        version: observed.version, rebindPending: true }, [{ $set: {
        rebindChecks: { $add: [{ $ifNull: ['$rebindChecks', 0] }, 1] }, rebindAt: '$$NOW',
      } }], { session: tx, returnDocument: 'after' });
      if (!head?.rebindAt) throw new ConflictException('History changed during rebind');
      const id = causeDigest([headId, head.version]);
      let job = await this.jobs(ctx).findOne({ _id: id }, { session: tx });
      if (!job) {
        job = { _id: id, orgId: ctx.orgId, accountId, resourceId, historyVersion: head.version,
          cursor: null, scanned: 0, transfers: 0, phase: 'scanning' };
        await this.jobs(ctx).insertOne(job, { session: tx });
      }
      this.stamp(ctx, job);
      if (job.phase !== 'scanning' || job.accountId !== accountId || job.resourceId !== resourceId || job.historyVersion !== head.version) {
        throw new ServiceUnavailableException('Invalid rebind checkpoint');
      }
      const rows = await this.store.for(ctx.orgId).collection<CapturedCause>('stop_evidence').find({ accountId, resourceId,
        ...(job.cursor ? { _id: { $gt: job.cursor } } : {}),
      }, { session: tx }).sort({ _id: 1 }).limit(BATCH).toArray();
      for (const row of rows) {
        if (await this.rebind(ctx, row, head, tx)) job.transfers++;
        job.cursor = row._id; job.scanned++;
      }
      if (!Number.isSafeInteger(job.scanned) || !Number.isSafeInteger(job.transfers)) throw new ServiceUnavailableException('Rebind scan exhausted');
      if (!rows.length) {
        job.phase = 'complete';
        const done = await this.heads(ctx).updateOne({ _id: headId, orgId: ctx.orgId, version: head.version },
          { $set: { rebindPending: false } }, { session: tx });
        if (done.matchedCount !== 1) throw new ConflictException('History changed before rebind completion');
      }
      await this.jobs(ctx).replaceOne({ _id: id, orgId: ctx.orgId }, job, { session: tx });
      return { outcome: job.phase === 'complete' ? 'complete' : 'progress', job };
    };
    return session ? write(session) : this.mongo.withTransaction(write);
  }
}
