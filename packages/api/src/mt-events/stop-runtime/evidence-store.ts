import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../../org/org-store';
import type { OrgContext } from '../../org/org.service';
import { causeDigest, normalizedCause, type CauseFacts } from './normalization';
import type { EvidenceItem, GroupIdentity, Ownership, Priority } from './types';
import type { CauseBinding, EvidenceAssignment } from './assignment-types';

interface History extends Document {
  _id: string; orgId: string; accountId: string; resourceId: string; vmId: string | null;
  from: Date; until: Date | null; ownership: Ownership; priority: Priority; digest: string;
}
interface Head extends Document { _id: string; orgId: string; version: number; at: Date; captureFence?: number; rebindPending?: boolean; retentionHorizon?: Date;
  accountId?: string; resourceId?: string }
export interface CauseGroup extends Document {
  _id: string; orgId: string; accountId: string; resourceId: string; identity: GroupIdentity;
  historyVersion?: number; transferPending?: boolean; assignmentProjection?: boolean;
  generation: number; projectedGeneration: number; receivedAt: Date; pending: boolean;
  dueAt?: Date | null; owner?: string; fence?: number; leaseUntil?: Date;
  retentionHorizon?: Date; retentionExpiredThrough?: Date;
}
export interface CapturedCause extends Document {
  _id: string; orgId: string; accountId: string; resourceId: string; groupId: string;
  sourceId: string; digest: string; ingestSeq: number; receivedAt: Date; item: EvidenceItem;
  /** History version actually serialized with the initial assignment; provider facts remain immutable. */
  bindingVersion: number;
  assignmentSchema?: 1;
}
export interface TrustedObservation {
  observationId: string; accountId: string; resourceId: string; vmId: string | null;
  at: Date; ownership: Ownership; priority: Priority;
}
interface CauseInput { accountId: string; resourceId: string; sourceId: string; providerEventId: string; facts: CauseFacts; sourceDigest?: string }
export interface ExpiredCauseReceipt extends Document {
  _id: string; orgId: string; accountId: string; resourceId: string; digest: string; receivedAt: Date; horizon: Date;
}
/** An expired delivery is acknowledged as a receipt, never fabricated into a new evidence item. */
export class ExpiredCause extends ConflictException {
  constructor(readonly evidenceId: string) { super('Cause evidence expired at the retention horizon'); }
}
const safeId = (value: string) => typeof value === 'string' && /^[a-z0-9_.:-]{1,256}$/i.test(value);
export function canonicalStopResource(value: string): string {
  if (typeof value !== 'string' || value.length > 2048 || !/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.compute\/virtualmachines\/[^/]+$/i.test(value)) {
    throw new BadRequestException('A canonical VM resource identity is required');
  }
  return value.toLowerCase();
}
/** Durable capture primitive. Only trusted source/worker adapters may call it; it is not a public route. */
export class DurableCauseStore {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {}
  private groups(orgId: string) { return this.store.for(orgId).collection<CauseGroup>('stop_groups'); }
  private evidence(orgId: string) { return this.store.for(orgId).collection<CapturedCause>('stop_evidence'); }
  private history(orgId: string) { return this.store.for(orgId).collection<History>('stop_history'); }
  private heads(orgId: string) { return this.store.for(orgId).collection<Head>('stop_resource_heads'); }
  private stamp<T extends { orgId: string }>(ctx: OrgContext, value: T): T {
    if (value.orgId !== ctx.orgId) throw new ServiceUnavailableException('Cause-record integrity failure'); return value;
  }

  /** Caller supplies already-authorized local observation facts; no Azure/ambient credential read happens here. */
  async observe(ctx: OrgContext, value: TrustedObservation, session?: ClientSession): Promise<'recorded' | 'duplicate' | 'stale'> {
    if (!safeId(value.accountId) || !safeId(value.observationId) ||
      !(value.at instanceof Date) || !Number.isFinite(value.at.getTime()) || value.at.getUTCFullYear() < 1970 || value.at.getUTCFullYear() > 9999 ||
      !['owned', 'mismatch', 'unknown'].includes(value.ownership) || ![null, 'spot', 'regular'].includes(value.priority) ||
      (value.vmId !== null && !safeId(value.vmId))) throw new BadRequestException('Invalid trusted observation');
    const resourceId = canonicalStopResource(value.resourceId), id = causeDigest([value.accountId, resourceId, value.observationId]);
    const digest = causeDigest({ ...value, resourceId, at: value.at.toISOString() });
    await this.store.ensureProvisioned(ctx.orgId);
    const write = async (tx: ClientSession) => {
      const duplicate = await this.history(ctx.orgId).findOne({ _id: id }, { session: tx });
      if (duplicate) {
        this.stamp(ctx, duplicate);
        if (duplicate.digest !== digest) throw new ConflictException('Observation identity reused with different facts');
        return 'duplicate' as const;
      }
      const headId = causeDigest([value.accountId, resourceId]);
      const head = await this.heads(ctx.orgId).findOne({ _id: headId }, { session: tx });
      if (head) this.stamp(ctx, head);
      if (head && (head.accountId !== undefined || head.resourceId !== undefined) &&
        (head.accountId !== value.accountId || head.resourceId !== resourceId)) throw new ServiceUnavailableException('History head scope changed');
      // Do not let an old worker replace a newer incarnation/ownership observation.
      if (head && head.at > value.at) {
        await this.history(ctx.orgId).insertOne({ _id: id, orgId: ctx.orgId, accountId: value.accountId, resourceId,
          vmId: value.vmId, from: value.at, until: value.at, ownership: value.ownership, priority: value.priority,
          digest, stale: true }, { session: tx });
        await this.heads(ctx.orgId).updateOne({ _id: headId, orgId: ctx.orgId }, { $inc: { version: 1 } }, { session: tx });
        return 'stale' as const;
      }
      if (!head || head.at < value.at) {
        await this.history(ctx.orgId).updateMany({ accountId: value.accountId, resourceId, until: null },
          { $set: { until: value.at } }, { session: tx });
      }
      const sameInstantProof = head && head.at.getTime() === value.at.getTime() ? await this.history(ctx.orgId).findOne({
        accountId: value.accountId, resourceId, from: value.at, until: null,
        vmId: value.vmId, ownership: value.ownership, priority: value.priority,
      }, { session: tx }) : null;
      if (sameInstantProof) this.stamp(ctx, sameInstantProof);
      // Equal-time disagreeing observations deliberately overlap. Binding must remain unresolved, not pick one.
      await this.history(ctx.orgId).insertOne({ _id: id, orgId: ctx.orgId, accountId: value.accountId, resourceId,
        vmId: value.vmId, from: value.at, until: sameInstantProof ? value.at : null,
        ownership: value.ownership, priority: value.priority, digest }, { session: tx });
      await this.heads(ctx.orgId).updateOne({ _id: headId }, {
        $set: { orgId: ctx.orgId, accountId: value.accountId, resourceId, at: value.at, rebindPending: true }, $inc: { version: 1 },
      }, { upsert: true, session: tx });
      return 'recorded' as const;
    };
    return session ? write(session) : this.mongo.withTransaction(write);
  }

  /** Trusted internal history lookup; caller holds the resource-head transaction fence. */
  async bindingAt(ctx: OrgContext, accountId: string, resourceId: string, at: Date, session: ClientSession): Promise<CauseBinding> {
    const rows = await this.history(ctx.orgId).find({ accountId, resourceId, from: { $lte: at },
      $or: [{ until: null }, { until: { $gt: at } }] }, { session }).limit(2).toArray();
    rows.forEach(row => this.stamp(ctx, row));
    if (rows.length !== 1 || !rows[0].vmId) return { identity: { status: 'unresolved', reason: rows.length > 1 ? 'ambiguous-history' : 'no-incarnation-proof' } as GroupIdentity,
      ownership: 'unknown' as Ownership, priority: null as Priority };
    const row = rows[0];
    return { identity: { status: 'bound', vmId: row.vmId } as GroupIdentity, ownership: row.ownership, priority: row.priority };
  }

  /** Evidence and permanent arrival generation/pending discovery commit together, including caller-owned transactions. */
  async capture(ctx: OrgContext, input: CauseInput, session?: ClientSession): Promise<{ event: CapturedCause; duplicate: boolean }> {
    // Provider event IDs are opaque values, not paths or Mongo field names. Only our local account/source IDs
    // use the restricted grammar; hashing an opaque provider ID preserves separators without interpreting them.
    if (![input.accountId, input.sourceId].every(safeId) || typeof input.providerEventId !== 'string' ||
      input.providerEventId.length < 1 || input.providerEventId.length > 2048 ||
      (input.sourceDigest !== undefined && !/^[a-f0-9]{64}$/.test(input.sourceDigest))) throw new BadRequestException('Invalid cause source identity');
    const resourceId = canonicalStopResource(input.resourceId);
    const id = causeDigest([input.accountId, input.sourceId, input.providerEventId, input.facts.kind]);
    const validated = normalizedCause({ ...input.facts, evidenceKey: id, ingestSeq: 1, ingestedAt: '9999-12-31T23:59:59.999Z', ownership: 'unknown', priority: null },
      { status: 'unresolved', reason: 'validation' });
    const { evidenceKey: _key, ingestSeq: _seq, ingestedAt: _at, ownership: _own, priority: _priority, ...facts } = validated;
    void _key; void _seq; void _at; void _own; void _priority;
    const digest = causeDigest({ accountId: input.accountId, resourceId, sourceId: input.sourceId, facts,
      originalFactsDigest: causeDigest(input.facts), sourceDigest: input.sourceDigest ?? null });
    await this.store.ensureProvisioned(ctx.orgId);
    const write = async (tx: ClientSession) => {
      const previous = await this.evidence(ctx.orgId).findOne({ _id: id }, { session: tx });
      if (previous) {
        this.stamp(ctx, previous);
        if (previous.digest !== digest) throw new ConflictException('Cause identity reused with different facts');
        return { event: previous, duplicate: true };
      }
      const expired = await this.store.for(ctx.orgId).collection<ExpiredCauseReceipt>('stop_capture_receipts').findOne({ _id: id }, { session: tx });
      if (expired) {
        this.stamp(ctx, expired);
        if (expired.digest !== digest || expired.accountId !== input.accountId || expired.resourceId !== resourceId) {
          throw new ConflictException('Expired cause identity reused with different facts');
        }
        throw new ExpiredCause(id);
      }
      // A snapshot read alone is insufficient: a history update could commit after this read and miss a
      // concurrently inserted old assignment. Both paths write the same permanent head, forcing Mongo to
      // serialize/retry them. History changes retain rebindPending until the transfer worker has caught up.
      // Capture does not consume an observation version or acknowledge that outstanding rebind work.
      const head = await this.heads(ctx.orgId).findOneAndUpdate({ _id: causeDigest([input.accountId, resourceId]) }, {
        $setOnInsert: { orgId: ctx.orgId, accountId: input.accountId, resourceId, version: 0, at: new Date(0) }, $inc: { captureFence: 1 },
      }, { upsert: true, session: tx, returnDocument: 'after' });
      if (!head) throw new ServiceUnavailableException('Cause history fence unavailable');
      this.stamp(ctx, head);
      if (head.accountId === undefined && head.resourceId === undefined) {
        // Scope is known from this trusted capture and serialized by the head write above. Legacy
        // opaque heads are never guessed by the queue scanner or silently assigned from foreign data.
        await this.heads(ctx.orgId).updateOne({ _id: head._id, orgId: ctx.orgId },
          { $set: { accountId: input.accountId, resourceId } }, { session: tx });
      } else if (head.accountId !== input.accountId || head.resourceId !== resourceId) {
        throw new ServiceUnavailableException('Capture head scope changed');
      }
      const proof = await this.bindingAt(ctx, input.accountId, resourceId, new Date(facts.occurredAt), tx);
      const groupId = causeDigest([ctx.orgId, input.accountId, resourceId,
        proof.identity.status === 'bound' ? proof.identity.vmId : 'unresolved:' + id]);
      await this.groups(ctx.orgId).updateOne({ _id: groupId }, { $setOnInsert: {
        orgId: ctx.orgId, accountId: input.accountId, resourceId, identity: proof.identity, historyVersion: head.version,
        generation: 0, projectedGeneration: 0, pending: false, receivedAt: new Date(0),
        ...(head.retentionHorizon ? { retentionHorizon: head.retentionHorizon, retentionGeneration: 1 } : {}),
      } }, { upsert: true, session: tx });
      const group = await this.groups(ctx.orgId).findOneAndUpdate({ _id: groupId, orgId: ctx.orgId, generation: { $lt: Number.MAX_SAFE_INTEGER } }, [{
        $set: { generation: { $add: ['$generation', 1] }, pending: true, receivedAt: { $max: ['$$NOW', '$receivedAt'] } },
      }], { session: tx, returnDocument: 'after' });
      if (!group) throw new ServiceUnavailableException('Cause generation unavailable');
      this.stamp(ctx, group);
      const item = normalizedCause({ ...facts, evidenceKey: id, ingestSeq: group.generation,
        ingestedAt: group.receivedAt.toISOString(), ownership: proof.ownership, priority: proof.priority }, proof.identity);
      const event: CapturedCause = { _id: id, orgId: ctx.orgId, accountId: input.accountId, resourceId,
        groupId, sourceId: input.sourceId, digest, ingestSeq: group.generation, receivedAt: group.receivedAt, item, bindingVersion: head.version, assignmentSchema: 1 };
      await this.evidence(ctx.orgId).insertOne(event, { session: tx });
      await this.store.for(ctx.orgId).collection<EvidenceAssignment>('stop_assignments').insertOne({
        _id: event._id, orgId: ctx.orgId, accountId: input.accountId, resourceId, groupId,
        version: 0, bindingVersion: head.version, ...proof, updatedAt: group.receivedAt,
        arrivalAt: event.receivedAt, arrivalGroup: event.groupId, arrivalSeq: event.ingestSeq,
      }, { session: tx });
      return { event, duplicate: false };
    };
    return session ? write(session) : this.mongo.withTransaction(write);
  }
}
