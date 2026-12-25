import { ConflictException, Injectable } from '@nestjs/common';
import { randomBytes, createHash } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import type { AwsCostSnapshot } from '../../providers/aws/aws-cost-snapshot';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import type { CloudConnectionDoc } from './cloud-connections.repo';
import { generationOf } from '../../azure/ownership-names';

/** Persistence only. A future authenticated service must verify separate billing trust and explicit paid-query consent. */
export interface CloudCostBudget {
  _id: string; orgId: string; connectionId: string; generation: number; accountId: string; ownershipNonce: string;
  approvedBy: string; maxRequests: number; consumed: number; expiresAt: Date; status: 'active' | 'revoked';
  pricingScope: 'primary-billing-view'; requestPriceUsd: '0.01'; authorizationHash: string; dispatchFence: number;
}
export interface CloudCostQueryReservation {
  _id: string; orgId: string; connectionId: string; budgetId: string; requestId: string; payloadHash: string;
  state: 'reserved' | 'dispatching' | 'finished' | 'failed' | 'outcome-unknown'; fencedAt: Date | null; at: Date;
  sequence: number; generation: number; queryHash: string; actorId: string;
  completedAt?: Date; code?: string; snapshot?: AwsCostSnapshot;
  /** Plan §4: where this reservation's AWS calls go, pinned when it is made. Absent (every older reservation) = node. */
  adapterPath?: 'node' | 'csharp';
}
@Injectable()
export class CloudCostBudgetRepo {
  constructor(private readonly store: OrgStore) {}
  private budgets(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CloudCostBudget>('cloud_cost'); }
  private requests(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CloudCostQueryReservation>('cloud_cost'); }
  private async current(ctx: OrgContext, connection: CloudConnectionDoc, session?: ClientSession, fence = false) {
    const col = this.store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections');
    const filter = { _id: connection._id, orgId: ctx.orgId, provider: 'aws' as const, status: 'connected' as const, generation: connection.generation, scopeId: connection.scopeId };
    const doc = fence ? await col.findOneAndUpdate(filter, { $inc: { costQueryFence: 1 } }, { session, returnDocument: 'after' }) : await col.findOne(filter, { session });
    if (!doc) throw new ConflictException('AWS cost connection changed');
  }
  /** This records consent only; it neither grants IAM nor enables a paid provider query. No HTTP exposure. */
  async authorize(ctx: OrgContext, connection: CloudConnectionDoc, ownershipNonce: string, maxRequests: number, expiresAt: Date, approvalId = randomBytes(16).toString('hex')): Promise<CloudCostBudget> {
    if (!/^[a-f0-9]{32}$/.test(approvalId) || connection.orgId !== ctx.orgId || connection.provider !== 'aws' || connection.status !== 'connected' || !/^\d{12}$/.test(connection.scopeId)
      || generationOf(ownershipNonce) === null || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 100
      || !(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now() || expiresAt.getTime() > Date.now() + 3_600_000) throw new ConflictException('Invalid bounded AWS cost authorization');
    const authorizationHash = createHash('sha256').update(JSON.stringify([connection._id, connection.generation, connection.scopeId, ownershipNonce, maxRequests, ctx.userId])).digest('hex');
    const existing = await this.budgets(ctx).findOne({ _id: 'budget:' + approvalId, orgId: ctx.orgId });
    if (existing) { if (existing.authorizationHash !== authorizationHash) throw new ConflictException('Cost approval ID belongs to different terms'); return existing; }
    await this.current(ctx, connection);
    const budget: CloudCostBudget = { _id: 'budget:' + approvalId, orgId: ctx.orgId, connectionId: connection._id,
      generation: connection.generation, accountId: connection.scopeId, ownershipNonce, approvedBy: ctx.userId, maxRequests, consumed: 0,
      expiresAt, status: 'active', authorizationHash, dispatchFence: 0, pricingScope: 'primary-billing-view', requestPriceUsd: '0.01' };
    try { await this.budgets(ctx).insertOne(budget); return budget; }
    catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const raced = await this.budgets(ctx).findOne({ _id: budget._id, orgId: ctx.orgId });
      if (!raced || raced.authorizationHash !== authorizationHash) throw new ConflictException('Cost approval ID belongs to different terms');
      return raced;
    }
  }
  async reserve(ctx: OrgContext, connection: CloudConnectionDoc, budgetId: string, requestId: string, serverQueryHash: string, adapterPath: 'node' | 'csharp' = 'node') {
    if (!/^budget:[a-f0-9]{32}$/.test(budgetId) || !/^[a-f0-9]{32}$/.test(requestId) || !/^[a-f0-9]{64}$/.test(serverQueryHash)) throw new ConflictException('Invalid AWS cost request identity');
    const payloadHash = createHash('sha256').update(JSON.stringify([connection._id, connection.generation, budgetId, serverQueryHash, ctx.userId])).digest('hex');
    return this.store.withTransaction(async session => {
      const existing = await this.requests(ctx).findOne({ _id: 'request:' + requestId, orgId: ctx.orgId }, { session });
      if (existing) {
        if (existing.payloadHash !== payloadHash) throw new ConflictException('Cost request ID belongs to another query');
        return { fresh: false, reservation: existing };
      }
      await this.current(ctx, connection, session);
      const budget = await this.budgets(ctx).findOne({ _id: budgetId, orgId: ctx.orgId, connectionId: connection._id, generation: connection.generation, accountId: connection.scopeId, status: 'active', expiresAt: { $gt: new Date() } }, { session });
      if (!budget || budget.consumed >= budget.maxRequests) throw new ConflictException('Paid AWS query budget is unavailable or exhausted');
      const charged = await this.budgets(ctx).updateOne({ _id: budgetId, orgId: ctx.orgId, status: 'active', consumed: budget.consumed, expiresAt: { $gt: new Date() } }, { $inc: { consumed: 1 } }, { session });
      if (charged.modifiedCount !== 1) throw new ConflictException('Paid AWS query budget changed');
      const ordered = await this.store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections').findOneAndUpdate(
        { _id: connection._id, orgId: ctx.orgId, generation: connection.generation, status: 'connected' },
        { $inc: { costQuerySequence: 1 } }, { session, returnDocument: 'after' });
      if (!ordered || !Number.isSafeInteger(ordered.costQuerySequence)) throw new ConflictException('Cost query sequence unavailable');
      const reservation: CloudCostQueryReservation = { _id: 'request:' + requestId, orgId: ctx.orgId, connectionId: connection._id, budgetId, requestId, payloadHash, state: 'reserved', fencedAt: null, at: new Date(),
        sequence: ordered.costQuerySequence!, generation: connection.generation, queryHash: serverQueryHash, actorId: ctx.userId, adapterPath };
      await this.requests(ctx).insertOne(reservation, { session });
      return { fresh: true, reservation };
    }, { timeoutMS: 10_000 });
  }
  /** Sole send fence: never place an SDK call inside a retried Mongo transaction callback. */
  async fence(ctx: OrgContext, connection: CloudConnectionDoc, reservation: CloudCostQueryReservation): Promise<void> {
    await this.store.withTransaction(async session => {
      await this.current(ctx, connection, session, true);
      // Write the budget too, so revocation cannot race a read-only snapshot check.
      const active = await this.budgets(ctx).updateOne({ _id: reservation.budgetId, orgId: ctx.orgId, connectionId: connection._id,
        generation: connection.generation, accountId: connection.scopeId, status: 'active', expiresAt: { $gt: new Date() } }, { $inc: { dispatchFence: 1 } }, { session });
      if (active.matchedCount !== 1) throw new ConflictException('Paid query authorization expired or was revoked');
      const fenced = await this.requests(ctx).updateOne({ _id: reservation._id, orgId: ctx.orgId, connectionId: connection._id, payloadHash: reservation.payloadHash, budgetId: reservation.budgetId, state: 'reserved', fencedAt: null },
        { $set: { state: 'dispatching', fencedAt: new Date() } }, { session });
      if (fenced.modifiedCount !== 1) throw new ConflictException('Paid query was already dispatched');
    }, { timeoutMS: 10_000 });
  }
  /** Reads persisted results only. A later-finishing older query never replaces a newer result. */
  async cached(ctx: OrgContext, connection: CloudConnectionDoc) {
    const scope = { orgId: ctx.orgId, connectionId: connection._id, generation: connection.generation, _id: { $regex: '^request:' } };
    const latest = await this.requests(ctx).findOne(scope, { sort: { sequence: -1 } });
    const result = await this.requests(ctx).findOne({ ...scope, state: 'finished', snapshot: { $exists: true } }, { sort: { sequence: -1 } });
    return { latest, result };
  }
  /** Provider I/O has already ended. Only the durable dispatch owner can record a response. */
  async finish(ctx: OrgContext, reservation: CloudCostQueryReservation, outcome:
    { state: 'finished'; snapshot: AwsCostSnapshot } | { state: 'failed' | 'outcome-unknown'; code: string; dispatched?: boolean }): Promise<void> {
    const filter = { _id: reservation._id, orgId: ctx.orgId, connectionId: reservation.connectionId,
      budgetId: reservation.budgetId, payloadHash: reservation.payloadHash, generation: reservation.generation };
    // Success and uncertain writes require an actual send fence. Definite preflight failure requires no send.
    const expected = outcome.state === 'failed' && !outcome.dispatched ? 'reserved' as const : 'dispatching' as const;
    const fields = outcome.state === 'finished'
      ? { state: outcome.state, snapshot: outcome.snapshot, completedAt: new Date() }
      : { state: outcome.state, code: outcome.code, completedAt: new Date() };
    const saved = await this.requests(ctx).updateOne({ ...filter, state: expected }, { $set: fields });
    if (saved.modifiedCount !== 1) throw new ConflictException('Cost query already settled or not dispatched');
  }
  async budget(ctx: OrgContext, connection: CloudConnectionDoc, id: string) {
    return this.budgets(ctx).findOne({ _id: id, orgId: ctx.orgId, connectionId: connection._id, generation: connection.generation });
  }
  async revoke(ctx: OrgContext, connectionId: string, budgetId: string): Promise<boolean> {
    const result = await this.budgets(ctx).updateOne({ _id: budgetId, orgId: ctx.orgId, connectionId }, { $set: { status: 'revoked' } });
    return result.matchedCount === 1;
  }
}
