import type { CreateWriteEvent } from '../../azure/azure-create-operation';
import { Injectable } from '@nestjs/common';
import type { CreateAttemptLeftoverV1 } from '@idlezero/contracts';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import type {
  CreateProgress, CreateResourceKind, IntendedResource, OperationRecord, RequestedManifest, VerifiedResource,
} from './box-template.types';

/** The empty journal written WITH the reservation (before any Azure write), carrying the expected-outcome manifest (F1-02). */
export const initialProgress = (requested: RequestedManifest): CreateProgress => ({ requested, intended: [], verified: [], operations: [] });

/**
 * The provisioner's journal (design §3.2, R4-05): `intended[]` is written durably BEFORE each Azure write, `verified[]`
 * after each read-back, and `operations[]` right after Azure accepts a write. Resource checkpoints are idempotent per key; operation
 * checkpoints are idempotent per actual-write UUID and preserve distinct retries. The writes go to the attempt's own VM row through the same
 * `OrgStore.for` choke point as every tenant write.
 */
@Injectable()
export class CreateProgressRecorder {
  constructor(private readonly orgStore: OrgStore) {}

  private vms(ctx: OrgContext) {
    return this.orgStore.for(ctx.orgId).collection('vms');
  }

  async recordIntent(ctx: OrgContext, rowId: string, intended: IntendedResource): Promise<void> {
    const result = await this.vms(ctx).updateOne(
      { _id: rowId, 'createProgress.intended.key': { $ne: intended.key } } as never,
      { $push: { 'createProgress.intended': intended } } as never,
    );
    if (!result.matchedCount) {
      const progress = await this.read(ctx, rowId);
      if (!progress?.intended.some((i) => i.key === intended.key && i.id === intended.id && i.name === intended.name)) throw new Error('create intent could not be persisted');
    }
  }

  async recordVerified(ctx: OrgContext, rowId: string, verified: VerifiedResource): Promise<void> {
    await this.vms(ctx).updateOne(
      { _id: rowId, 'createProgress.verified.key': { $ne: verified.key } } as never,
      { $push: { 'createProgress.verified': verified } } as never,
    );
  }

  /** ALWAYS permitted (no state condition): an in-flight operation must never be hideable. */
  async recordOperation(ctx: OrgContext, rowId: string, op: OperationRecord): Promise<void> {
    await this.vms(ctx).updateOne(
      { _id: rowId, 'createProgress.operations': { $not: { $elemMatch: { key: op.key, purpose: op.purpose, url: op.url } } } } as never,
      { $push: { 'createProgress.operations': op } } as never,
    );
  }

  /** Capture immutable attempt identity before the first provider write; never bind a late callback to a successor row. */
  async bind(ctx: OrgContext, rowId: string): Promise<NonNullable<OperationRecord['binding']>> {
    const row = await this.vms(ctx).findOne({ _id: rowId } as never);
    if (!row || row.orgId !== ctx.orgId || typeof row.createRequestId !== 'string' || typeof row.accountId !== 'string' || typeof row.payloadHash !== 'string') throw new Error('create attempt binding is missing');
    return { orgId: ctx.orgId, attemptId: rowId, requestId: row.createRequestId, accountId: row.accountId, payloadHash: row.payloadHash };
  }

  /** Snapshot CAS participates in the same fence as reaping/handover. A moved journal is looked up by immutable identity. */
  async recordWrite(ctx: OrgContext, binding: NonNullable<OperationRecord['binding']>, keys: CreateResourceKind[], event: CreateWriteEvent): Promise<void> {
    if (ctx.orgId !== binding.orgId || !keys.length || new Set(keys).size !== keys.length) throw new Error('invalid create operation binding');
    const identity = { accountId: binding.accountId, payloadHash: binding.payloadHash };
    for (let attempt = 0; attempt < 12; attempt++) {
      const candidate = await this.vms(ctx).findOne({ ...identity, createRequestId: binding.requestId } as never);
      const sameBinding = (other: OperationRecord['binding']) => !!other && ['orgId', 'accountId', 'requestId', 'payloadHash', 'attemptId'].every((k) => other[k as keyof typeof other] === binding[k as keyof typeof binding]);
      const candidateBinding = (candidate?.createProgress as CreateProgress | undefined)?.binding;
      // A resolved request id may have a successor reservation. Only the original row or a genuinely transferred
      // full binding belongs to this callback; otherwise append to the original tombstone, never the successor.
      const live = candidate && (sameBinding(candidateBinding) || (String(candidate._id) === binding.attemptId && !candidateBinding)) ? candidate : null;
      const coll = live ? this.vms(ctx) : this.orgStore.for(ctx.orgId).collection('create_tombstones');
      const row = live ?? await coll.findOne({ ...identity, requestId: binding.requestId, boxId: binding.attemptId, state: 'reaped-unresolved' } as never);
      if (!row || row.orgId !== ctx.orgId || !row.createProgress) throw new Error('create operation journal is unavailable');
      if (event.phase === 'intent' && (!live || String(live._id) !== binding.attemptId || typeof live.azureId !== 'string' || !live.azureId.startsWith('pending:'))) throw new Error('create writer no longer owns a pending reservation');
      const progress = row.createProgress as CreateProgress;
      const operations = [...progress.operations];
      let changed = false;
      for (const key of keys) {
        const resource = progress.intended.find((i) => i.key === key);
        if (!resource?.id) throw new Error('operation has no exact durable resource intent');
        const resourcePrefix = resource.id.slice(0, resource.id.toLowerCase().indexOf('/providers/')).toLowerCase();
        if (!resourcePrefix || !event.receipt.targetId.toLowerCase().startsWith(resourcePrefix + '/providers/')) throw new Error('operation target is outside the intended scope');
        const index = operations.findIndex((o) => o.key === key && o.operationId === event.operationId);
        const old = operations[index];
        if (old && (!sameBinding(old.binding) || old.purpose !== event.purpose || old.receipt?.targetId !== event.receipt.targetId || old.resourceId !== resource.id)) throw new Error('operation identity changed');
        if (event.phase !== 'intent' && !old) throw new Error('operation acceptance has no durable send intent');
        if ((event.phase === 'intent' && old) || old?.receipt?.terminal) continue;
        const op: OperationRecord = { key, purpose: event.purpose, operationId: event.operationId, resourceId: resource.id, binding,
          receipt: event.receipt, url: `${event.phase === 'intent' ? 'unconfirmed' : 'arm-operation'}:${event.operationId}`, acceptedAt: old?.acceptedAt ?? new Date().toISOString() };
        if (old && old.url === op.url && ['targetId', 'subscriptionId', 'tenantId', 'pollUrl', 'mode', 'terminal'].every((k) => old.receipt?.[k as keyof NonNullable<OperationRecord['receipt']>] === op.receipt?.[k as keyof NonNullable<OperationRecord['receipt']>])) continue;
        if (index < 0) operations.push(op); else operations[index] = op;
        changed = true;
      }
      if (!changed && sameBinding(progress.binding)) return; // A duplicate is not a new fact and cannot reopen resolved history.
      if (operations.length > 128) throw new Error('create operation journal capacity reached');
      const updated = await coll.updateOne({ _id: row._id, $expr: { $eq: ['$$ROOT', { $literal: row }] } } as never,
        { $set: { 'createProgress.operations': operations, 'createProgress.binding': binding, ...(!live ? { resolved: false } : {}) } } as never);
      if (updated.matchedCount === 1) return;
    }
    throw new Error('create operation journal changed concurrently');
  }

  async read(ctx: OrgContext, rowId: string): Promise<CreateProgress | null> {
    const row = (await this.vms(ctx).findOne({ _id: rowId } as never, { projection: { createProgress: 1, orgId: 1 } })) as { createProgress?: CreateProgress; orgId?: string } | null;
    if (row && row.orgId !== undefined && row.orgId !== ctx.orgId) throw new Error(`org-isolation invariant violated: a vms doc in org ${ctx.orgId}'s collection carries orgId ${row.orgId}`);
    return row?.createProgress ?? null;
  }

  /** Mark the row `compensation-unresolved` / `landed-incomplete` (or clear it) with the exact leftovers. */
  async setCreateState(ctx: OrgContext, rowId: string, state: 'compensation-unresolved' | 'landed-incomplete' | null, leftovers: CreateAttemptLeftoverV1[]): Promise<boolean> {
    const set = state === null ? { $unset: { createState: '', createLeftovers: '' } } : { $set: { createState: state, createLeftovers: leftovers } };
    const r = await this.vms(ctx).updateOne({ _id: rowId } as never, set as never);
    return r.matchedCount === 1;
  }
}
