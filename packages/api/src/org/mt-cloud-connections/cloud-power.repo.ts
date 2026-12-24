import { ConflictException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { ClientSession, Filter } from 'mongodb';
import type { CloudPowerInputV1, CloudPowerResultV1 } from '../../../../contracts/src/cloud-connections';
import type { OrgContext } from '../org.service';
import { OrgStore } from '../org-store';
import type { CloudConnectionDoc } from './cloud-connections.repo';

export interface CloudPowerRecord extends Omit<CloudPowerResultV1, 'action'> {
  action: 'start' | 'stop' | 'schedule' | 'override';
  _id: string; orgId: string; actorUserId: string; payloadHash: string; generation: number;
  lockId: string; nonce: string; fencedAt: Date | null;
  resolution?: { kind: 'operator-attestation'; actorUserId: string; reason: string; at: string };
  intent?: { patch: Record<string, string>; expectedRevision: string; afterRevision: string; observed: boolean };
  acknowledgeComputeCharges?: boolean;
  manualIntentRequired?: boolean;
  automaticApprovalId?: string;
  dispatchPhase?: 'intent' | 'power';
  lastDispatchAt?: Date;
  /** Plan §4: the AWS path fixed when the record was created; every phase and recovery uses it. Absent = 'node'. */
  adapterPath?: 'node' | 'csharp';
}
export interface CloudAutomationApproval {
  id: string; connectionId: string; resourceId: string; generation: number; nonce: string; actorUserId: string;
  revision: string; acknowledgeComputeCharges: boolean; state: 'approved' | 'paused'; at: string; reason?: string;
}
export interface PowerHead { _id: string; orgId: string; version: number; automation?: CloudAutomationApproval; }
@Injectable()
export class CloudPowerRepo {
  constructor(private readonly store: OrgStore) {}
  private col(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CloudPowerRecord>('cloud_power'); }
  private async current(ctx: OrgContext, connection: CloudConnectionDoc, session: ClientSession, fence = false, schedule = false): Promise<void> {
    const collection = this.store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections');
    const filter: Filter<CloudConnectionDoc> = { _id: connection._id, orgId: ctx.orgId,
      generation: connection.generation, status: 'connected', provider: 'aws', 'aws.control.status': 'verified',
      'aws.control.nonce': connection.aws!.control!.nonce };
    if (schedule) Object.assign(filter, { 'aws.schedule.status': 'verified', 'aws.schedule.nonce': connection.aws!.control!.nonce,
      'aws.ownershipNonce': connection.aws!.control!.nonce, 'aws.schedule.externalId': connection.aws?.schedule?.externalId });
    // Write the connection too: a read-only snapshot check would allow write skew with concurrent revocation.
    const found = fence ? await collection.findOneAndUpdate(filter, { $inc: { 'aws.control.dispatchFence': 1 } }, { session, returnDocument: 'after' })
      : await collection.findOne(filter, { session });
    if (!found) throw new ConflictException('AWS control connection changed; reload before acting');
  }
  async get(ctx: OrgContext, connectionId: string, requestId: string): Promise<CloudPowerRecord | null> {
    return this.col(ctx).findOne({ _id: 'req:' + requestId, orgId: ctx.orgId, connectionId });
  }
  async list(ctx: OrgContext, connectionId: string): Promise<CloudPowerRecord[]> {
    return this.col(ctx).find({ orgId: ctx.orgId, connectionId, action: { $in: ['start', 'stop'] }, _id: { $regex: '^req:' } }).sort({ at: -1 }).limit(50).toArray();
  }
  async pending(ctx: OrgContext, connectionId: string, resourceId: string): Promise<{ version: number; pending: CloudPowerRecord | null }> {
    const hash = createHash('sha256').update(resourceId).digest('hex'), lockId = 'vm:' + hash;
    const head = await this.store.for(ctx.orgId).collection<PowerHead>('cloud_power').findOne({ _id: 'head:' + hash, orgId: ctx.orgId });
    const lock = await this.col(ctx).findOne({ _id: lockId, orgId: ctx.orgId });
    if (!lock) return { version: head?.version ?? 0, pending: null };
    if (lock.connectionId !== connectionId) throw new ConflictException('Another connection has an unresolved power action for this VM');
    const pending = await this.get(ctx, connectionId, lock.requestId);
    if (!pending) throw new ConflictException('Power journal requires operator investigation');
    return { version: head?.version ?? 0, pending };
  }
  async claim(ctx: OrgContext, connection: CloudConnectionDoc, input: CloudPowerInputV1,
    options: { stampManual?: boolean; automatic?: CloudAutomationApproval; adapterPath?: 'node' | 'csharp' } = {}): Promise<{ fresh: boolean; record: CloudPowerRecord }> {
    return this.claimCommand(ctx, connection, input, options);
  }
  async claimIntent(ctx: OrgContext, connection: CloudConnectionDoc, input: Omit<CloudPowerInputV1, 'action'> & { action: 'schedule' | 'override' },
    intent: NonNullable<CloudPowerRecord['intent']>, adapterPath?: 'node' | 'csharp'): Promise<{ fresh: boolean; record: CloudPowerRecord }> {
    return this.claimCommand(ctx, connection, input, { intent, adapterPath });
  }
  private async claimCommand(ctx: OrgContext, connection: CloudConnectionDoc, input: Omit<CloudPowerInputV1, 'action'> & { action: CloudPowerRecord['action'] },
    options: { stampManual?: boolean; automatic?: CloudAutomationApproval; intent?: NonNullable<CloudPowerRecord['intent']>; adapterPath?: 'node' | 'csharp' }): Promise<{ fresh: boolean; record: CloudPowerRecord }> {
    // Existing orgs may predate this journal. Materialize its collection outside the transaction.
    await this.col(ctx).createIndex({ connectionId: 1, at: -1 });
    await this.col(ctx).createIndex({ 'automation.state': 1, _id: 1 }, { name: 'automation_state_head', partialFilterExpression: { 'automation.state': { $exists: true } } });
    await this.col(ctx).createIndex({ status: 1, _id: 1 }, { name: 'command_recovery' });
    const hashInput: unknown[] = [connection._id, input.resourceId, input.action, input.expectedGeneration, input.expectedPowerVersion, ctx.userId];
    if (options.intent) hashInput.push(options.intent, input.acknowledgeComputeCharges);
    if (options.automatic) hashInput.push(options.automatic.id, options.automatic.revision);
    const payloadHash = createHash('sha256').update(JSON.stringify(hashInput)).digest('hex');
    return this.store.withTransaction(async session => {
      const col = this.col(ctx), existing = await col.findOne({ _id: 'req:' + input.requestId, orgId: ctx.orgId }, { session });
      if (existing) {
        if (existing.payloadHash !== payloadHash) throw new ConflictException('Power request ID already belongs to a different command');
        return { fresh: false, record: existing };
      }
      await this.current(ctx, connection, session, false, !!options.intent || !!options.automatic);
      const lockId = 'vm:' + createHash('sha256').update(input.resourceId).digest('hex');
      const lock = await col.findOne({ _id: lockId, orgId: ctx.orgId }, { session });
      if (lock) throw new ConflictException({ code: 'power-request-pending', message: 'A prior power action for this VM must be resolved first.' });
      const heads = this.store.for(ctx.orgId).collection<PowerHead>('cloud_power'), headId = lockId.replace(/^vm:/, 'head:');
      const head = await heads.findOne({ _id: headId, orgId: ctx.orgId }, { session });
      if ((head?.version ?? 0) !== input.expectedPowerVersion) throw new ConflictException('A newer power intent exists; refresh VM actions');
      if (options.automatic && (!head?.automation || head.automation.state !== 'approved' || head.automation.id !== options.automatic.id
          || head.automation.revision !== options.automatic.revision || head.automation.generation !== connection.generation
          || head.automation.actorUserId !== ctx.userId || head.automation.connectionId !== connection._id || head.automation.resourceId !== input.resourceId
          || head.automation.nonce !== connection.aws!.control!.nonce || (input.action === 'start' && !head.automation.acknowledgeComputeCharges))) throw new ConflictException('Automation authority changed');
      await heads.updateOne({ _id: headId, orgId: ctx.orgId, version: input.expectedPowerVersion },
        { $inc: { version: 1 }, ...(!options.automatic ? { $unset: { automation: '' as const } } : {}) }, { upsert: true, session });
      const record: CloudPowerRecord = { _id: 'req:' + input.requestId, orgId: ctx.orgId, actorUserId: ctx.userId, payloadHash,
        generation: connection.generation, lockId, nonce: connection.aws!.control!.nonce, fencedAt: null,
        requestId: input.requestId, connectionId: connection._id, resourceId: input.resourceId, action: input.action,
        status: 'preparing', code: null, observedState: null, at: new Date().toISOString(), powerVersion: input.expectedPowerVersion + 1,
        acknowledgeComputeCharges: input.acknowledgeComputeCharges,
        ...(options.intent ? { intent: options.intent } : {}),
        ...(options.automatic ? { automaticApprovalId: options.automatic.id } : {}),
        ...(options.adapterPath === 'csharp' ? { adapterPath: 'csharp' as const } : {}),
        ...(options.stampManual && head?.automation?.generation === connection.generation && connection.aws?.schedule?.status === 'verified' ? { manualIntentRequired: true } : {}) };
      await col.insertOne(record, { session });
      await col.insertOne({ ...record, _id: lockId }, { session });
      return { fresh: true, record };
    }, { timeoutMS: 10_000 });
  }
  async fence(ctx: OrgContext, connection: CloudConnectionDoc, record: CloudPowerRecord, phase: 'intent' | 'power' = 'power'): Promise<void> {
    await this.store.withTransaction(async session => {
      if (record.manualIntentRequired && !record.intent) throw new ConflictException('Manual intent has not been prepared');
      await this.current(ctx, connection, session, true, !!record.intent || !!record.automaticApprovalId);
      const col = this.col(ctx), lock = await col.findOne({ _id: record.lockId, orgId: ctx.orgId, requestId: record.requestId }, { session });
      if (!lock) throw new ConflictException('Power request lock changed before dispatch');
      const r = await col.updateOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: 'preparing', fencedAt: null },
        { $set: { status: 'dispatching', fencedAt: new Date(), lastDispatchAt: new Date(), dispatchPhase: phase, at: new Date().toISOString() } }, { session });
      if (r.modifiedCount !== 1) {
        // A manual intent write and its power transition share ONE owned lock and durable request.
        // Only the original fresh dispatcher reaches this second fence; request replay never dispatches.
        const same = record.manualIntentRequired && record.intent && phase === 'power' && await col.findOneAndUpdate({ _id: record._id, orgId: ctx.orgId,
          payloadHash: record.payloadHash, status: 'dispatching', dispatchPhase: 'intent', fencedAt: { $ne: null } },
        { $set: { dispatchPhase: 'power', lastDispatchAt: new Date(), at: new Date().toISOString() } }, { session, returnDocument: 'after' });
        if (!same) throw new ConflictException('Power request changed before dispatch');
      }
    }, { timeoutMS: 10_000 });
  }
  async finish(ctx: OrgContext, record: CloudPowerRecord, status: CloudPowerResultV1['status'], code: string | null, state: string | null): Promise<CloudPowerRecord> {
    return this.store.withTransaction(async session => {
      const col = this.col(ctx);
      if (status === 'observed' && record.intent && !record.intent.observed) { status = 'accepted'; code = 'intent-observation-pending'; }
      // A competing observation/cancellation cannot be overwritten by an older caller.
      await col.updateOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: { $in: ['preparing', 'dispatching'] } },
        { $set: { status, code, observedState: state, at: new Date().toISOString() } }, { session });
      const current = await col.findOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash }, { session });
      if (!current) throw new ConflictException('Power operation journal unavailable');
      if (['failed', 'observed'].includes(current.status)) await col.deleteOne({ _id: record.lockId, orgId: ctx.orgId, requestId: record.requestId }, { session });
      return current;
    }, { timeoutMS: 10_000 });
  }
  async observe(ctx: OrgContext, record: CloudPowerRecord, state: string, intentRevision?: string, approval?: CloudAutomationApproval): Promise<CloudPowerRecord> {
    if (!['start', 'stop'].includes(record.action)) throw new ConflictException('This is an intent command');
    return this.store.withTransaction(async session => {
      const col = this.col(ctx), desired = record.action === 'start' ? 'running' : 'stopped';
      // Only a known accepted receipt can complete from a state read. Unknown dispatch retains its lock:
      // a matching state alone is not proof that a lost request has finished and cannot arrive later.
      await col.updateOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: 'accepted' },
        { $set: { ...(state === desired && (!record.intent || intentRevision === record.intent.afterRevision) ? { status: 'observed' as const, code: null,
          ...(record.intent ? { 'intent.observed': true } : {}) } : {}), observedState: state, at: new Date().toISOString() } }, { session });
      await col.updateOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: { $in: ['dispatching', 'outcome-unknown'] } },
        { $set: { observedState: state, at: new Date().toISOString() } }, { session });
      const current = await col.findOne({ _id: record._id, orgId: ctx.orgId }, { session });
      if (!current) throw new ConflictException('Power operation journal unavailable');
      if (current.status === 'observed') {
        await col.deleteOne({ _id: current.lockId, orgId: ctx.orgId, requestId: current.requestId }, { session });
        if (approval) await this.activate(ctx, current, approval, session);
      }
      return current;
    }, { timeoutMS: 10_000 });
  }
  async prepareManualIntent(ctx: OrgContext, record: CloudPowerRecord, intent: NonNullable<CloudPowerRecord['intent']>): Promise<CloudPowerRecord> {
    const found = await this.col(ctx).findOneAndUpdate({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: 'preparing', fencedAt: null, manualIntentRequired: true },
      { $set: { intent } }, { returnDocument: 'after' });
    if (!found) throw new ConflictException('Manual request changed before intent preparation'); return found;
  }
  async observeIntent(ctx: OrgContext, record: CloudPowerRecord, revision: string, approval?: CloudAutomationApproval): Promise<CloudPowerRecord> {
    return this.store.withTransaction(async session => {
      const col = this.col(ctx);
      if (record.intent && revision === record.intent.afterRevision) await col.updateOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: 'accepted' },
        { $set: { status: 'observed', code: null, 'intent.observed': true, at: new Date().toISOString() } }, { session });
      const current = await col.findOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash }, { session });
      if (!current) throw new ConflictException('Intent journal unavailable');
      if (current.status === 'observed') {
        await col.deleteOne({ _id: current.lockId, orgId: ctx.orgId, requestId: current.requestId }, { session });
        if (approval) await this.activate(ctx, current, approval, session);
      }
      return current;
    }, { timeoutMS: 10000 });
  }
  private async activate(ctx: OrgContext, record: CloudPowerRecord, approval: CloudAutomationApproval, session: ClientSession): Promise<void> {
    if (!record.intent || approval.id !== record.requestId || approval.actorUserId !== record.actorUserId || approval.connectionId !== record.connectionId
        || approval.resourceId !== record.resourceId || approval.generation !== record.generation || approval.nonce !== record.nonce
        || approval.revision !== record.intent.afterRevision || approval.acknowledgeComputeCharges !== !!record.acknowledgeComputeCharges || approval.state !== 'approved') throw new ConflictException('Intent approval does not match its observed journal');
    // Authority cannot reappear from a late read after trust/generation revocation. Share its write fence.
    const active = await this.store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections').findOneAndUpdate({ _id: record.connectionId, orgId: ctx.orgId,
      generation: record.generation, status: 'connected', 'aws.control.status': 'verified', 'aws.control.nonce': record.nonce,
      'aws.schedule.status': 'verified', 'aws.schedule.nonce': record.nonce, 'aws.ownershipNonce': record.nonce },
      { $inc: { 'aws.schedule.dispatchFence': 1 } }, { session, returnDocument: 'after' });
    if (!active) return;
    await this.store.for(ctx.orgId).collection<PowerHead>('cloud_power').updateOne({ _id: record.lockId.replace(/^vm:/, 'head:'), orgId: ctx.orgId, version: record.powerVersion },
      { $set: { automation: approval } }, { session });
  }
  async head(ctx: OrgContext, resourceId: string): Promise<PowerHead | null> {
    return this.store.for(ctx.orgId).collection<PowerHead>('cloud_power').findOne({ _id: 'head:' + createHash('sha256').update(resourceId).digest('hex'), orgId: ctx.orgId });
  }
  async automationPage(ctx: OrgContext, after: string | undefined, limit: number): Promise<PowerHead[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid automation page');
    return this.store.for(ctx.orgId).collection<PowerHead>('cloud_power').find({ orgId: ctx.orgId, _id: { $regex: '^head:', ...(after ? { $gt: after } : {}) },
      'automation.state': 'approved' }, { maxTimeMS: 1500 }).sort({ _id: 1 }).limit(limit).toArray();
  }
  async pauseAutomation(ctx: OrgContext, head: PowerHead, reason: string): Promise<void> {
    if (!head.automation) return;
    await this.store.for(ctx.orgId).collection<PowerHead>('cloud_power').updateOne({ _id: head._id, orgId: ctx.orgId, version: head.version, 'automation.id': head.automation?.id },
      { $set: { 'automation.state': 'paused', 'automation.reason': reason }, $inc: { version: 1 } });
  }
  async recoveryPage(ctx: OrgContext, after: string | undefined, limit: number): Promise<CloudPowerRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid recovery page');
    return this.col(ctx).find({ orgId: ctx.orgId, _id: { $regex: '^req:', ...(after ? { $gt: after } : {}) },
      status: { $in: ['accepted', 'preparing', 'dispatching'] } }, { maxTimeMS: 1500 }).sort({ _id: 1 }).limit(limit).toArray();
  }
  async schedulerCursor(ctx: OrgContext): Promise<{ headAfter?: string; requestAfter?: string }> {
    const row = await this.store.for(ctx.orgId).collection<{ _id: string; orgId: string; headAfter?: string; requestAfter?: string }>('cloud_power')
      .findOne({ _id: 'scheduler:cursor', orgId: ctx.orgId }); return row ?? {};
  }
  async advanceScheduler(ctx: OrgContext, field: 'headAfter' | 'requestAfter', after: string): Promise<void> {
    if (!['headAfter', 'requestAfter'].includes(field)) throw new Error('Invalid scheduler cursor');
    await this.store.for(ctx.orgId).collection<{ _id: string; orgId: string; headAfter?: string; requestAfter?: string }>('cloud_power')
      .updateOne({ _id: 'scheduler:cursor', orgId: ctx.orgId }, { $set: { [field]: after } }, { upsert: true });
  }
  async abandonDispatch(ctx: OrgContext, record: CloudPowerRecord): Promise<void> {
    const last = record.lastDispatchAt ?? record.fencedAt;
    if (!last || Date.now() - last.getTime() < 120000) return;
    await this.col(ctx).updateOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: 'dispatching', fencedAt: record.fencedAt,
      lastDispatchAt: record.lastDispatchAt ?? { $exists: false } },
    { $set: { status: 'outcome-unknown', code: record.dispatchPhase === 'intent' ? 'intent-outcome-unknown' : 'power-outcome-unknown', at: new Date().toISOString() } });
  }
  async cancelUnsent(ctx: OrgContext, record: CloudPowerRecord): Promise<CloudPowerRecord> {
    return this.store.withTransaction(async session => {
      const col = this.col(ctx);
      await col.updateOne({ _id: record._id, orgId: ctx.orgId, payloadHash: record.payloadHash, status: 'preparing', fencedAt: null },
        { $set: { status: 'failed', code: 'not-dispatched', at: new Date().toISOString() } }, { session });
      const current = await col.findOne({ _id: record._id, orgId: ctx.orgId }, { session });
      if (!current) throw new ConflictException('Power operation journal unavailable');
      if (current.status === 'failed' && current.fencedAt === null) await col.deleteOne({ _id: record.lockId, orgId: ctx.orgId, requestId: record.requestId }, { session });
      return current;
    }, { timeoutMS: 10_000 });
  }
  async attestSettled(ctx: OrgContext, connection: CloudConnectionDoc, record: CloudPowerRecord, reason: string): Promise<CloudPowerRecord> {
    return this.store.withTransaction(async session => {
      const col = this.col(ctx), current = await col.findOne({ _id: record._id, orgId: ctx.orgId, connectionId: connection._id }, { session });
      if (!current) throw new ConflictException('Power journal changed');
      if (current.status === 'operator-closed') return current;
      const lastDispatch = current.lastDispatchAt ?? current.fencedAt;
      if (!['accepted', 'dispatching', 'outcome-unknown'].includes(current.status) || !lastDispatch || Date.now() - lastDispatch.getTime() < 120_000) throw new ConflictException('An unresolved dispatch can only be attested after its active dispatch window');
      const guarded = await this.store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections').updateOne({ _id: connection._id, orgId: ctx.orgId, generation: connection.generation },
        { $inc: { powerResolutionFence: 1 } }, { session });
      if (guarded.matchedCount !== 1) throw new ConflictException('Connection changed during operator resolution');
      const resolution = { kind: 'operator-attestation' as const, actorUserId: ctx.userId, reason, at: new Date().toISOString() };
      await col.updateOne({ _id: current._id, orgId: ctx.orgId, status: current.status }, { $set: { status: 'operator-closed', code: 'operator-attested', resolution, at: resolution.at } }, { session });
      await col.deleteOne({ _id: current.lockId, orgId: ctx.orgId, requestId: current.requestId }, { session });
      return { ...current, status: 'operator-closed', code: 'operator-attested', resolution, at: resolution.at };
    }, { timeoutMS: 10_000 });
  }
}
