import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { ProjectionInputStore, type ProjectionInputJob, type ProjectionLease } from './projection-input';
import type { CauseGroup } from './evidence-store';
import type { PagedStopSnapshot, StopKeyRecord } from './paged-lineage';
import type { ReplayHead } from './paged-replay';
import type { GroupIdentity, Policy } from './types';
import { causeDigest } from './normalization';
import { StopRevisionIdentityStore } from './revision-identities';

interface EffectManifest extends Document {
  revisionIdentityVersion?: 1; retractionSchema?: 1; recordsComplete?: boolean; retractionsComplete?: boolean; retractionCursor?: number;
  _id: string; orgId: string; groupId: string; generation: number; baseSequence: number;
  phase: 'building' | 'ready'; cursor: string | null; count: number; digest: string;
}
export interface StopEffect extends Document {
  _id: string; orgId: string; sourceId: string; groupId: string; ordinal: number; sequence: number;
  kind: 'stop-revision' | 'projection'; factId: string; factDigest: string;
  durableRevision?: number;
  snapshotRef?: { epoch: string; key: string; revision: number }; state: 'pending' | 'applied' | 'superseded';
}
export interface StopPublication extends Document {
  revisionIdentityVersion?: 1;
  _id: string; orgId: string; groupId: string; generation: number; accountId: string; resourceId: string;
  identity: GroupIdentity; policy: Policy; policyDigest: string; asOf: Date; installedAt: Date;
  previousId: string | null; sequenceStart: number; sequenceEnd: number; commandCount: number; commandDigest: string;
  replayId: string; structureId: string | null; nextDueAt: Date | null;
  retentionHorizon?: Date; retentionExpiredThrough?: Date;
}

/** Bounded staging plus one atomic pointer/ack commit. It creates NO marker/audit/notification effect itself. */
export class StopPublicationStore {
  constructor(private readonly store: OrgStore, private readonly input: ProjectionInputStore) {}
  private manifests(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<EffectManifest>('stop_effect_manifests'); }
  private effects(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<StopEffect>('stop_effects'); }
  private groups(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CauseGroup>('stop_groups'); }
  private publications(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<StopPublication>('stop_publications'); }
  private stamp(ctx: OrgContext, value: { orgId: string }) {
    if (value.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop publication integrity failure');
  }

  /** Missing versions are legacy state, never an instruction to silently relabel old commands. */
  assertIdentitySchema(ctx: OrgContext, row: { orgId: string; revisionIdentityVersion?: number }): void {
    this.stamp(ctx, row);
    if (row.revisionIdentityVersion !== 1) throw new ServiceUnavailableException('Stop publication requires revision identity migration');
  }

  async stage(ctx: OrgContext, lease: ProjectionLease): Promise<EffectManifest> {
    return this.input.withReadyInput(ctx, lease, async (session, source) => {
      const head = await this.store.for(ctx.orgId).collection<ReplayHead>('stop_replay_heads').findOne({ _id: source._id, phase: 'replay-ready' }, { session });
      if (!head) throw new ConflictException('Replay is not complete'); this.stamp(ctx, head);
      const group = await this.groups(ctx).findOne({ _id: lease.groupId }, { session });
      if (!group) throw new ServiceUnavailableException('Missing publication group'); this.stamp(ctx, group);
      let manifest = await this.manifests(ctx).findOne({ _id: source._id }, { session });
      if (!manifest) {
        manifest = { revisionIdentityVersion: 1, retractionSchema: 1, _id: source._id, orgId: ctx.orgId, groupId: lease.groupId, generation: lease.generation,
          baseSequence: (group.nextEffectSequence as number | undefined) ?? 0, phase: 'building', cursor: null, count: 0, digest: causeDigest([]) };
        await this.manifests(ctx).insertOne(manifest, { session });
      }
      this.assertIdentitySchema(ctx, manifest);
      if (manifest.retractionSchema !== 1) throw new ServiceUnavailableException('Stop manifest requires retraction migration');
      if (manifest.phase === 'ready') return manifest;
      const append = async (command: Pick<StopEffect, 'kind' | 'factId' | 'factDigest' | 'snapshotRef' | 'durableRevision'>) => {
        const ordinal = manifest!.count + 1, sequence = manifest!.baseSequence + ordinal;
        if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new ServiceUnavailableException('Stop effect sequence exhausted');
        const effect: StopEffect = { _id: causeDigest([source._id, ordinal]), orgId: ctx.orgId, sourceId: source._id,
          groupId: lease.groupId, ordinal, sequence, state: 'pending', kind: command.kind, factId: command.factId, factDigest: command.factDigest,
          ...(command.snapshotRef ? { snapshotRef: command.snapshotRef } : {}) };
        if (command.durableRevision !== undefined) effect.durableRevision = command.durableRevision;
        await this.effects(ctx).insertOne(effect, { session });
        const { state: _state, ...immutable } = effect; void _state;
        manifest!.count = ordinal; manifest!.digest = causeDigest([manifest!.digest, immutable]);
      };
      const records = manifest.recordsComplete ? [] : await this.store.for(ctx.orgId).collection<StopKeyRecord>('stop_key_records').find({ epoch: source._id,
        ...(manifest.cursor ? { key: { $gt: manifest.cursor } } : {}),
      }, { session }).sort({ key: 1 }).limit(64).toArray();
      for (const record of records) {
        this.stamp(ctx, record);
        if (record.revision < 1 || !record.lastDigest) throw new ServiceUnavailableException('Incomplete stop revision');
        const revision = await this.store.for(ctx.orgId).collection<Document & { orgId: string; snapshot: PagedStopSnapshot }>('stop_revisions')
          .findOne({ epoch: source._id, key: record.key, seq: record.revision }, { session });
        if (!revision) throw new ServiceUnavailableException('Missing immutable stop revision'); this.stamp(ctx, revision);
        const { membersRef: _members, mergedFromRef: _lineage, ...logical } = revision.snapshot;
        void _members; void _lineage;
        if (causeDigest(logical) !== record.lastDigest) throw new ServiceUnavailableException('Immutable stop snapshot digest changed');
        const identity = await new StopRevisionIdentityStore(this.store).reserve(ctx, lease.groupId, record.key,
          causeDigest([record.lastDigest, source.policyDigest]),
          { epoch: source._id, key: record.key, revision: record.revision }, session,
          (group.publicationId as string | undefined) ?? null);
        await append({ kind: 'stop-revision', factId: identity._id, factDigest: identity.digest,
          snapshotRef: identity.snapshotRef, durableRevision: identity.revision });
        manifest.cursor = record.key;
      }
      if (!records.length) manifest.recordsComplete = true;
      if (manifest.recordsComplete && !manifest.retractionsComplete) {
        const previousId = (group.publicationId as string | undefined) ?? null;
        const previous = previousId ? await this.publications(ctx).findOne({ _id: previousId }, { session }) : null;
        if (previousId && !previous) throw new ServiceUnavailableException('Missing previous retraction publication');
        if (previous) {
          this.assertIdentitySchema(ctx, previous);
          if (previous.groupId !== lease.groupId || previous.accountId !== group.accountId || previous.resourceId !== group.resourceId) {
            throw new ServiceUnavailableException('Previous retraction publication scope changed');
          }
        }
        const priorEffects = previous ? await this.effects(ctx).find({ sourceId: previous._id, kind: 'stop-revision',
          ordinal: { $gt: manifest.retractionCursor ?? 0 },
        }, { session }).sort({ ordinal: 1 }).limit(64).toArray() : [];
        for (const old of priorEffects) {
          this.stamp(ctx, old);
          if (old.groupId !== lease.groupId || !old.snapshotRef) throw new ServiceUnavailableException('Invalid retraction source');
          const ref = old.snapshotRef;
          if (!await this.store.for(ctx.orgId).collection<StopKeyRecord>('stop_key_records').findOne({ epoch: source._id, key: ref.key }, { session })) {
            const row = await this.store.for(ctx.orgId).collection<Document & { orgId: string; snapshot: PagedStopSnapshot }>('stop_revisions')
              .findOne({ epoch: ref.epoch, key: ref.key, seq: ref.revision }, { session });
            if (!row) throw new ServiceUnavailableException('Missing retraction snapshot'); this.stamp(ctx, row);
            const { membersRef: _m, mergedFromRef: _l, ...oldLogical } = row.snapshot; void _m; void _l;
            if (causeDigest([causeDigest(oldLogical), previous!.policyDigest]) !== old.factDigest) throw new ServiceUnavailableException('Retraction snapshot digest changed');
            if (!row.snapshot.retired) {
              const limited = !source.transfer && source.retentionHorizon && source.retentionExpiredThrough;
              const snapshot: PagedStopSnapshot = { ...row.snapshot, retired: limited ? false : true };
              if (limited) {
                snapshot.class = 'unresolved'; delete snapshot.note;
                snapshot.coverage = { horizon: source.retentionHorizon!.toISOString(), status: 'limited', reason: 'retention-horizon' };
              }
              delete snapshot.nextTimerAt;
              const { membersRef: _members, mergedFromRef: _lineage, ...logical } = snapshot; void _members; void _lineage;
              const reference = { epoch: source._id, key: ref.key, revision: 1 };
              await this.store.for(ctx.orgId).collection<Document & { _id: string }>('stop_revisions').insertOne({
                _id: causeDigest([source._id, ref.key, 1]), orgId: ctx.orgId, epoch: source._id, key: ref.key, seq: 1,
                at: source.asOf, cause: limited ? 'retention-horizon' : 'assignment-retraction', snapshot,
              }, { session });
              const identity = await new StopRevisionIdentityStore(this.store).reserve(ctx, lease.groupId, ref.key,
                causeDigest([causeDigest(logical), source.policyDigest]), reference, session, previousId);
              await append({ kind: 'stop-revision', factId: identity._id, factDigest: identity.digest,
                snapshotRef: identity.snapshotRef, durableRevision: identity.revision });
            }
          }
          manifest.retractionCursor = old.ordinal;
        }
        if (!priorEffects.length) manifest.retractionsComplete = true;
      }
      if (manifest.recordsComplete && manifest.retractionsComplete) {
        await append({ kind: 'projection', factId: causeDigest([lease.groupId, lease.generation, 'projection']),
          factDigest: causeDigest([head.lastStructureId, source.policyDigest, source.asOf.toISOString()]) });
        manifest.phase = 'ready';
      }
      await this.manifests(ctx).replaceOne({ _id: source._id }, manifest, { session }); return manifest;
    });
  }

  private async prepared(ctx: OrgContext, lease: ProjectionLease, source: ProjectionInputJob,
    session: ClientSession): Promise<StopPublication> {
    const manifest = await this.manifests(ctx).findOne({ _id: source._id, phase: 'ready' }, { session });
    const head = await this.store.for(ctx.orgId).collection<ReplayHead>('stop_replay_heads').findOne({ _id: source._id, phase: 'replay-ready' }, { session });
    const group = await this.groups(ctx).findOne({ _id: lease.groupId }, { session });
    if (!manifest || !head || !group) throw new ConflictException('Publication manifest is not complete');
    this.assertIdentitySchema(ctx, manifest);
    if (manifest.retractionSchema !== 1 || !manifest.recordsComplete || !manifest.retractionsComplete) throw new ServiceUnavailableException('Stop manifest requires retraction migration');
    this.stamp(ctx, head); this.stamp(ctx, group);
    if (manifest.count < 1 || manifest.baseSequence !== ((group.nextEffectSequence as number | undefined) ?? 0) ||
      await this.effects(ctx).countDocuments({ sourceId: source._id }, { session }) !== manifest.count) throw new ConflictException('Publication manifest changed');
    const publication: StopPublication = { revisionIdentityVersion: 1, _id: source._id, orgId: ctx.orgId, groupId: lease.groupId,
      generation: lease.generation, accountId: group.accountId, resourceId: group.resourceId, identity: group.identity,
      policy: source.policy, policyDigest: source.policyDigest, asOf: source.asOf, installedAt: group.leaseAcquiredAt as Date,
      previousId: (group.publicationId as string | undefined) ?? null,
      sequenceStart: manifest.baseSequence + 1, sequenceEnd: manifest.baseSequence + manifest.count,
      commandCount: manifest.count, commandDigest: manifest.digest, replayId: head._id,
      structureId: head.lastStructureId, nextDueAt: head.nextDueAt ?? null };
    if (source.retentionHorizon) publication.retentionHorizon = source.retentionHorizon;
    if (source.retentionExpiredThrough) publication.retentionExpiredThrough = source.retentionExpiredThrough;
    return publication;
  }

  /** Complete immutable candidate only; no visibility pointer or pending acknowledgment changes. */
  async candidate(ctx: OrgContext, lease: ProjectionLease): Promise<StopPublication> {
    return this.input.withReadyInput(ctx, lease, (session, source) => this.prepared(ctx, lease, source, session));
  }

  async install(ctx: OrgContext, lease: ProjectionLease): Promise<StopPublication> {
    if (lease.transfer) throw new ConflictException('Transfer candidates require atomic coordinated publication');
    // A lost commit response is an idempotent read even after pending=false or a later generation appeared.
    const id = causeDigest([lease.groupId, lease.generation]);
    const prior = await this.publications(ctx).findOne({ _id: id });
    if (prior) { this.assertIdentitySchema(ctx, prior); return prior; }
    try { return await this.input.withReadyInput(ctx, lease, async (session, source) => {
      const publication = await this.prepared(ctx, lease, source, session);
      // Use server commit-attempt time, not the host clock or the moment the lease was originally acquired.
      const updated = await this.groups(ctx).findOneAndUpdate({ _id: lease.groupId, orgId: ctx.orgId,
        generation: lease.generation, owner: lease.owner, fence: lease.fence, pending: true,
      }, [{ $set: { publicationId: source._id, projectedGeneration: lease.generation, pending: false,
        dueAt: publication.nextDueAt, nextEffectSequence: publication.sequenceEnd, publishedAt: '$$NOW', leaseUntil: new Date(0) } },
        { $unset: 'owner' }], { session, returnDocument: 'after' });
      if (!updated) throw new ConflictException('Publication generation superseded'); this.stamp(ctx, updated);
      publication.installedAt = updated.publishedAt as Date;
      await this.publications(ctx).insertOne(publication, { session }); return publication;
    }); } catch (error) {
      const committed = await this.publications(ctx).findOne({ _id: id });
      if (committed) { this.assertIdentitySchema(ctx, committed); return committed; }
      throw error;
    }
  }
}
