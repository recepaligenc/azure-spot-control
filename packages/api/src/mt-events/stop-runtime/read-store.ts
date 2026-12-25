import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Document, ClientSession } from 'mongodb';
import { performance } from 'node:perf_hooks';
import type { StopCauseCursor, StopCauseEntry, StopCausePage, StopCauseSummary } from '@idlezero/contracts';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import type { CauseGroup } from './evidence-store';
import type { StopRevisionIdentity } from './revision-identities';
import type { PagedStopSnapshot } from './paged-lineage';
import { ProjectionInputStore } from './projection-input';
import { StopPublicationStore, type StopEffect, type StopPublication } from './publication-store';
import { StopTransferPublicationStore } from './transfer-publication';
import { causeDigest } from './normalization';
import { canonicalStopResource } from './evidence-store';
type RevisionRow = Document & { orgId: string; snapshot: PagedStopSnapshot };

/** One transactional published snapshot per page; a changed root requires an explicit client restart. */
export class StopCauseReadStore {
  private readonly visibility: StopTransferPublicationStore;
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {
    this.visibility = new StopTransferPublicationStore(store, mongo,
      new StopPublicationStore(store, new ProjectionInputStore(store, mongo)));
  }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop read integrity failure');
  }
  async page(ctx: OrgContext, groupId: string, take = 50, cursor?: StopCauseCursor): Promise<StopCausePage> {
    if (!/^[a-f0-9]{64}$/.test(groupId) || !Number.isSafeInteger(take) || take < 1 || take > 100 ||
      (cursor && (!/^[a-f0-9]{64}$/.test(cursor.publicationId) || !Number.isSafeInteger(cursor.afterOrdinal) || cursor.afterOrdinal < 0))) {
      throw new ConflictException('Invalid stop page cursor or size');
    }
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId);
      const group = await tenant.collection<CauseGroup>('stop_groups').findOne({ _id: groupId }, { session });
      if (!group) throw new NotFoundException('Stop group not found'); this.stamp(ctx, group);
      const publication = await this.visibility.current(ctx, groupId, session);
      if (cursor && cursor.publicationId !== publication?._id) throw new ConflictException('Stop publication changed; restart pagination');
      if (!publication) return { publicationId: null, generation: null, pending: true, effectsPending: false, provenance: 'durable', replayable: false, entries: [], next: null };
      if (publication.groupId !== groupId || publication.accountId !== group.accountId || publication.resourceId !== group.resourceId) {
        throw new ServiceUnavailableException('Stop read publication scope changed');
      }
      const effects = await tenant.collection<StopEffect>('stop_effects').find({ sourceId: publication._id,
        kind: 'stop-revision', ordinal: { $gt: cursor?.afterOrdinal ?? 0 } }, { session }).sort({ ordinal: 1 }).limit(take + 1).toArray();
      const more = effects.length > take; if (more) effects.pop();
      const entries: StopCauseEntry[] = [];
      for (const effect of effects) {
        entries.push(await this.entry(ctx, groupId, publication, effect, session));
      }
      return { publicationId: publication._id, generation: publication.generation, pending: group.pending || group.transferPending === true,
        effectsPending: ((group.appliedEffectSequence as number | undefined) ?? 0) < publication.sequenceEnd,
        provenance: 'durable', replayable: !publication.retentionExpiredThrough, entries,
        next: more ? { publicationId: publication._id, afterOrdinal: effects[effects.length - 1].ordinal } : null };
    });
  }
  private async entry(ctx: OrgContext, groupId: string, publication: StopPublication, effect: StopEffect, session: ClientSession,
    loaded?: { identity: StopRevisionIdentity | null; revision: RevisionRow | null }): Promise<StopCauseEntry> {
      const tenant = this.store.for(ctx.orgId);
        this.stamp(ctx, effect);
        if (effect.groupId !== groupId || !Number.isSafeInteger(effect.ordinal) || effect.ordinal < 1 ||
          effect._id !== causeDigest([publication._id, effect.ordinal])) throw new ServiceUnavailableException('Stop read command changed');
        const identity = loaded ? loaded.identity : await tenant.collection<StopRevisionIdentity>('stop_revision_identities').findOne({ _id: effect.factId }, { session });
        if (!identity) throw new ServiceUnavailableException('Missing published stop identity'); this.stamp(ctx, identity);
        if (identity.groupId !== groupId || identity.revision !== effect.durableRevision || identity.digest !== effect.factDigest ||
          causeDigest(identity.snapshotRef) !== causeDigest(effect.snapshotRef)) throw new ServiceUnavailableException('Published stop identity changed');
        const ref = identity.snapshotRef;
        const revision = loaded ? loaded.revision : await tenant.collection<RevisionRow>('stop_revisions')
          .findOne({ epoch: ref.epoch, key: ref.key, seq: ref.revision }, { session });
        if (!revision) throw new ServiceUnavailableException('Missing published stop snapshot'); this.stamp(ctx, revision);
        const snapshot = revision.snapshot, { membersRef: _m, mergedFromRef: _l, ...logical } = snapshot; void _m; void _l;
        if (snapshot.episodeKey !== identity.episodeKey || causeDigest([causeDigest(logical), publication.policyDigest]) !== identity.digest) {
          throw new ServiceUnavailableException('Published stop snapshot digest changed');
        }
        const entry: StopCauseEntry = { revisionId: identity._id, groupId, episodeKey: identity.episodeKey, revision: identity.revision,
          classification: snapshot.class, state: snapshot.state, retired: snapshot.retired,
          firstAnchorAt: snapshot.firstAnchorAt, lastAnchorAt: snapshot.lastAnchorAt,
          ...(snapshot.recoveredAt ? { recoveredAt: snapshot.recoveredAt } : {}), policyVersion: publication.policy.policyVersion };
        if (snapshot.coverage) entry.coverage = snapshot.coverage;
        return entry;

  }

  /** Exact snapshot count, bounded cursor memory. Capacity/timeout fails the entire read, never a partial tally. */
  async summary(ctx: OrgContext, from: Date, to: Date, scope?: { accountId: string; resourceId: string; vmId: string | null }): Promise<StopCauseSummary> {
    if (![from, to].every(d => d instanceof Date && Number.isFinite(d.getTime())) || from > to || to.getTime() - from.getTime() > 90 * 86400000) {
      throw new ConflictException('Invalid stop summary window');
    }
    const started = performance.now();
    if (scope && (!/^[a-z0-9_.:-]{1,256}$/i.test(scope.accountId) || canonicalStopResource(scope.resourceId) !== scope.resourceId ||
      (scope.vmId !== null && !/^[a-z0-9_.:-]{1,256}$/i.test(scope.vmId)))) throw new ConflictException('Invalid stop summary scope');
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId);
      const result: StopCauseSummary = { from: from.toISOString(), to: to.toISOString(), confirmed: 0, provisional: 0,
        limited: 0, groups: 0, pendingGroups: 0, coverage: 'none', provenance: 'durable' };
      let incomplete = false;
      const filter = scope ? { accountId: scope.accountId, resourceId: scope.resourceId, 'identity.status': 'bound', 'identity.vmId': scope.vmId } : {};
      const groups = tenant.collection<CauseGroup>('stop_groups').find(filter, { session, maxTimeMS: 20000 }).batchSize(32);
      try {
        for await (const group of groups) {
          if (performance.now() - started > 20000) throw new ServiceUnavailableException('Stop summary exceeds read capacity');
          this.stamp(ctx, group); result.groups++;
          const head = await tenant.collection<Document & { orgId: string }>('stop_resource_heads').findOne({
            _id: causeDigest([group.accountId, group.resourceId]) as never }, { session });
          if (!head) throw new ServiceUnavailableException('Missing stop summary resource'); this.stamp(ctx, head);
          const pending = group.pending || group.transferPending || head.retentionPending || head.policyPending || head.rebindPending;
          if (pending) result.pendingGroups++;
          const publication = await this.visibility.current(ctx, group._id, session);
          if (!publication) { incomplete = true; continue; }
          if (publication.groupId !== group._id || publication.accountId !== group.accountId || publication.resourceId !== group.resourceId) {
            throw new ServiceUnavailableException('Stop summary publication scope changed');
          }
          incomplete ||= Boolean(pending || publication.retentionExpiredThrough);
          let seen = 0, digest = causeDigest([]);
          const addCommand = (effect: StopEffect) => {
            if (effect.ordinal !== ++seen || effect.sequence !== publication.sequenceStart + seen - 1) throw new ServiceUnavailableException('Stop summary command sequence changed');
            const { state: _state, markerOutcome: _outcome, ...immutable } = effect; void _state; void _outcome;
            digest = causeDigest([digest, immutable]);
          };
          const effects = tenant.collection<StopEffect>('stop_effects').aggregate<StopEffect & { proof: StopRevisionIdentity[]; body: RevisionRow[] }>([
            { $match: { sourceId: publication._id, kind: 'stop-revision' } }, { $sort: { ordinal: 1 } },
            { $lookup: { from: tenant.collection('stop_revision_identities').collectionName, localField: 'factId', foreignField: '_id', as: 'proof' } },
            { $lookup: { from: tenant.collection('stop_revisions').collectionName,
              let: { epoch: '$snapshotRef.epoch', key: '$snapshotRef.key', revision: '$snapshotRef.revision' },
              pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$epoch', '$$epoch'] }, { $eq: ['$key', '$$key'] }, { $eq: ['$seq', '$$revision'] }] } } }], as: 'body' } },
          ], { session, maxTimeMS: 20000 }).batchSize(64);
          try {
            for await (const joined of effects) {
              if (performance.now() - started > 20000) throw new ServiceUnavailableException('Stop summary exceeds read capacity');
              const { proof, body, ...effect } = joined;
              if (proof.length !== 1 || body.length !== 1) throw new ServiceUnavailableException('Missing stop summary proof or snapshot');
              const entry = await this.entry(ctx, group._id, publication, effect, session, { identity: proof[0], revision: body[0] });
              addCommand(effect);
              if (entry.retired) continue;
              if (entry.coverage?.status !== 'limited' && entry.state === 'final' && entry.recoveredAt && entry.recoveredAt >= result.from && entry.recoveredAt <= result.to) {
                result.recoveries = (result.recoveries ?? 0) + 1;
              }
              if (entry.firstAnchorAt < result.from || entry.firstAnchorAt > result.to) continue;
              if (entry.coverage?.status === 'limited') { result.limited++; continue; }
              if (entry.classification === 'evicted' && entry.state === 'final') result.confirmed++;
              else if (entry.classification === 'evicted-provisional' || (entry.classification === 'evicted' && entry.state === 'provisional')) result.provisional++;
            }
          } finally { await effects.close(); }
          const projection = await tenant.collection<StopEffect>('stop_effects').findOne({ sourceId: publication._id, kind: 'projection' }, { session });
          if (!projection) throw new ServiceUnavailableException('Missing stop summary projection command'); this.stamp(ctx, projection);
          addCommand(projection);
          if (!Number.isSafeInteger(publication.commandCount) || seen !== publication.commandCount || digest !== publication.commandDigest) {
            throw new ServiceUnavailableException('Stop summary publication manifest changed');
          }
        }
      } finally { await groups.close(); }
      result.coverage = result.groups === 0 ? 'none' : incomplete ? 'partial' : 'retained';
      return result;
    });
  }

}
