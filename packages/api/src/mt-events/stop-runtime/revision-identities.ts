import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { causeDigest } from './normalization';

export interface StopSnapshotReference { epoch: string; key: string; revision: number }
export interface StopRevisionIdentity extends Document {
  _id: string; orgId: string; groupId: string; episodeKey: string; revision: number;
  digest: string; snapshotRef: StopSnapshotReference;
}
interface RevisionHead extends Document {
  _id: string; orgId: string; groupId: string; episodeKey: string;
  revision: number; digest: string; revisionId: string;
}

/**
 * Called only inside the publication's already fenced transaction. Replay-local revision numbers restart
 * for every generation; externally visible correction identities must not. Reservations may leave gaps
 * when a candidate is superseded, but only committed publications can expose their immutable identities.
 */
export class StopRevisionIdentityStore {
  constructor(private readonly store: OrgStore) {}
  private stamp(ctx: OrgContext, row: { orgId: string; groupId: string; episodeKey: string }, groupId: string, key: string) {
    if (row.orgId !== ctx.orgId || row.groupId !== groupId || row.episodeKey !== key) {
      throw new ServiceUnavailableException('Stop revision identity integrity failure');
    }
  }

  async reserve(ctx: OrgContext, groupId: string, key: string, digest: string,
    snapshotRef: StopSnapshotReference, session: ClientSession, publicationId: string | null = null): Promise<StopRevisionIdentity> {
    if (!session.inTransaction() || ![groupId, digest, snapshotRef.epoch].every(v => /^[a-f0-9]{64}$/.test(v)) ||
      typeof key !== 'string' || key.length < 1 || key.length > 256 || snapshotRef.key !== key ||
      !Number.isSafeInteger(snapshotRef.revision) || snapshotRef.revision < 1) {
      throw new ConflictException('A fenced transaction and valid stop revision identity are required');
    }
    const tenant = this.store.for(ctx.orgId), heads = tenant.collection<RevisionHead>('stop_revision_heads');
    const revisions = tenant.collection<StopRevisionIdentity>('stop_revision_identities');
    const headId = causeDigest([groupId, key]);
    const head = await heads.findOne({ _id: headId }, { session });
    let prior: StopRevisionIdentity | null = null;
    if (head) {
      this.stamp(ctx, head, groupId, key);
      if (!Number.isSafeInteger(head.revision) || head.revision < 1 ||
        head.revisionId !== causeDigest([groupId, key, head.revision])) {
        throw new ServiceUnavailableException('Invalid durable stop revision head');
      }
      prior = await revisions.findOne({ _id: head.revisionId }, { session });
      if (!prior) throw new ServiceUnavailableException('Missing immutable stop revision identity');
      this.stamp(ctx, prior, groupId, key);
      if (prior.revision !== head.revision || prior.digest !== head.digest) {
        throw new ServiceUnavailableException('Durable stop revision head changed');
      }
    } else if (await revisions.findOne({ groupId, episodeKey: key }, { session })) {
      throw new ServiceUnavailableException('Missing durable stop revision head');
    }
    if (publicationId) {
      const visible = await tenant.collection<Document & { orgId: string }>('stop_effects').findOne({
        sourceId: publicationId, groupId, kind: 'stop-revision', 'snapshotRef.key': key,
      }, { session });
      if (visible) {
        if (visible.orgId !== ctx.orgId || !Number.isSafeInteger(visible.durableRevision) || !head ||
          (visible.durableRevision as number) < 1 || (visible.durableRevision as number) > head.revision) {
          throw new ServiceUnavailableException('Visible stop revision requires identity migration');
        }
        const identity = await revisions.findOne({ _id: visible.factId as string }, { session });
        if (!identity) throw new ServiceUnavailableException('Missing visible stop revision identity');
        this.stamp(ctx, identity, groupId, key);
        if (identity.revision !== visible.durableRevision || identity.digest !== visible.factDigest) {
          throw new ServiceUnavailableException('Visible stop revision identity changed');
        }
        // A superseded, never-published candidate must not turn an unchanged visible result into a
        // second notification/fact. Prefer the current publication over later private reservations.
        if (identity.digest === digest) return identity;
      }
    }
    if (head?.digest === digest && prior) return prior;
    const revision = (head?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) throw new ServiceUnavailableException('Durable stop revision sequence exhausted');
    const row: StopRevisionIdentity = { _id: causeDigest([groupId, key, revision]), orgId: ctx.orgId,
      groupId, episodeKey: key, revision, digest, snapshotRef };
    await revisions.insertOne(row, { session });
    const next: RevisionHead = { _id: headId, orgId: ctx.orgId, groupId, episodeKey: key,
      revision, digest, revisionId: row._id };
    if (head) {
      const changed = await heads.replaceOne({ _id: headId, orgId: ctx.orgId, revision: head.revision }, next, { session });
      if (changed.matchedCount !== 1) throw new ConflictException('Durable stop revision advanced concurrently');
    } else await heads.insertOne(next, { session });
    return row;
  }
}
