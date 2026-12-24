import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { ProjectionInputStore, type ProjectionLease } from './projection-input';
import { causeDigest } from './normalization';
import { transitionFinality, type Finality } from './finality';
import type { StopPartition } from './paged-structure';
import type { StopSnapshot } from './types';

export interface PagedStopSnapshot extends Omit<StopSnapshot, 'members' | 'mergedFrom'> {
  coverage?: { horizon: string; status: 'retained' | 'limited'; reason?: 'retention-horizon' };
  membersRef: { jobId: string; partitionId: string }; membershipDigest: string;
  mergedFromRef: { jobId: string; parent: string }; lineageDigest: string;
}
export interface StopKeyRecord extends Document, Finality {
  _id: string; orgId: string; epoch: string; key: string; keySeq: number; live: boolean;
  structureId: string; partitionId: string; signature: string; splitFrom?: string; mergedInto?: string;
  revision: number; lastDigest?: string; lastLive?: PagedStopSnapshot;
}
interface Edge extends Document, Finality {
  _id: string; orgId: string; jobId: string; key: string; predKey: string; signature: string;
}
interface Absorber extends Document { _id: string; orgId: string; jobId: string; parent: string; child: string; keySeq: number }
interface LineageJob extends Document {
  _id: string; orgId: string; epoch: string; previousStructureId: string | null; prefix: number; atMs: number;
  phase: 'edges' | 'retire' | 'assign' | 'absorbers' | 'revisions' | 'lineage-ready'; cursor: string | null;
  revisionScan?: { key: string; childSeq: number; digest: string };
}
const BATCH = 64;
const emptyDigest = causeDigest([]);
const compact = <T extends object>(value: T): T => {
  for (const key of Object.keys(value) as (keyof T)[]) if (value[key] === undefined) delete value[key];
  return value;
};

/** Candidate-only lineage and immutable paged revision references; no marker/audit/notification effects. */
export class PagedStopLineage {
  constructor(private readonly store: OrgStore, private readonly input: ProjectionInputStore) {}
  private jobs(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<LineageJob>('stop_lineage_jobs'); }
  private records(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<StopKeyRecord>('stop_key_records'); }
  private parts(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<StopPartition>('stop_partitions'); }
  private edges(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<Edge>('stop_predecessors'); }
  private absorbers(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<Absorber>('stop_absorbers'); }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop lineage integrity failure');
  }

  private async append(ctx: OrgContext, record: StopKeyRecord, snapshot: PagedStopSnapshot, atMs: number,
    cause: 'arrival' | 'timer', byIngestSeq: number | undefined, session: ClientSession) {
    const { membersRef: _members, mergedFromRef: _lineage, ...logical } = snapshot;
    void _members; void _lineage;
    const digest = causeDigest(logical);
    if (digest === record.lastDigest) return;
    if (!Number.isSafeInteger(record.revision) || record.revision >= Number.MAX_SAFE_INTEGER) throw new ServiceUnavailableException('Stop revision sequence exhausted');
    record.revision++; record.lastDigest = digest;
    if (record.live) record.lastLive = snapshot;
    await this.store.for(ctx.orgId).collection<Document & { _id: string }>('stop_revisions').insertOne(compact({
      _id: causeDigest([record.epoch, record.key, record.revision]), orgId: ctx.orgId,
      epoch: record.epoch, key: record.key, seq: record.revision, at: new Date(atMs), cause, byIngestSeq, snapshot,
    }), { session });
    await this.records(ctx).replaceOne({ _id: record._id }, record, { session });
  }

  /** One due timer per step, before a strictly later arrival or inclusively at the final asOf. */
  async timer(ctx: OrgContext, lease: ProjectionLease, limitMs: number, strict: boolean,
    timeline: { prefix: number; phase: 'before' | 'after' }): Promise<boolean> {
    return this.input.withReadyInput(ctx, lease, async (session, source) => {
      const head = await this.store.for(ctx.orgId).collection<Document & { _id: string; orgId: string }>('stop_replay_heads')
        .findOne({ _id: source._id, prefix: timeline.prefix, phase: timeline.phase }, { session });
      if (!head) return false; this.stamp(ctx, head);
      const record = await this.records(ctx).find({ epoch: source._id, live: true, state: 'provisional',
        timerMs: strict ? { $lt: limitMs } : { $lte: limitMs },
      }, { session }).sort({ timerMs: 1, key: 1 }).limit(1).next();
      if (!record) return false;
      this.stamp(ctx, record);
      if (record.timerMs === undefined || !record.lastLive) throw new ServiceUnavailableException('Incomplete timer snapshot');
      const atMs = record.timerMs;
      record.state = 'final'; record.pointMs = atMs; delete record.timerMs;
      const snapshot = { ...record.lastLive, state: 'final' as const, finalizationPoint: new Date(atMs).toISOString() };
      delete snapshot.nextTimerAt;
      await this.append(ctx, record, snapshot, atMs, 'timer', undefined, session);
      return true;
    });
  }

  async step(ctx: OrgContext, lease: ProjectionLease, structureId: string,
    previousStructureId: string | null, prefix: number, atMs: number): Promise<LineageJob> {
    return this.input.withReadyInput(ctx, lease, async (session, source) => {
      const structure = await this.store.for(ctx.orgId).collection<Document & { _id: string; orgId: string }>('stop_structure_jobs').findOne({ _id: structureId }, { session });
      if (!structure || structure.phase !== 'structure-ready' || structure.inputId !== source._id || structure.prefix !== prefix) throw new ConflictException('Structure is not ready for lineage');
      this.stamp(ctx, structure);
      let job = await this.jobs(ctx).findOne({ _id: structureId }, { session });
      if (job?.phase === 'lineage-ready') { this.stamp(ctx, job); return job; }
      const head = await this.store.for(ctx.orgId).collection<Document & { _id: string; orgId: string }>('stop_replay_heads')
        .findOne({ _id: source._id, phase: 'lineage', 'current.structureId': structureId }, { session });
      if (!head) throw new ConflictException('Lineage timeline is sealed or moved'); this.stamp(ctx, head);
      if (!job) {
        job = { _id: structureId, orgId: ctx.orgId, epoch: source._id, previousStructureId, prefix, atMs, phase: 'edges', cursor: null };
        await this.jobs(ctx).insertOne(job, { session });
      }
      this.stamp(ctx, job);
      if (job.previousStructureId !== previousStructureId || job.atMs !== atMs || job.prefix !== prefix) throw new ConflictException('Lineage timeline changed');
      const members = this.store.for(ctx.orgId).collection<Document & { _id: string; orgId: string; evidenceKey: string; partitionId: string }>('stop_members');
      if (job.phase === 'edges') {
        const rows = await members.find({ jobId: structureId, role: 'anchor', ...(job.cursor ? { evidenceKey: { $gt: job.cursor } } : {}) }, { session }).sort({ evidenceKey: 1 }).limit(BATCH).toArray();
        for (const member of rows) {
          this.stamp(ctx, member); job.cursor = member.evidenceKey;
          if (!previousStructureId) continue;
          const previous = await members.findOne({ jobId: previousStructureId, evidenceKey: member.evidenceKey, role: 'anchor' }, { session });
          if (!previous) continue; this.stamp(ctx, previous);
          const oldPart = await this.parts(ctx).findOne({ _id: previous.partitionId }, { session });
          const newPart = await this.parts(ctx).findOne({ _id: member.partitionId }, { session });
          if (!oldPart || !newPart) throw new ServiceUnavailableException('Missing lineage partition');
          this.stamp(ctx, oldPart); this.stamp(ctx, newPart);
          const old = await this.records(ctx).findOne({ epoch: source._id, key: oldPart.key, live: true }, { session });
          if (!old) throw new ServiceUnavailableException('Missing live predecessor'); this.stamp(ctx, old);
          const edge = compact({ _id: causeDigest([structureId, newPart.key, old.key]), orgId: ctx.orgId,
            jobId: structureId, key: newPart.key, predKey: old.key, state: old.state, pointMs: old.pointMs, timerMs: old.timerMs, signature: old.signature });
          await this.edges(ctx).updateOne({ _id: edge._id }, { $setOnInsert: edge }, { upsert: true, session });
        }
        if (!rows.length) { job.phase = 'retire'; job.cursor = null; }
      } else if (job.phase === 'retire') {
        const rows = await this.records(ctx).find({ epoch: source._id, live: true, ...(job.cursor ? { key: { $gt: job.cursor } } : {}) }, { session }).sort({ key: 1 }).limit(BATCH).toArray();
        for (const record of rows) {
          this.stamp(ctx, record); job.cursor = record.key;
          if (!await this.parts(ctx).findOne({ jobId: structureId, key: record.key }, { session })) {
            await this.records(ctx).updateOne({ _id: record._id }, { $set: { live: false }, $unset: { timerMs: '' } }, { session });
          }
        }
        if (!rows.length) { job.phase = 'assign'; job.cursor = null; }
      } else if (job.phase === 'assign') {
        const parts = await this.parts(ctx).find({ jobId: structureId, ...(job.cursor ? { key: { $gt: job.cursor } } : {}) }, { session }).sort({ key: 1 }).limit(BATCH).toArray();
        for (const part of parts) {
          this.stamp(ctx, part); job.cursor = part.key;
          if (!part.signatureDigest) throw new ServiceUnavailableException('Missing structural signature');
          const count = await this.edges(ctx).countDocuments({ jobId: structureId, key: part.key }, { session });
          const first = await this.edges(ctx).findOne({ jobId: structureId, key: part.key }, { session });
          if (first) this.stamp(ctx, first);
          const children = first && count === 1 ? await this.edges(ctx).countDocuments({ jobId: structureId, predKey: first.predKey }, { session }) : 0;
          const kind = !count ? 'birth' : count > 1 ? 'merge' : children > 1 ? 'split' : 'continuation';
          const earliest = count > 1 ? await this.edges(ctx).find({ jobId: structureId, key: part.key, state: 'final' }, { session }).sort({ pointMs: 1 }).limit(1).next() : null;
          if (earliest) this.stamp(ctx, earliest);
          const previous = await this.records(ctx).findOne({ epoch: source._id, key: part.key }, { session });
          if (previous) this.stamp(ctx, previous);
          const finality = transitionFinality({ kind, key: part.key, atMs, computedF: part.last.occurredMs + source.policy.healthAfterMs + source.policy.latenessMs,
            signature: part.signatureDigest, returning: previous !== null && !previous.live, previousOwnPoint: previous?.pointMs,
            earliestFinalPoint: earliest?.pointMs, predecessor: first ? { key: first.predKey, state: first.state, pointMs: first.pointMs, timerMs: first.timerMs, signature: first.signature } : undefined });
          const record: StopKeyRecord = { ...(previous ?? { _id: causeDigest([source._id, part.key]), orgId: ctx.orgId,
            epoch: source._id, key: part.key, keySeq: part.keySeq, revision: 0 }),
            live: true, structureId, partitionId: part._id, signature: part.signatureDigest, state: finality.state };
          delete record.pointMs; delete record.timerMs; delete record.mergedInto;
          Object.assign(record, finality);
          if (kind === 'split' && part.key !== first!.predKey) record.splitFrom = first!.predKey;
          await this.records(ctx).replaceOne({ _id: record._id }, record, { upsert: true, session });
        }
        if (!parts.length) { job.phase = 'absorbers'; job.cursor = null; }
      } else if (job.phase === 'absorbers') {
        const rows = await this.records(ctx).find({ epoch: source._id, live: false, ...(job.cursor ? { key: { $gt: job.cursor } } : {}) }, { session }).sort({ key: 1 }).limit(BATCH).toArray();
        for (const record of rows) {
          this.stamp(ctx, record); job.cursor = record.key;
          const member = await members.findOne({ jobId: structureId, evidenceKey: record.key, role: 'anchor' }, { session });
          if (!member) throw new ServiceUnavailableException('Missing retired-key anchor'); this.stamp(ctx, member);
          const part = await this.parts(ctx).findOne({ _id: member.partitionId }, { session });
          if (!part) throw new ServiceUnavailableException('Missing absorber partition'); this.stamp(ctx, part);
          await this.records(ctx).updateOne({ _id: record._id }, { $set: { mergedInto: part.key } }, { session });
          await this.absorbers(ctx).insertOne({ _id: causeDigest([structureId, record.key]), orgId: ctx.orgId,
            jobId: structureId, parent: part.key, child: record.key, keySeq: record.keySeq }, { session });
        }
        if (!rows.length) { job.phase = 'revisions'; job.cursor = null; }
      } else if (job.phase === 'revisions') {
        if (!job.revisionScan) {
          const record = await this.records(ctx).find({ epoch: source._id, ...(job.cursor ? { key: { $gt: job.cursor } } : {}) }, { session }).sort({ key: 1 }).limit(1).next();
          if (!record) job.phase = 'lineage-ready';
          else {
            this.stamp(ctx, record);
            if (record.live) job.revisionScan = { key: record.key, childSeq: 0, digest: emptyDigest };
            else {
              if (!record.lastLive) throw new ServiceUnavailableException('Retired key has no live snapshot');
              const snapshot = { ...record.lastLive, retired: true, mergedInto: record.mergedInto,
                mergedFromRef: { jobId: structureId, parent: record.key }, lineageDigest: emptyDigest };
              delete snapshot.nextTimerAt;
              await this.append(ctx, record, compact(snapshot), atMs, 'arrival', prefix, session); job.cursor = record.key;
            }
          }
        } else {
          const scan = job.revisionScan;
          const children = await this.absorbers(ctx).find({ jobId: structureId, parent: scan.key, keySeq: { $gt: scan.childSeq } }, { session }).sort({ keySeq: 1 }).limit(BATCH).toArray();
          for (const child of children) { this.stamp(ctx, child); scan.childSeq = child.keySeq; scan.digest = causeDigest([scan.digest, child.child]); }
          if (!children.length) {
            const record = await this.records(ctx).findOne({ epoch: source._id, key: scan.key, live: true }, { session });
            if (!record) throw new ServiceUnavailableException('Missing revision key'); this.stamp(ctx, record);
            const part = await this.parts(ctx).findOne({ _id: record.partitionId }, { session });
            if (!part?.classification || !part.membershipDigest) throw new ServiceUnavailableException('Missing revision structure'); this.stamp(ctx, part);
            const snapshot: PagedStopSnapshot = compact({ episodeKey: record.key, state: record.state,
              class: part.classification.stopClass, note: part.classification.note, priority: part.classification.priority,
              membersRef: { jobId: record.structureId, partitionId: record.partitionId }, membershipDigest: part.membershipDigest,
              firstAnchorAt: new Date(part.firstMs).toISOString(), lastAnchorAt: new Date(part.last.occurredMs).toISOString(),
              recoveredAt: part.recovery ? new Date(part.recovery.occurredMs).toISOString() : undefined,
              finalizationPoint: record.state === 'final' && record.pointMs !== undefined ? new Date(record.pointMs).toISOString() : undefined,
              nextTimerAt: record.state === 'provisional' && record.timerMs !== undefined ? new Date(record.timerMs).toISOString() : undefined,
              mergedFromRef: { jobId: structureId, parent: record.key }, lineageDigest: scan.digest,
              splitFrom: record.splitFrom, retired: false });
            if (source.retentionHorizon) {
              // Receipt expiry may remove context on either side of an occurrence. Only an occurrence
              // beyond the complete expired-time envelope plus all association windows is independent.
              const window = source.policy.mergeGapMs + source.policy.healthAfterMs + source.policy.latenessMs +
                Math.max(source.policy.healthBeforeOperationMs, source.policy.healthBeforeWorkerMs);
              const limited = source.retentionExpiredThrough !== undefined && part.firstMs <= source.retentionExpiredThrough.getTime() + window;
              snapshot.coverage = { horizon: source.retentionHorizon.toISOString(), status: limited ? 'limited' : 'retained',
                ...(limited ? { reason: 'retention-horizon' as const } : {}) };
              if (limited) { snapshot.class = 'unresolved'; delete snapshot.note; }
            }
            await this.append(ctx, record, snapshot, atMs, 'arrival', prefix, session);
            job.cursor = record.key; delete job.revisionScan;
          }
        }
      }
      await this.jobs(ctx).replaceOne({ _id: structureId }, job, { session }); return job;
    });
  }
}
