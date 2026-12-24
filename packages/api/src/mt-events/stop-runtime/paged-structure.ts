import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { Document, Filter } from 'mongodb';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { ProjectionInputStore, type ProjectionInputPage, type ProjectionLease } from './projection-input';
import { addClassificationFacts, causeDigest, classifyFacts, compareTuple, emptyClassificationFacts, runtimeItem, runtimePolicy } from './normalization';
import type { ClassificationFacts, NormItem } from './types';

type Tuple = Pick<NormItem, 'occurredMs' | 'rank' | 'evidenceKey'>;
interface StructureJob extends Document {
  _id: string; orgId: string; inputId: string; prefix: number;
  phase: 'normalize' | 'anchors' | 'associate' | 'reduce' | 'signatures' | 'structure-ready';
  inputPage: number; inputDigest: string; cursor: Tuple | null; activePartition: string | null;
  previousAnchor: NormItem | null; recoverySince: boolean;
  association?: { item: NormItem; cursor: Tuple | null; best: string | null; distance: number | null; tie: boolean };
  signatureCursor?: string;
  signature?: { partitionId: string; cursor: (Tuple & { role: NormItem['role'] }) | null; digest: string };
}
interface ItemRow extends NormItem, Document { _id: string; orgId: string; jobId: string }
interface MemberRow extends ItemRow { partitionId: string | null }
export interface StopPartition extends Document {
  _id: string; orgId: string; jobId: string; firstMs: number; firstRank: number; firstKey: string;
  first: NormItem; last: NormItem; key: string; keySeq: number; anchorCount: number;
  recovery?: NormItem; facts: ClassificationFacts;
  classification?: Omit<ReturnType<typeof classifyFacts>, 'note'> & { note?: ReturnType<typeof classifyFacts>['note'] };
  membershipDigest?: string; signatureDigest?: string;
}
const tuple = (item: Tuple): Tuple => ({ occurredMs: item.occurredMs, rank: item.rank, evidenceKey: item.evidenceKey });
const after = (cursor: Tuple | null) => cursor ? { $or: [
  { occurredMs: { $gt: cursor.occurredMs } },
  { occurredMs: cursor.occurredMs, rank: { $gt: cursor.rank } },
  { occurredMs: cursor.occurredMs, rank: cursor.rank, evidenceKey: { $gt: cursor.evidenceKey } },
] } : {};
const order = { occurredMs: 1, rank: 1, evidenceKey: 1 } as const;
const BATCH = 64;

/**
 * External-memory occurrence structure for one recorded arrival prefix. Every step is bounded and fenced.
 * This prepares membership/classification only: finality, lineage/revisions and publication are separate work.
 */
export class PagedStopStructure {
  constructor(private readonly store: OrgStore, private readonly input: ProjectionInputStore) {}
  private jobs(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<StructureJob>('stop_structure_jobs'); }
  private items(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<ItemRow>('stop_structure_items'); }
  private members(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<MemberRow>('stop_members'); }
  private partitions(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<StopPartition>('stop_partitions'); }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop structure integrity failure');
  }

  async step(ctx: OrgContext, lease: ProjectionLease, prefix = lease.generation): Promise<StructureJob> {
    if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > lease.generation) throw new BadRequestException('Invalid structure prefix');
    return this.input.withReadyInput(ctx, lease, async (session, source) => {
      const id = causeDigest([source._id, prefix]);
      let job = await this.jobs(ctx).findOne({ _id: id }, { session });
      if (!job) {
        job = { _id: id, orgId: ctx.orgId, inputId: source._id, prefix, phase: 'normalize', inputPage: 0, inputDigest: causeDigest([]),
          cursor: null, activePartition: null, previousAnchor: null, recoverySince: false };
        await this.jobs(ctx).insertOne(job, { session });
      }
      this.stamp(ctx, job);
      const policy = runtimePolicy(source.policy);
      if (job.phase === 'normalize') {
        const page = await this.store.for(ctx.orgId).collection<ProjectionInputPage>('stop_input_pages').findOne({ jobId: source._id, page: job.inputPage }, { session });
        if (!page) {
          if (job.inputPage !== source.pages || job.inputDigest !== source.digest) throw new ServiceUnavailableException('Incomplete input manifest');
          job.phase = 'anchors';
        } else {
          this.stamp(ctx, page);
          if (page.evidence.length > 128 || page.generation !== lease.generation || page.groupId !== lease.groupId ||
            page.previousDigest !== job.inputDigest || page.digest !== causeDigest([page.previousDigest, page.evidence])) throw new ServiceUnavailableException('Invalid input page');
          const rows = page.evidence.filter(e => e.ingestSeq <= prefix).map(e => ({
            ...runtimeItem(e.item, source.identity, source.policy), _id: causeDigest([id, e._id]), orgId: ctx.orgId, jobId: id,
          }));
          if (rows.length) await this.items(ctx).insertMany(rows, { session });
          job.inputPage++; job.inputDigest = page.digest;
        }
      } else if (job.phase === 'anchors') {
        const rows = await this.items(ctx).find({ jobId: id, role: { $in: ['anchor', 'recovery'] }, ...after(job.cursor) }, { session }).sort(order).limit(BATCH).toArray();
        for (const row of rows) {
          this.stamp(ctx, row);
          let partition = job.activePartition ? await this.partitions(ctx).findOne({ _id: job.activePartition }, { session }) : null;
          if (partition) this.stamp(ctx, partition);
          if (row.role === 'anchor') {
            if (!partition || job.recoverySince || !job.previousAnchor || row.occurredMs - job.previousAnchor.occurredMs > policy.mergeGapMs) {
              partition = { _id: causeDigest([id, row.evidenceKey]), orgId: ctx.orgId, jobId: id,
                firstMs: row.occurredMs, firstRank: row.rank, firstKey: row.evidenceKey, first: row, last: row,
                key: row.evidenceKey, keySeq: row.ingestSeq, anchorCount: 1,
                facts: addClassificationFacts(emptyClassificationFacts(), row, policy) };
              await this.partitions(ctx).insertOne(partition, { session });
            } else {
              partition.last = row; partition.anchorCount++; partition.facts = addClassificationFacts(partition.facts, row, policy);
              if (row.ingestSeq < partition.keySeq) { partition.keySeq = row.ingestSeq; partition.key = row.evidenceKey; }
              await this.partitions(ctx).replaceOne({ _id: partition._id }, partition, { session });
            }
            job.activePartition = partition._id; job.previousAnchor = row; job.recoverySince = false;
            await this.members(ctx).insertOne({ ...row, partitionId: partition._id }, { session });
          } else {
            const associated = partition && !job.recoverySince ? partition : null;
            if (associated) {
              associated.recovery = row; associated.facts = addClassificationFacts(associated.facts, row, policy);
              await this.partitions(ctx).replaceOne({ _id: associated._id }, associated, { session });
            }
            await this.members(ctx).insertOne({ ...row, partitionId: associated?._id ?? null }, { session });
            job.recoverySince = true;
          }
          job.cursor = tuple(row);
        }
        if (!rows.length) { job.phase = 'associate'; job.cursor = null; }
      } else if (job.phase === 'associate') {
        if (!job.association) {
          const row = await this.items(ctx).find({ jobId: id, role: { $in: ['context', 'attempt', 'health'] }, ...after(job.cursor) }, { session }).sort(order).limit(1).next();
          if (!row) { job.phase = 'reduce'; job.cursor = null; }
          else {
            this.stamp(ctx, row);
            if (row.role === 'context') {
              await this.members(ctx).insertOne({ ...row, partitionId: null }, { session }); job.cursor = tuple(row);
            } else job.association = { item: row, cursor: null, best: null, distance: null, tie: false };
          }
        } else {
          const state = job.association, item = state.item, maxBefore = Math.max(policy.healthBeforeOperationMs, policy.healthBeforeWorkerMs);
          const query: Filter<ItemRow> = { jobId: id, role: 'anchor', occurredMs: { $gte: item.occurredMs - policy.healthAfterMs, $lte: item.occurredMs + maxBefore },
            ...(state.cursor ? { $and: [after(state.cursor)] } : {}) };
          const anchors = await this.items(ctx).find(query, { session }).sort(order).limit(BATCH).toArray();
          for (const anchor of anchors) {
            this.stamp(ctx, anchor); state.cursor = tuple(anchor);
            const before = anchor.kind === 'operation' ? policy.healthBeforeOperationMs : policy.healthBeforeWorkerMs;
            if (anchor.occurredMs - before > item.occurredMs) continue;
            const member = await this.members(ctx).findOne({ jobId: id, evidenceKey: anchor.evidenceKey }, { session });
            if (!member?.partitionId) throw new ServiceUnavailableException('Missing anchor partition'); this.stamp(ctx, member);
            const part = await this.partitions(ctx).findOne({ _id: member.partitionId }, { session });
            if (!part) throw new ServiceUnavailableException('Missing stop partition'); this.stamp(ctx, part);
            if (part.recovery && compareTuple(item, part.recovery) >= 0) continue;
            // Distance uses ALL anchors in this candidate partition, not merely anchors with a matching window.
            const left = await this.members(ctx).find({ jobId: id, partitionId: part._id, role: 'anchor', occurredMs: { $lte: item.occurredMs } }, { session }).sort({ occurredMs: -1 }).limit(1).next();
            const right = await this.members(ctx).find({ jobId: id, partitionId: part._id, role: 'anchor', occurredMs: { $gte: item.occurredMs } }, { session }).sort({ occurredMs: 1 }).limit(1).next();
            if (left) this.stamp(ctx, left); if (right) this.stamp(ctx, right);
            const distance = Math.min(left ? item.occurredMs - left.occurredMs : Infinity, right ? right.occurredMs - item.occurredMs : Infinity);
            if (!Number.isFinite(distance)) throw new ServiceUnavailableException('Empty stop partition');
            if (state.distance === null || distance < state.distance) { state.best = part._id; state.distance = distance; state.tie = false; }
            else if (distance === state.distance && state.best !== part._id) state.tie = true;
          }
          if (!anchors.length) {
            const partitionId = !state.tie ? state.best : null;
            await this.members(ctx).insertOne({ ...item, _id: causeDigest([id, item.evidenceKey]), orgId: ctx.orgId, jobId: id, partitionId }, { session });
            if (partitionId) {
              const part = await this.partitions(ctx).findOne({ _id: partitionId }, { session });
              if (!part) throw new ServiceUnavailableException('Missing associated partition'); this.stamp(ctx, part);
              await this.partitions(ctx).updateOne({ _id: partitionId }, { $set: { facts: addClassificationFacts(part.facts, item, policy) } }, { session });
            }
            job.cursor = tuple(item); delete job.association;
          }
        }
      } else if (job.phase === 'reduce') {
        const parts = await this.partitions(ctx).find({ jobId: id,
          ...(job.cursor ? { $or: [{ firstMs: { $gt: job.cursor.occurredMs } },
            { firstMs: job.cursor.occurredMs, firstRank: { $gt: job.cursor.rank } },
            { firstMs: job.cursor.occurredMs, firstRank: job.cursor.rank, firstKey: { $gt: job.cursor.evidenceKey } }] } : {}),
        }, { session }).sort({ firstMs: 1, firstRank: 1, firstKey: 1 }).limit(BATCH).toArray();
        for (const part of parts) {
          this.stamp(ctx, part);
          const { note, ...fields } = classifyFacts(part.facts, source.identity);
          const classification = note === undefined ? fields : { ...fields, note };
          await this.partitions(ctx).updateOne({ _id: part._id }, { $set: { classification } }, { session });
          job.cursor = tuple(part.first);
        }
        if (!parts.length) { job.phase = 'signatures'; job.cursor = null; }
      } else if (job.phase === 'signatures') {
        if (!job.signature) {
          const part = await this.partitions(ctx).find({ jobId: id,
            ...(job.signatureCursor ? { _id: { $gt: job.signatureCursor } } : {}),
          }, { session }).sort({ _id: 1 }).limit(1).next();
          if (!part) job.phase = 'structure-ready';
          else {
            this.stamp(ctx, part);
            job.signature = { partitionId: part._id, cursor: null, digest: causeDigest([]) };
          }
        } else {
          const signature = job.signature;
          const rows = await this.members(ctx).find({ jobId: id, partitionId: signature.partitionId,
            ...(signature.cursor ? { $or: [{ role: { $gt: signature.cursor.role } },
              { role: signature.cursor.role, ...after(signature.cursor) }] } : {}),
          }, { session }).sort({ role: 1, ...order }).limit(BATCH).toArray();
          for (const row of rows) {
            this.stamp(ctx, row); signature.digest = causeDigest([signature.digest, row.role, row.evidenceKey]);
            signature.cursor = { ...tuple(row), role: row.role };
          }
          if (!rows.length) {
            const part = await this.partitions(ctx).findOne({ _id: signature.partitionId }, { session });
            if (!part?.classification) throw new ServiceUnavailableException('Incomplete stop classification'); this.stamp(ctx, part);
            await this.partitions(ctx).updateOne({ _id: part._id }, { $set: {
              membershipDigest: signature.digest, signatureDigest: causeDigest([signature.digest, part.classification]),
            } }, { session });
            job.signatureCursor = part._id; delete job.signature;
          }
        }
      }
      // Neither this state nor structure-ready acknowledges the pending generation or publishes any result.
      await this.jobs(ctx).replaceOne({ _id: id }, job, { session }); return job;
    });
  }
}
