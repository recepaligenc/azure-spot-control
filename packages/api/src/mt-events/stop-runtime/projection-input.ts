import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import type { CapturedCause, CauseGroup } from './evidence-store';
import type { EvidenceAssignment } from './assignment-types';
import { causeDigest, defaultPolicy } from './normalization';
import type { GroupIdentity, Policy } from './types';
import { StopPolicyStore } from './policy-store';

const LEASE_MS = 6000;
const PAGE_ITEMS = 128;
const PAGE_BYTES = 256 * 1024;
const emptyDigest = causeDigest([]);

export interface ProjectionLease {
  groupId: string; generation: number; owner: string; fence: number; acquiredAt: Date;
  /** Candidate computation only. A transfer coordinator must install both sides together. */
  transfer?: true;
}
interface AssignmentCursor { at: Date; group: string; seq: number; id: string }
export interface ProjectionInputJob extends Document {
  _id: string; orgId: string; groupId: string; generation: number;
  identity: GroupIdentity; policy: Policy; policyDigest: string; asOf: Date;
  phase: 'capturing' | 'input-ready'; cursor: number; pages: number; items: number; digest: string;
  assignmentCursor?: AssignmentCursor; transfer?: true; assignmentInput?: true;
  retentionHorizon?: Date; retentionExpiredThrough?: Date;
}
export interface ProjectionInputPage extends Document {
  _id: string; orgId: string; jobId: string; groupId: string; generation: number; page: number;
  previousDigest: string; digest: string;
  evidence: Pick<CapturedCause, '_id' | 'digest' | 'ingestSeq' | 'item'>[];
}

/**
 * Durable, bounded input preparation for the paged projector. This is intentionally NOT a classifier,
 * publication pointer or running worker. No unfinished input manifest can be mistaken for a stop result.
 */
export class ProjectionInputStore {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {}
  private groups(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CauseGroup>('stop_groups'); }
  private jobs(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<ProjectionInputJob>('stop_jobs'); }
  private pages(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<ProjectionInputPage>('stop_input_pages'); }
  private evidence(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CapturedCause>('stop_evidence'); }
  private stamp(ctx: OrgContext, value: { orgId: string }) {
    if (value.orgId !== ctx.orgId) throw new ServiceUnavailableException('Projection input integrity failure');
  }

  async claim(ctx: OrgContext, groupId: string, owner: string): Promise<ProjectionLease | null> {
    return this.claimMode(ctx, groupId, owner, false);
  }

  async claimTransfer(ctx: OrgContext, groupId: string, owner: string): Promise<ProjectionLease | null> {
    return this.claimMode(ctx, groupId, owner, true);
  }

  private async claimMode(ctx: OrgContext, groupId: string, owner: string, transfer: boolean): Promise<ProjectionLease | null> {
    if (!/^[a-f0-9]{64}$/.test(groupId) || !/^[a-z0-9_.:-]{1,128}$/i.test(owner)) {
      throw new ConflictException('Invalid projection lease identity');
    }
    await this.store.ensureProvisioned(ctx.orgId);
    const group = await this.groups(ctx).findOneAndUpdate({ _id: groupId, orgId: ctx.orgId, pending: true,
      transferPending: transfer ? true : { $ne: true },
      $expr: { $lte: [{ $ifNull: ['$leaseUntil', new Date(0)] }, '$$NOW'] },
    }, [{ $set: { owner, fence: { $add: [{ $ifNull: ['$fence', 0] }, 1] },
      leaseAcquiredAt: '$$NOW', leaseUntil: { $add: ['$$NOW', LEASE_MS] },
    } }], { returnDocument: 'after' });
    if (!group) return null;
    this.stamp(ctx, group);
    return { groupId, generation: group.generation, owner, fence: group.fence!, acquiredAt: group.leaseAcquiredAt as Date,
      ...(transfer ? { transfer: true as const } : {}) };
  }

  /** A real write fences concurrent arrival, takeover and expiry, not just a snapshot read inside a transaction. */
  private async fence(ctx: OrgContext, lease: ProjectionLease, session: ClientSession, renew = false) {
    const observed = await this.groups(ctx).findOne({ _id: lease.groupId }, { session });
    if (!observed) throw new ConflictException('Projection group disappeared'); this.stamp(ctx, observed);
    const heads = this.store.for(ctx.orgId).collection<Document & { _id: string; orgId: string }>('stop_resource_heads');
    const headId = causeDigest([observed.accountId, observed.resourceId]);
    const prior = await heads.findOne({ _id: headId }, { session });
    if (prior) {
      this.stamp(ctx, prior);
      // Resource-head before group write matches capture/rebind lock order. A history change may not
      // publish a stale binding while the bounded rebind scan has not yet reached this group.
      const locked = await heads.findOneAndUpdate({ _id: headId, orgId: ctx.orgId, policyPending: { $ne: true }, retentionPending: { $ne: true },
        ...(lease.transfer ? { rebindPending: { $ne: true } } :
          { $or: [{ rebindPending: { $ne: true } }, { version: observed.historyVersion ?? -1 }] }),
      }, { $inc: { projectionFence: 1 } }, { session, returnDocument: 'after' });
      if (!locked) throw new ConflictException('History rebind must finish before projection');
    } else if (observed.historyVersion !== undefined) throw new ServiceUnavailableException('Missing projection history fence');
    const group = await this.groups(ctx).findOneAndUpdate({ _id: lease.groupId, orgId: ctx.orgId,
      generation: lease.generation, pending: true, transferPending: lease.transfer ? true : { $ne: true }, owner: lease.owner, fence: lease.fence,
      $expr: { $gt: ['$leaseUntil', '$$NOW'] },
    }, [{ $set: { leaseChecks: { $add: [{ $ifNull: ['$leaseChecks', 0] }, 1] },
      ...(renew ? { leaseUntil: { $add: ['$$NOW', LEASE_MS] } } : {}),
    } }], { session, returnDocument: 'after' });
    if (!group) throw new ConflictException('Projection lease expired or generation superseded');
    this.stamp(ctx, group); return group;
  }

  async renew(ctx: OrgContext, lease: ProjectionLease): Promise<void> {
    await this.mongo.withTransaction(async session => { await this.fence(ctx, lease, session, true); });
  }

  /** Internal bounded computation steps share the same transactional generation/lease fence. */
  async withReadyInput<T>(ctx: OrgContext, lease: ProjectionLease,
    work: (session: ClientSession, job: ProjectionInputJob) => Promise<T>): Promise<T> {
    return this.mongo.withTransaction(async session => {
      await this.fence(ctx, lease, session);
      const job = await this.jobs(ctx).findOne({ _id: causeDigest([lease.groupId, lease.generation]) }, { session });
      if (!job || job.phase !== 'input-ready') throw new ConflictException('Projection input is incomplete');
      this.stamp(ctx, job); return work(session, job);
    });
  }

  async release(ctx: OrgContext, lease: ProjectionLease): Promise<void> {
    // Releasing an obsolete generation is safe only while this exact fence still owns the lease.
    // Pending/generation and all candidate state remain untouched.
    await this.groups(ctx).updateOne({ _id: lease.groupId, orgId: ctx.orgId, owner: lease.owner, fence: lease.fence },
      { $set: { leaseUntil: new Date(0) }, $unset: { owner: '' } });
  }

  async begin(ctx: OrgContext, lease: ProjectionLease, policy?: Policy): Promise<ProjectionInputJob> {
    return this.mongo.withTransaction(async session => {
      const group = await this.fence(ctx, lease, session);
      const recorded = await new StopPolicyStore(this.store, this.mongo).resolve(ctx, group.accountId, group.resourceId, session);
      if (recorded && policy && causeDigest(recorded) !== causeDigest(policy)) throw new ConflictException('Explicit policy differs from the resource policy');
      const selected = recorded ?? policy ?? defaultPolicy(), policyDigest = causeDigest(selected);
      const id = causeDigest([lease.groupId, lease.generation]);
      const existing = await this.jobs(ctx).findOne({ _id: id }, { session });
      if (existing) {
        this.stamp(ctx, existing);
        if (existing.policyDigest !== policyDigest || existing.transfer !== lease.transfer) throw new ConflictException('A generation cannot change its recorded policy or mode');
        return existing;
      }
      const job: ProjectionInputJob = { _id: id, orgId: ctx.orgId, groupId: lease.groupId, generation: lease.generation,
        identity: group.identity, policy: selected, policyDigest, asOf: lease.acquiredAt,
        phase: 'capturing', cursor: 0, pages: 0, items: 0, digest: emptyDigest,
        ...(lease.transfer ? { transfer: true as const } : {}),
        ...(group.retentionHorizon ? { retentionHorizon: group.retentionHorizon } : {}),
        ...(group.retentionExpiredThrough ? { retentionExpiredThrough: group.retentionExpiredThrough } : {}),
        ...(group.assignmentProjection ? { assignmentInput: true as const } : {}) };
      await this.jobs(ctx).insertOne(job, { session }); return job;
    });
  }

  /** Exactly one bounded page and its cursor commit together. Restart/takeover resumes the committed cursor. */
  async next(ctx: OrgContext, lease: ProjectionLease): Promise<ProjectionInputJob> {
    return this.mongo.withTransaction(async session => {
      const group = await this.fence(ctx, lease, session);
      const id = causeDigest([lease.groupId, lease.generation]);
      const job = await this.jobs(ctx).findOne({ _id: id }, { session });
      if (!job) throw new ConflictException('Projection input job not begun');
      this.stamp(ctx, job);
      if (job.phase === 'input-ready') return job;
      if (job.transfer !== lease.transfer) throw new ConflictException('Projection input mode changed');
      if (job.assignmentInput) return this.nextAssignments(ctx, lease, group, job, session);
      const rows = await this.evidence(ctx).find({ groupId: lease.groupId,
        ...(job.retentionHorizon ? { receivedAt: { $gte: job.retentionHorizon } } : {}),
        ingestSeq: { $gt: job.cursor, $lte: lease.generation },
      }, { session }).sort({ ingestSeq: 1 }).limit(PAGE_ITEMS).toArray();
      rows.forEach(row => this.stamp(ctx, row));
      if (rows.length === 0) {
        await this.jobs(ctx).updateOne({ _id: id }, { $set: { phase: 'input-ready' } }, { session });
        return { ...job, phase: 'input-ready' };
      }
      const evidence = rows.map(row => ({ _id: row._id, digest: row.digest, ingestSeq: row.ingestSeq, item: row.item }));
      const digest = causeDigest([job.digest, evidence]);
      const page: ProjectionInputPage = { _id: causeDigest([id, job.pages]), orgId: ctx.orgId,
        jobId: id, groupId: lease.groupId, generation: lease.generation, page: job.pages,
        previousDigest: job.digest, digest, evidence };
      if (Buffer.byteLength(JSON.stringify(page)) > PAGE_BYTES) throw new ServiceUnavailableException('Projection input page exceeds capacity');
      await this.pages(ctx).insertOne(page, { session });
      const updated = { ...job, cursor: rows[rows.length - 1].ingestSeq, pages: job.pages + 1, items: job.items + rows.length, digest };
      await this.jobs(ctx).updateOne({ _id: id }, { $set: {
        cursor: updated.cursor, pages: updated.pages, items: updated.items, digest,
      } }, { session }); return updated;
    });
  }

  /**
   * A transferred group's original rows no longer describe its membership. Read current pointers in
   * immutable arrival order, then assign projection-local ordinals (original facts/tokens stay untouched).
   * No query loads more than one page, and the cursor/page commit shares the resource and group fences.
   */
  private async nextAssignments(ctx: OrgContext, lease: ProjectionLease, group: CauseGroup,
    job: ProjectionInputJob, session: ClientSession): Promise<ProjectionInputJob> {
    const assignments = this.store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments');
    // Refuse incomplete legacy migration rather than silently dropping rows before the cursor.
    const incomplete = await assignments.findOne({ groupId: lease.groupId, $or: [
      { arrivalAt: { $exists: false } }, { arrivalGroup: { $exists: false } }, { arrivalSeq: { $exists: false } },
    ] }, { session });
    if (incomplete) throw new ServiceUnavailableException('Assignment arrival migration is incomplete');
    const cursor = job.assignmentCursor;
    const rows = await assignments.find({ groupId: lease.groupId,
      ...(job.retentionHorizon ? { arrivalAt: { $gte: job.retentionHorizon } } : {}), ...(cursor ? { $or: [
      { arrivalAt: { $gt: cursor.at } },
      { arrivalAt: cursor.at, arrivalGroup: { $gt: cursor.group } },
      { arrivalAt: cursor.at, arrivalGroup: cursor.group, arrivalSeq: { $gt: cursor.seq } },
      { arrivalAt: cursor.at, arrivalGroup: cursor.group, arrivalSeq: cursor.seq, _id: { $gt: cursor.id } },
    ] } : {}) }, { session }).sort({ arrivalAt: 1, arrivalGroup: 1, arrivalSeq: 1, _id: 1 }).limit(PAGE_ITEMS).toArray();
    if (!rows.length) {
      await this.jobs(ctx).updateOne({ _id: job._id }, { $set: { phase: 'input-ready' } }, { session });
      return { ...job, phase: 'input-ready' };
    }
    const evidence: ProjectionInputPage['evidence'] = [];
    for (const assignment of rows) {
      this.stamp(ctx, assignment);
      if (assignment.accountId !== group.accountId || assignment.resourceId !== group.resourceId ||
        !(assignment.arrivalAt instanceof Date) || !Number.isFinite(assignment.arrivalAt.getTime()) ||
        !Number.isSafeInteger(assignment.arrivalSeq) || assignment.arrivalSeq! < 1 ||
        causeDigest(assignment.identity) !== causeDigest(group.identity)) {
        throw new ServiceUnavailableException('Assignment scope/identity changed');
      }
      const original = await this.evidence(ctx).findOne({ _id: assignment._id }, { session });
      if (!original) throw new ServiceUnavailableException('Missing assigned evidence');
      this.stamp(ctx, original);
      if (original.accountId !== group.accountId || original.resourceId !== group.resourceId ||
        original.groupId !== assignment.arrivalGroup || original.ingestSeq !== assignment.arrivalSeq ||
        original.receivedAt.getTime() !== assignment.arrivalAt.getTime()) {
        throw new ServiceUnavailableException('Assigned evidence arrival changed');
      }
      const ingestSeq = job.items + evidence.length + 1;
      if (!Number.isSafeInteger(ingestSeq)) throw new ServiceUnavailableException('Projection arrival sequence exhausted');
      evidence.push({ _id: original._id, digest: original.digest, ingestSeq,
        item: { ...original.item, ingestSeq, ownership: assignment.ownership, priority: assignment.priority } });
    }
    const digest = causeDigest([job.digest, evidence]);
    const page: ProjectionInputPage = { _id: causeDigest([job._id, job.pages]), orgId: ctx.orgId,
      jobId: job._id, groupId: lease.groupId, generation: lease.generation, page: job.pages,
      previousDigest: job.digest, digest, evidence };
    if (Buffer.byteLength(JSON.stringify(page)) > PAGE_BYTES) throw new ServiceUnavailableException('Projection input page exceeds capacity');
    await this.pages(ctx).insertOne(page, { session });
    const last = rows[rows.length - 1];
    const updated: ProjectionInputJob = { ...job, pages: job.pages + 1, items: job.items + evidence.length, digest,
      assignmentCursor: { at: last.arrivalAt!, group: last.arrivalGroup!, seq: last.arrivalSeq!, id: last._id } };
    await this.jobs(ctx).replaceOne({ _id: job._id }, updated, { session }); return updated;
  }
}
