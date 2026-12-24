import { ServiceUnavailableException } from '@nestjs/common';
import type { Document } from 'mongodb';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { ProjectionInputStore, type ProjectionInputPage, type ProjectionLease } from './projection-input';
import { PagedStopStructure } from './paged-structure';
import { PagedStopLineage, type StopKeyRecord } from './paged-lineage';
import { causeDigest } from './normalization';

export interface ReplayHead extends Document {
  _id: string; orgId: string; prefix: number; lastStructureId: string | null;
  phase: 'before' | 'structure' | 'lineage' | 'after' | 'replay-ready';
  current?: { seq: number; atMs: number; structureId: string }; nextDueAt?: Date | null;
}

/**
 * One bounded durable replay step. Budget exhaustion leaves a discoverable candidate, never a partial success.
 * A replay-ready head is still not an installed publication or an acknowledgment of the pending generation.
 */
export class PagedStopReplay {
  constructor(private readonly store: OrgStore, private readonly input: ProjectionInputStore,
    private readonly structure: PagedStopStructure, private readonly lineage: PagedStopLineage) {}
  private heads(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<ReplayHead>('stop_replay_heads'); }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Replay checkpoint integrity failure');
  }
  private async read(ctx: OrgContext, lease: ProjectionLease) {
    return this.input.withReadyInput(ctx, lease, async (session, source) => {
      let head = await this.heads(ctx).findOne({ _id: source._id }, { session });
      if (!head) {
        head = { _id: source._id, orgId: ctx.orgId, prefix: 0, phase: 'before', lastStructureId: null };
        await this.heads(ctx).insertOne(head, { session });
      }
      this.stamp(ctx, head); return { head, source };
    });
  }

  async advance(ctx: OrgContext, lease: ProjectionLease): Promise<ReplayHead> {
    const { head, source } = await this.read(ctx, lease);
    if (head.phase === 'replay-ready') return head;
    if (head.phase === 'before') {
      const next = await this.input.withReadyInput(ctx, lease, async (session) => {
        const page = await this.store.for(ctx.orgId).collection<ProjectionInputPage>('stop_input_pages').find({
          jobId: source._id, 'evidence.ingestSeq': { $gt: head.prefix },
        }, { session }).sort({ page: 1 }).limit(1).next();
        if (!page) return null;
        this.stamp(ctx, page);
        if (page.evidence.length > 128 || page.digest !== causeDigest([page.previousDigest, page.evidence])) throw new ServiceUnavailableException('Invalid replay input page');
        return page.evidence.find(e => e.ingestSeq > head.prefix) ?? null;
      });
      if (!next) {
        await this.input.withReadyInput(ctx, lease, async session => {
          await this.heads(ctx).updateOne({ _id: source._id, prefix: head.prefix, phase: 'before' }, { $set: { phase: 'after' } }, { session });
        });
      } else {
        const atMs = Date.parse(next.item.ingestedAt);
        if (!Number.isFinite(atMs)) throw new ServiceUnavailableException('Invalid replay arrival time');
        const fired = await this.lineage.timer(ctx, lease, atMs, true, { prefix: head.prefix, phase: 'before' });
        if (!fired) await this.input.withReadyInput(ctx, lease, async session => {
          await this.heads(ctx).updateOne({ _id: source._id, prefix: head.prefix, phase: 'before' }, { $set: {
            phase: 'structure', current: { seq: next.ingestSeq, atMs, structureId: causeDigest([source._id, next.ingestSeq]) },
          } }, { session });
        });
      }
    } else if (head.phase === 'structure') {
      if (!head.current) throw new ServiceUnavailableException('Missing replay arrival checkpoint');
      const structure = await this.structure.step(ctx, lease, head.current.seq);
      if (structure._id !== head.current.structureId) throw new ServiceUnavailableException('Replay structure identity changed');
      if (structure.phase === 'structure-ready') await this.input.withReadyInput(ctx, lease, async session => {
        await this.heads(ctx).updateOne({ _id: source._id, prefix: head.prefix, phase: 'structure', 'current.seq': head.current!.seq },
          { $set: { phase: 'lineage' } }, { session });
      });
    } else if (head.phase === 'lineage') {
      if (!head.current) throw new ServiceUnavailableException('Missing replay lineage checkpoint');
      const history = await this.lineage.step(ctx, lease, head.current.structureId, head.lastStructureId, head.current.seq, head.current.atMs);
      if (history.phase === 'lineage-ready') await this.input.withReadyInput(ctx, lease, async session => {
        await this.heads(ctx).updateOne({ _id: source._id, prefix: head.prefix, phase: 'lineage', 'current.seq': head.current!.seq },
          { $set: { phase: 'before', prefix: head.current!.seq, lastStructureId: head.current!.structureId }, $unset: { current: '' } }, { session });
      });
    } else if (head.phase === 'after') {
      const fired = await this.lineage.timer(ctx, lease, source.asOf.getTime(), false, { prefix: head.prefix, phase: 'after' });
      if (!fired) await this.input.withReadyInput(ctx, lease, async session => {
        const due = await this.store.for(ctx.orgId).collection<StopKeyRecord>('stop_key_records').find({ epoch: source._id,
          live: true, state: 'provisional', timerMs: { $exists: true } }, { session }).sort({ timerMs: 1, key: 1 }).limit(1).next();
        if (due) this.stamp(ctx, due);
        await this.heads(ctx).updateOne({ _id: source._id, prefix: head.prefix, phase: 'after' },
          { $set: { phase: 'replay-ready', nextDueAt: due?.timerMs !== undefined ? new Date(due.timerMs) : null } }, { session });
      });
    }
    return (await this.read(ctx, lease)).head;
  }
}
