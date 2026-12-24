import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { BSON } from 'mongodb';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../org-store';

export const NOTIFICATION_REPLAY_MS = 86_400_000;
export const NOTIFICATION_REPLAY_LIMIT = 128;
const LEASE_MS = 6_000;
export interface StreamState extends Document {
  _id: string; orgId: string; epoch: string; seq: number; fence: number;
  owner?: string; leaseUntil?: Date; token?: Document; checkedAt?: Date;
}
interface StreamEvent extends Document {
  _id: string; orgId: string; epoch: string; seq: number; expiresAt: Date;
}
export interface StreamLease { orgId: string; owner: string; fence: number }
export type StreamRead = { cursor: string; reset?: 'initial' | 'invalid-cursor' | 'replay-gap'; changed: boolean };
export function notificationCursor(orgId: string, epoch: string, seq: number): string {
  return `${orgId}.${epoch}.${seq}`;
}
/** A position grants nothing: reject foreign/malformed cursors without querying another tenant. */
export function parseNotificationCursor(value: unknown, orgId: string): { epoch: string; seq: number } | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const match = /^([a-z0-9]+)\.([a-f0-9-]{36})\.(0|[1-9][0-9]{0,15})$/i.exec(value);
  if (!match || match[1] !== orgId || !Number.isSafeInteger(Number(match[3]))) return null;
  return { epoch: match[2], seq: Number(match[3]) };
}

@Injectable()
export class NotificationStreamStore {
  constructor(private readonly orgs: OrgStore, private readonly mongo: MongoService) {}
  private states(orgId: string) { return this.orgs.for(orgId).collection<StreamState>('notification_stream_state'); }
  private events(orgId: string) { return this.orgs.for(orgId).collection<StreamEvent>('notification_stream_events'); }
  private stamp(state: StreamState | null, orgId: string): StreamState {
    if (!state || state.orgId !== orgId) throw new ServiceUnavailableException('Notification stream state unavailable');
    return state;
  }
  async acquire(orgId: string, owner: string): Promise<{ lease: StreamLease; state: StreamState } | null> {
    await this.orgs.ensureProvisioned(orgId);
    await this.states(orgId).updateOne({ _id: 'stream' }, {
      $setOnInsert: { orgId, epoch: randomUUID(), seq: 0, fence: 0 },
    }, { upsert: true });
    const state = await this.states(orgId).findOneAndUpdate({
      _id: 'stream', orgId, $or: [{ owner }, { leaseUntil: { $exists: false } }, { $expr: { $lte: ['$leaseUntil', '$$NOW'] } }],
    }, [{ $set: { owner, fence: { $add: ['$fence', 1] }, leaseUntil: { $add: ['$$NOW', LEASE_MS] } } },
      { $unset: 'checkedAt' }], { returnDocument: 'after' });
    if (!state) return null;
    this.stamp(state, orgId);
    return { lease: { orgId, owner, fence: state.fence }, state };
  }
  private owned(lease: StreamLease) {
    return { _id: 'stream', orgId: lease.orgId, owner: lease.owner, fence: lease.fence, $expr: { $gt: ['$leaseUntil', '$$NOW'] } };
  }
  /** Checkpoint and invalidation are one transaction; a stale pump cannot acknowledge newer work. */
  async capture(lease: StreamLease, token: Document, changed: boolean): Promise<void> {
    const id = createHash('sha256').update(BSON.EJSON.stringify(token)).digest('hex');
    await this.mongo.withTransaction(async session => {
      const state = this.stamp(await this.states(lease.orgId).findOne(this.owned(lease), { session }), lease.orgId);
      const eventId = `${state.epoch}:${id}`;
      const duplicate = changed && await this.events(lease.orgId).findOne({ _id: eventId, epoch: state.epoch }, { session });
      if (duplicate && duplicate.orgId !== lease.orgId) throw new ServiceUnavailableException('Notification journal integrity failure');
      const seq = state.seq + (changed && !duplicate ? 1 : 0);
      if (!Number.isSafeInteger(seq)) throw new ServiceUnavailableException('Notification journal capacity reached');
      const result = await this.states(lease.orgId).updateOne({ ...this.owned(lease), epoch: state.epoch, seq: state.seq }, [
        { $set: { seq, token: { $literal: token }, checkedAt: '$$NOW', leaseUntil: { $add: ['$$NOW', LEASE_MS] } } },
      ], { session });
      if (result.matchedCount !== 1) throw new ServiceUnavailableException('Notification capture lease changed');
      if (changed && !duplicate) {
        // Use database receipt time for retention; no event payload or provider credential is retained here.
        const renewed = this.stamp(await this.states(lease.orgId).findOne(this.owned(lease), { session }), lease.orgId);
        await this.events(lease.orgId).insertOne({ _id: eventId, orgId: lease.orgId, epoch: state.epoch, seq,
          expiresAt: new Date(renewed.checkedAt!.getTime() + NOTIFICATION_REPLAY_MS) }, { session });
      }
    });
  }
  /** Expired/missing source history explicitly changes epoch; old cursors must refresh a current snapshot. */
  async reset(lease: StreamLease): Promise<void> {
    const result = await this.states(lease.orgId).updateOne(this.owned(lease), {
      $set: { epoch: randomUUID(), seq: 0 }, $unset: { token: '', checkedAt: '' },
    });
    if (result.matchedCount !== 1) throw new ServiceUnavailableException('Notification capture lease changed');
  }
  async release(lease: StreamLease): Promise<void> {
    await this.states(lease.orgId).updateOne({ _id: 'stream', orgId: lease.orgId, owner: lease.owner, fence: lease.fence }, {
      $unset: { owner: '', leaseUntil: '', checkedAt: '' },
    });
  }
  async read(orgId: string, cursor?: string): Promise<StreamRead> {
    const state = this.stamp(await this.states(orgId).findOne({ _id: 'stream', orgId,
      checkedAt: { $exists: true }, $expr: { $gt: ['$leaseUntil', '$$NOW'] },
    }), orgId);
    const next = notificationCursor(orgId, state.epoch, state.seq);
    if (!cursor) return { cursor: next, reset: 'initial', changed: false };
    const parsed = parseNotificationCursor(cursor, orgId);
    if (!parsed || parsed.epoch !== state.epoch || parsed.seq > state.seq) {
      return { cursor: next, reset: 'invalid-cursor', changed: false };
    }
    if (parsed.seq === state.seq) return { cursor: next, changed: false };
    if (state.seq - parsed.seq > NOTIFICATION_REPLAY_LIMIT) return { cursor: next, reset: 'replay-gap', changed: false };
    // TTL is asynchronous: filter expired rows even when the janitor has not deleted them yet.
    const rows = await this.events(orgId).find({ epoch: state.epoch, seq: { $gt: parsed.seq, $lte: state.seq },
      $expr: { $gt: ['$expiresAt', '$$NOW'] } }).sort({ seq: 1 }).limit(NOTIFICATION_REPLAY_LIMIT).toArray();
    if (rows.some(row => row.orgId !== orgId)) throw new ServiceUnavailableException('Notification journal integrity failure');
    const complete = rows.length === state.seq - parsed.seq && rows.every((r, i) => r.orgId === orgId && r.seq === parsed.seq + i + 1);
    return complete ? { cursor: next, changed: true } : { cursor: next, reset: 'replay-gap', changed: false };
  }
}
