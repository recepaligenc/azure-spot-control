import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { MongoAuditRepo } from '../../org/repos/audit.repo';
import { MongoVmsRepo, type VmDoc } from '../../org/repos/vms.repo';
import { MongoAccountsRepo, type AccountDoc } from '../../org/repos/accounts.repo';
import { vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import type { CauseGroup } from './evidence-store';
import type { PagedStopSnapshot, StopKeyRecord } from './paged-lineage';
import type { StopRevisionIdentity } from './revision-identities';
import { causeDigest } from './normalization';
import { ProjectionInputStore } from './projection-input';
import { StopPublicationStore, type StopEffect, type StopPublication } from './publication-store';
import { StopTransferPublicationStore } from './transfer-publication';

/** One installed command per transaction. Local opt-in only: no production DI or legacy-writer cutover. */
export class StopEffectWorker {
  private readonly publications: StopPublicationStore;
  private readonly visibility: StopTransferPublicationStore;
  private readonly audit: MongoAuditRepo;
  private readonly vms: MongoVmsRepo;
  private readonly accounts: MongoAccountsRepo;
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {
    this.publications = new StopPublicationStore(store, new ProjectionInputStore(store, mongo));
    this.visibility = new StopTransferPublicationStore(store, mongo, this.publications);
    this.audit = new MongoAuditRepo(store); this.vms = new MongoVmsRepo(store); this.accounts = new MongoAccountsRepo(store);
  }
  private stamp(ctx: OrgContext, row: { orgId: string }) {
    if (row.orgId !== ctx.orgId) throw new ServiceUnavailableException('Stop effect integrity failure');
  }
  async step(ctx: OrgContext, groupId: string, owner: string): Promise<'applied' | 'idle' | 'blocked' | 'contended'> {
    if (!/^[a-f0-9]{64}$/.test(groupId) || !/^[a-z0-9_.:-]{1,128}$/i.test(owner)) throw new ConflictException('Invalid stop effect identity');
    await this.store.ensureProvisioned(ctx.orgId);
    return this.mongo.withTransaction(async session => {
      const tenant = this.store.for(ctx.orgId), groups = tenant.collection<CauseGroup>('stop_groups');
      const prior = await groups.findOne({ _id: groupId }, { session });
      if (!prior) return 'idle'; this.stamp(ctx, prior);
      const account = await tenant.collection<AccountDoc>('accounts').findOne({ _id: prior.accountId }, { session });
      if (account) { this.stamp(ctx, account); if (!await this.accounts.fenceStopCapture(ctx, account, session)) return 'blocked'; }
      const heads = tenant.collection<Document & { _id: string; orgId: string }>('stop_resource_heads');
      const head = await heads.findOneAndUpdate({ _id: causeDigest([prior.accountId, prior.resourceId]), orgId: ctx.orgId },
        { $inc: { effectChecks: 1 } }, { session, returnDocument: 'after' });
      if (!head) throw new ServiceUnavailableException('Missing stop effect resource fence'); this.stamp(ctx, head);
      if (head.rebindPending || head.policyPending || head.retentionPending || prior.transferPending) return 'blocked';
      const group = await groups.findOneAndUpdate({ _id: groupId, orgId: ctx.orgId,
        $expr: { $lte: [{ $ifNull: ['$effectLeaseUntil', new Date(0)] }, '$$NOW'] },
      }, [{ $set: { effectOwner: owner, effectFence: { $add: [{ $ifNull: ['$effectFence', 0] }, 1] },
        effectLeaseUntil: { $add: ['$$NOW', 6000] } } }], { session, returnDocument: 'after' });
      if (!group) return 'contended'; this.stamp(ctx, group);
      const applied = (group.appliedEffectSequence as number | undefined) ?? 0, next = applied + 1;
      if (!Number.isSafeInteger(next) || applied < 0) throw new ServiceUnavailableException('Stop effect sequence exhausted');
      const visible = await this.visibility.current(ctx, groupId, session);
      let source = visible && visible.sequenceStart <= next && visible.sequenceEnd >= next ? visible : null;
      if (!source) source = await tenant.collection<StopPublication>('stop_publications').find({ groupId,
        sequenceStart: { $lte: next }, sequenceEnd: { $gte: next } }, { session }).sort({ sequenceStart: -1 }).limit(1).next();
      if (!source) {
        if (visible && next <= visible.sequenceEnd) throw new ServiceUnavailableException('Missing installed stop effect sequence');
        await groups.updateOne({ _id: groupId }, { $set: { effectLeaseUntil: new Date(0) }, $unset: { effectOwner: '' } }, { session });
        return 'idle';
      }
      this.publications.assertIdentitySchema(ctx, source);
      if (source.groupId !== groupId || source.accountId !== group.accountId || source.resourceId !== group.resourceId) {
        throw new ServiceUnavailableException('Stop effect publication scope changed');
      }
      const effects = tenant.collection<StopEffect>('stop_effects');
      const effect = await effects.findOne({ sourceId: source._id, sequence: next }, { session });
      if (!effect) throw new ServiceUnavailableException('Missing installed stop effect'); this.stamp(ctx, effect);
      if (effect.groupId !== groupId || effect.ordinal !== next - source.sequenceStart + 1 ||
        effect._id !== causeDigest([source._id, effect.ordinal]) || effect.state !== 'pending') {
        throw new ServiceUnavailableException('Installed stop effect changed');
      }
      let markerOutcome: string | null = null;
      if (effect.kind === 'stop-revision') {
        const identity = await tenant.collection<StopRevisionIdentity>('stop_revision_identities').findOne({ _id: effect.factId }, { session });
        if (!identity) throw new ServiceUnavailableException('Missing stop effect revision identity'); this.stamp(ctx, identity);
        if (identity.groupId !== groupId || identity.digest !== effect.factDigest || identity.revision !== effect.durableRevision ||
          causeDigest(identity.snapshotRef) !== causeDigest(effect.snapshotRef)) throw new ServiceUnavailableException('Stop effect identity changed');
        const ref = identity.snapshotRef;
        const row = await tenant.collection<Document & { orgId: string; snapshot: PagedStopSnapshot }>('stop_revisions')
          .findOne({ epoch: ref.epoch, key: ref.key, seq: ref.revision }, { session });
        if (!row) throw new ServiceUnavailableException('Missing stop effect snapshot'); this.stamp(ctx, row);
        const { membersRef: _members, mergedFromRef: _lineage, ...logical } = row.snapshot; void _members; void _lineage;
        if (causeDigest([causeDigest(logical), source.policyDigest]) !== identity.digest) throw new ServiceUnavailableException('Stop effect snapshot digest changed');
        await this.audit.appendStopRevision(ctx, { factId: identity._id, groupId, digest: identity.digest, resourceId: source.resourceId,
          classification: row.snapshot.class, state: row.snapshot.state, retired: row.snapshot.retired,
          occurredAt: new Date(row.snapshot.firstAnchorAt), recoveredAt: row.snapshot.recoveredAt, receivedAt: source.installedAt,
          coverage: row.snapshot.coverage }, session);
      } else if (effect.kind === 'projection') {
        if (effect.factId !== causeDigest([groupId, source.generation, 'projection']) ||
          effect.factDigest !== causeDigest([source.structureId, source.policyDigest, source.asOf.toISOString()])) {
          throw new ServiceUnavailableException('Stop projection effect digest changed');
        }
        markerOutcome = visible?._id === source._id && group.generation === source.generation && !group.pending
          ? await this.marker(ctx, group, source, account, head._id, session) : 'superseded';
      } else throw new ServiceUnavailableException('Unknown installed stop effect');
      await effects.updateOne({ _id: effect._id, state: 'pending' }, { $set: { state: 'applied',
        ...(markerOutcome ? { markerOutcome } : {}) } }, { session });
      await groups.updateOne({ _id: groupId, effectOwner: owner, effectFence: group.effectFence },
        { $set: { appliedEffectSequence: next, effectLeaseUntil: new Date(0) }, $unset: { effectOwner: '' } }, { session });
      return 'applied';
    });
  }

  private async marker(ctx: OrgContext, group: CauseGroup, source: StopPublication, account: AccountDoc | null,
    headId: string, session: ClientSession): Promise<'applied' | 'superseded'> {
    if (group.identity.status !== 'bound' || !account) return 'superseded';
    const tenant = this.store.for(ctx.orgId), escaped = source.resourceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mirrors = await tenant.collection<VmDoc>('vms').find({ accountId: source.accountId,
      azureId: { $regex: `^${escaped}$`, $options: 'i' } }, { session }).limit(2).toArray();
    if (mirrors.length !== 1) return 'superseded';
    const mirror = mirrors[0]; this.stamp(ctx, mirror);
    if (mirror.vmId !== group.identity.vmId || !mirror.vmIdSeenAt || !Number.isSafeInteger(mirror.observedPowerVersion) ||
      mirror.deleting || mirror.quarantinedAt || !vmBelongsToOrgAccount({ name: mirror.name,
        tags: mirror.tagsJson as Record<string, string> ?? {} }, account.spOrgNonce).ok) return 'superseded';
    const history = await tenant.collection<Document & { orgId: string }>('stop_history')
      .find({ accountId: source.accountId, resourceId: source.resourceId, until: null }, { session }).limit(2).toArray();
    for (const row of history) this.stamp(ctx, row);
    if (history.length !== 1 || history[0].vmId !== mirror.vmId || history[0].ownership !== 'owned') return 'superseded';
    const latest = await tenant.collection<StopKeyRecord>('stop_key_records').find({ epoch: source.replayId, live: true }, { session })
      .sort({ 'lastLive.lastAnchorAt': -1, key: 1 }).limit(1).next();
    if (latest) {
      this.stamp(ctx, latest);
      if (!latest.lastLive) throw new ServiceUnavailableException('Missing live stop marker snapshot');
    }
    const snapshot = latest?.lastLive;
    if (snapshot && latest) {
      const published = await tenant.collection<StopEffect>('stop_effects').findOne({ sourceId: source._id,
        kind: 'stop-revision', 'snapshotRef.key': latest.key }, { session });
      if (published) this.stamp(ctx, published);
      const { membersRef: _members, mergedFromRef: _lineage, ...logical } = snapshot; void _members; void _lineage;
      if (!published || published.state !== 'applied' ||
        published.factDigest !== causeDigest([causeDigest(logical), source.policyDigest])) {
        throw new ServiceUnavailableException('Stop marker snapshot differs from published revision');
      }
    }
    const down = ['stopped', 'deallocated'].includes(mirror.observedPowerState ?? '');
    if (!down && mirror.observedPowerState !== 'running') return 'superseded';
    const active = down && snapshot && !snapshot.retired && !snapshot.recoveredAt && snapshot.state === 'final';
    const occurredAt = snapshot ? new Date(snapshot.lastAnchorAt) : null;
    const head = await tenant.collection<Document & { _id: string; orgId: string }>('stop_resource_heads')
      .findOneAndUpdate({ _id: headId, orgId: ctx.orgId },
        [{ $set: { effectMarkerVersion: { $add: [{ $ifNull: ['$effectMarkerVersion', 0] }, 1] } } }], { session, returnDocument: 'after' });
    if (!head || !Number.isSafeInteger(head.effectMarkerVersion)) throw new ServiceUnavailableException('Stop marker version exhausted');
    return await this.vms.applyStopProjection(ctx, mirror, { version: head.effectMarkerVersion as number, publicationId: source._id,
      classification: snapshot?.class ?? (source.retentionExpiredThrough ? 'unresolved' : 'none'),
      coverage: snapshot?.coverage ?? (source.retentionHorizon && source.retentionExpiredThrough
        ? { horizon: source.retentionHorizon.toISOString(), status: 'limited', reason: 'retention-horizon' } : undefined),
      evictedAt: active && snapshot.class === 'evicted' ? occurredAt : null,
      interruptedAt: active && snapshot.class === 'interrupted' ? occurredAt : null, occurredAt }, session) ? 'applied' : 'superseded';
  }
}
