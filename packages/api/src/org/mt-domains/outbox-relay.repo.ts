import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import type { ClientSession, Document } from 'mongodb';
import { OrgStore } from '../org-store';
import { MongoService } from '../../mongo/mongo.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import type { OrgContext } from '../org.service';
import type { OutboxDoc } from './domains-store';
import { safeEventId, safeEventType } from './outbox-policy';

export type RelayDoc = Omit<OutboxDoc, 'state'> & Document & {
  state: 'pending' | 'dispatched' | 'quarantined';
  relay?: { attempts: number; leaseToken: string | null; leaseUntil: Date | null; nextAttemptAt: Date | null;
    quarantineRevision: number; code?: string; dispatchedAt?: Date; topic?: string; partition?: number; offset?: string };
};

@Injectable()
export class OutboxRelayRepo {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService, private readonly audit: MongoAuditRepo) {}
  private rows(orgId: string) { return this.store.for(orgId).collection<RelayDoc>('outbox'); }
  private live(orgId: string, row: RelayDoc) {
    return { _id: row._id, orgId, state: 'pending' as const, 'relay.leaseToken': row.relay!.leaseToken,
      $expr: { $gt: ['$relay.leaseUntil', '$$NOW'] } };
  }
  async claim(orgId: string): Promise<RelayDoc | null> {
    await this.store.ensureProvisioned(orgId);
    // Mongo's clock fences leases, including stale owners with a skewed application clock.
    return this.rows(orgId).findOneAndUpdate({ orgId, state: 'pending', $expr: { $and: [
      { $lte: [{ $ifNull: ['$relay.leaseUntil', new Date(0)] }, '$$NOW'] },
      { $lte: [{ $ifNull: ['$relay.nextAttemptAt', new Date(0)] }, '$$NOW'] },
    ] } }, [{ $set: {
      'relay.leaseToken': randomUUID(), 'relay.leaseUntil': { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: 30_000 } },
      'relay.attempts': { $add: [{ $ifNull: ['$relay.attempts', 0] }, 1] },
      'relay.quarantineRevision': { $ifNull: ['$relay.quarantineRevision', 0] },
    } }], { sort: { createdAt: 1, _id: 1 }, returnDocument: 'after' });
  }
  async acknowledge(orgId: string, row: RelayDoc, ack: { topic: string; partition: number; offset: string }): Promise<boolean> {
    const r = await this.rows(orgId).updateOne(this.live(orgId, row), [{ $set: { state: 'dispatched',
      'relay.dispatchedAt': '$$NOW', 'relay.topic': ack.topic, 'relay.partition': ack.partition, 'relay.offset': ack.offset,
      'relay.leaseToken': null, 'relay.leaseUntil': null, 'relay.code': null, 'relay.nextAttemptAt': null } }]);
    return r.matchedCount === 1;
  }
  async defer(orgId: string, row: RelayDoc, delayMs: number): Promise<boolean> {
    const r = await this.rows(orgId).updateOne(this.live(orgId, row), [{ $set: {
      'relay.nextAttemptAt': { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: delayMs } },
      'relay.leaseToken': null, 'relay.leaseUntil': null, 'relay.code': 'broker-unavailable',
    } }]);
    return r.matchedCount === 1;
  }
  async quarantine(orgId: string, row: RelayDoc, code: string): Promise<boolean> {
    return this.mongo.withTransaction(async (session) => {
      const changed = await this.rows(orgId).findOneAndUpdate(this.live(orgId, row), [{ $set: { state: 'quarantined',
        'relay.quarantineRevision': { $add: ['$relay.quarantineRevision', 1] }, 'relay.code': { $literal: code },
        'relay.leaseToken': null, 'relay.leaseUntil': null, 'relay.nextAttemptAt': null,
      } }], { session, returnDocument: 'after' });
      if (!changed) return false;
      const ctx: OrgContext = { orgId, userId: 'system:outbox-relay', role: 'org-admin', subtreeIds: [orgId] };
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'outbox-delivery-failed',
        providerEventId: `outbox:${createHash('sha256').update(JSON.stringify(row._id)).digest('hex')}:${changed.relay!.quarantineRevision}`, detail: `Event delivery paused; reason=${code}. An authorized operator must review and retry.` }, session);
      return true;
    });
  }
  async retry(ctx: OrgContext, id: string, revision: number, reason: string): Promise<void> {
    await this.store.ensureProvisioned(ctx.orgId);
    await this.mongo.withTransaction(async (session: ClientSession) => {
      const row = await this.rows(ctx.orgId).findOne({ _id: id, orgId: ctx.orgId }, { session });
      if (!row) throw new NotFoundException('Event not found');
      if (row.state !== 'quarantined' || row.relay?.quarantineRevision !== revision) throw new ConflictException('Event changed; reload before retry');
      const changed = await this.rows(ctx.orgId).updateOne({ _id: id, orgId: ctx.orgId, state: 'quarantined', 'relay.quarantineRevision': revision },
        { $set: { state: 'pending', 'relay.leaseToken': null, 'relay.leaseUntil': null, 'relay.nextAttemptAt': null } }, { session });
      if (changed.matchedCount !== 1) throw new ConflictException('Event changed; reload before retry');
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'outbox-delivery-retry',
        providerEventId: `outbox-retry:${id}:${revision}`, detail: reason }, session);
    });
  }
  async status(orgId: string) {
    const rows = this.rows(orgId);
    const [pending, dispatched, quarantined, integrityBlocked, failed] = await Promise.all([
      rows.countDocuments({ orgId, state: 'pending' }), rows.countDocuments({ orgId, state: 'dispatched' }),
      rows.countDocuments({ orgId, state: 'quarantined' }), rows.countDocuments({ orgId: { $ne: orgId } }),
      rows.find({ orgId, state: 'quarantined' }, { projection: { payload: 0 } }).sort({ createdAt: 1, _id: 1 }).limit(50).toArray(),
    ]);
    return { pending, dispatched, quarantined, integrityBlocked, failed: failed.map(r => ({ id: safeEventId(r._id), type: safeEventType(r.type),
      revision: Number.isSafeInteger(r.relay?.quarantineRevision) ? r.relay!.quarantineRevision : null,
      code: ['invalid-event', 'identity-mismatch', 'event-too-large'].includes(r.relay?.code ?? '') ? r.relay!.code : 'invalid-event',
      attempts: Number.isSafeInteger(r.relay?.attempts) ? r.relay!.attempts : null,
      createdAt: typeof r.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(r.createdAt) && Number.isFinite(Date.parse(r.createdAt)) ? new Date(r.createdAt).toISOString() : null })) };
  }
}
