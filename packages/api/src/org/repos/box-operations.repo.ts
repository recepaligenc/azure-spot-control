import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Document } from 'mongodb';
import type {
  BoxOperationDecisionV1, BoxOperationStateV1, BoxOperationStepKindV1, BoxOperationStepStatusV1, DataDiskChoiceV1,
} from '@idlezero/contracts';
import { isOpen } from '../../../../contracts/src/box-operations';
import { MongoService } from '../../mongo/mongo.service';
import type { OrgContext } from '../org.service';
import { OrgStore } from '../org-store';
import { OrgScopedRepo } from './org-scoped-repo';
import { receiptMatches } from '../mt-box-templates/template-receipt';
import { newTombstoneDoc } from '../mt-box-templates/tombstone-doc';

/**
 * THE JOURNAL OF A BOX DELETE (LIFE-1 Part 2 A1, design/BOX-LIFECYCLE-PLAN.md). One document per operation, in the
 * org's own `o_<orgId>_vm_operations` collection. Every Azure step is written here as `sending` BEFORE it is sent and
 * resolved after, so a lost response or a restart never loses what happened; the document outlives the box row and
 * is the only basis for resuming. Writes by an executor are conditional on its `owner.attempt`, so an attempt that
 * was replaced cannot overwrite the newer one's progress.
 */
export interface BoxOpMaterial { category: string; status: number | null; code: string | null; at: Date }

export interface BoxOpStepDoc {
  kind: BoxOperationStepKindV1;
  name: string;
  resourceId: string | null;
  decision: BoxOperationDecisionV1;
  status: BoxOperationStepStatusV1;
  /** What was seen at inventory: the Azure instance id (vmId / disk uniqueId / resourceGuid) and the tags. */
  identity: { instanceId: string | null; tags: Record<string, string> } | null;
  reason: string | null;
  category: string | null;
  lastMaterial: BoxOpMaterial | null;
  uncertainSince: Date | null;
  notBefore: Date | null;
  monthlyCost: number | null;
  /** The NIC this resource hangs off (public IP, NSG): it is removed only after that NIC is. */
  dependsOn: string | null;
  /** The SDK's serialized poller for a DELETE Azure accepted, so a later attempt resumes it without re-sending. */
  pollerState?: string | null;
  /** That accepted DELETE was a RE-send: an earlier DELETE of this resource was already uncertain when it went out. */
  priorUncertain?: boolean;
}

export interface BoxOpDoc extends Document {
  _id: string;
  orgId: string;
  kind: 'delete';
  boxId: string;
  boxName: string;
  createId: string | null;
  vmAzureId: string;
  vmId: string;
  /** The box's recorded OS-disk creation identity (Part P1), copied at acceptance; null = not provable, kept. */
  createdOsDiskId: string | null;
  accountId: string;
  subscriptionId: string;
  scopeRg: string;
  actorUserId: string;
  /**
   * `dataDiskIds` (REQ-BOX-TEMPLATE F1-01, identity-bound choice): the exact data disks the dialog SHOWED when the person chose.
   * `null`/absent = the operation was accepted without a list (only `keep` is allowed to be): the executor then acts as it always
   * did. A list (even empty) means the choice applies ONLY to those identities; any other data disk present is KEPT.
   */
  choices: { dataDisks: DataDiskChoiceV1 | null; dataDiskIds?: Array<{ id: string; instanceId: string }> | null };
  state: BoxOperationStateV1;
  /** true while the operation still needs the owner or the executor: running, unknown, or partial-failed and not acknowledged. */
  open: boolean;
  inventoried: boolean;
  acknowledged: boolean;
  seenAt: Date | null;
  autoRetry: { count: number; nextAt: Date | null; stoppedReason: string | null };
  owner: { processBootId: string; attempt: string };
  steps: BoxOpStepDoc[];
  createdAt: Date;
  updatedAt: Date;
  /**
   * The operation's REVISION: incremented atomically by every write that changes its progress or ownership (claim,
   * write, closeFailed). A decision taken on a read is applied only while `rev` is unchanged (review W4B-D4, round 4:
   * a wall-clock `updatedAt` can repeat within a millisecond, a counter cannot). The retry bookkeeping does not bump it.
   */
  rev: number;
}

/** A progress write lost to a newer attempt — the stale executor must stop (Part 2 A4/A5). */
export class StaleAttemptError extends Error {
  constructor(opId: string) {
    super(`box operation ${opId} was taken over by a newer attempt`);
    this.name = 'StaleAttemptError';
  }
}

/**
 * The revision predicate. An operation stored before `rev` existed has no field: it reads as revision 0 (the sweep
 * passes `op.rev ?? 0`), and `{ rev: null }` is what matches a missing field — so revision 0 accepts both (review
 * W4B-R5). Its first progress write then sets it to 1 (`$inc` on a missing field).
 */
function revIs(expectedRev: number): Record<string, unknown> {
  return expectedRev === 0 ? { rev: { $in: [0, null] } } : { rev: expectedRev };
}

/** Page size of the retry sweep's walk over due operations (it walks every page). */
/**
 * The view's two reads, joined. An operation that finished BETWEEN them can come back in both (review W6-G): it is
 * listed once, as the newer finished result.
 */
export function mergeViewLists(open: BoxOpDoc[], finished: BoxOpDoc[]): BoxOpDoc[] {
  const done = new Set(finished.map((o) => o._id));
  return [...open.filter((o) => !done.has(o._id)), ...finished];
}

/** How many finished, unseen results the Box operations view shows at most (open ones are never capped). */
export const FINISHED_VIEW_LIMIT = 50;

export const RETRY_PAGE_SIZE = 100;

/** The one "open" rule lives in the shared contracts (REQ-BOXOPS-VIEW §2); re-exported so its consumers keep this path. */
export { isOpen };

@Injectable()
export class MongoBoxOperationsRepo extends OrgScopedRepo<BoxOpDoc> {
  protected readonly collectionName = 'vm_operations' as const;

  constructor(orgStore: OrgStore, private readonly mongo: MongoService) {
    super(orgStore);
  }

  /**
   * ACCEPT a delete in ONE transaction (Part 2 A3): insert the operation under the partial unique index "one open
   * operation per box", and set the box's `deleting` fence by a conditional update that fails if a fence is already
   * set. Either both happen or neither does.
   */
  async accept(ctx: OrgContext, op: BoxOpDoc, vmSeenAt: Date, receipt?: { templateId: string }): Promise<void> {
    await this.ensureProvisioned(ctx);
    try {
      await this.mongo.withTransaction(async (session) => {
        const store = this.orgStore.for(ctx.orgId);
        // REQ-BOX-TEMPLATE (design §3.2 "Receipt", AC1): save-before-accept. The template is read INSIDE this transaction and must
        // have been saved from THIS box on THIS machine (box id, ARM id and — for a real box, with NO null branch — the VM instance
        // the delete is bound to). Otherwise nothing is inserted and nothing is fenced: the transaction aborts as a whole.
        if (receipt) {
          const tpl = (await store.collection('box_templates').findOne({ _id: receipt.templateId } as never, { session })) as { source: { boxId: string; azureId: string; vmId: string; kind: 'mock' | 'real' } } | null;
          if (!tpl) throw new NotFoundException('template not found'); // a template of another org is not in this collection
          if (!receiptMatches(tpl as never, { boxId: op.boxId, azureId: op.vmAzureId, vmId: op.vmId, kind: 'real' })) {
            throw new ConflictException('This template is not for this machine — reload');
          }
          await store.collection('box_templates').updateOne(
            { _id: receipt.templateId } as never, { $addToSet: { 'source.deleteOperationIds': op._id } } as never, { session },
          );
        }
        await store.collection<BoxOpDoc>('vm_operations').insertOne(op as never, { session });
        // the fence records WHICH instance it is about (review W4B-C3): the row's `vmId` becomes the instance this
        // delete read, so only a provably newer observation of a different instance can lift it
        const fenced = await store.collection('vms').updateOne(
          { _id: op.boxId, deleting: { $exists: false } } as never,
          { $set: { deleting: op._id, vmId: op.vmId, vmIdSeenAt: vmSeenAt } } as never,
          { session },
        );
        if (fenced.matchedCount !== 1) throw new ConflictException('this box is already being deleted, or it no longer exists');
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new ConflictException('a delete of this box is already in progress');
      throw err;
    }
  }

  /**
   * Did a delete operation of this org already see THIS VM instance removed (its VM step `removed`)? The worker's
   * discovery asks before creating a NEW row, so a list read taken just before the VM vanished cannot bring the box
   * back (plan Part 2 B6, the discovery tombstone).
   */
  async vmWasDeletedByApp(ctx: OrgContext, vmId: string): Promise<boolean> {
    return (await this.coll(ctx).countDocuments({ vmId, 'steps.0.kind': 'vm', 'steps.0.status': 'removed' } as never, { limit: 1 })) > 0;
  }

  /**
   * Part D2: for kept disks, which Delete kept each of them — the newest operation whose data-disk step KEPT that disk:
   * the same ARM id in any casing AND the same Azure instance (review W5-E3: a later disk reusing the name is not it).
   * Matched in memory because ARM ids are case-insensitive and a Mongo `$in` is not. Keyed by the lower-cased id.
   */
  async keptFrom(ctx: OrgContext, disks: Array<{ id: string; instanceId: string | null }>): Promise<Map<string, { boxName: string; operationId: string; at: Date }>> {
    const out = new Map<string, { boxName: string; operationId: string; at: Date }>();
    const wanted = new Map(disks.filter((d) => d.instanceId).map((d) => [d.id.toLowerCase(), d.instanceId as string]));
    if (!wanted.size) return out;
    const docs = (await this.coll(ctx).find(
      { steps: { $elemMatch: { kind: 'data-disk', status: 'kept' } } } as never,
    ).sort({ updatedAt: -1 }).limit(500).toArray()) as BoxOpDoc[];
    for (const op of docs) {
      for (const s of op.steps) {
        const key = (s.resourceId ?? '').toLowerCase();
        if (s.kind === 'data-disk' && s.status === 'kept' && wanted.get(key) === s.identity?.instanceId && !out.has(key)) {
          out.set(key, { boxName: op.boxName, operationId: op._id, at: op.updatedAt });
        }
      }
    }
    return out;
  }

  /** Part D2 (review W5-E2): did a Delete of this account keep any data disk? Then a list that cannot read it says so. */
  async accountKeptDisks(ctx: OrgContext, accountId: string): Promise<boolean> {
    return (await this.coll(ctx).countDocuments(
      { accountId, steps: { $elemMatch: { kind: 'data-disk', status: 'kept' } } } as never, { limit: 1 },
    )) > 0;
  }

  async findOpenByBox(ctx: OrgContext, boxId: string): Promise<BoxOpDoc | null> {
    return (await this.coll(ctx).findOne({ boxId, open: true } as never)) as BoxOpDoc | null;
  }

  /**
   * The "Box operations" view: EVERY open operation, plus the newest finished results not yet seen (last 7 days).
   * Two queries (W6 design review R5-2): one capped query over both used to let 50 newer results hide an older OPEN
   * delete — which the box page also looks up here. Open operations have no fixed ceiling (one per box by the partial
   * unique index, and they can outlive the box rows), so they are never capped; only finished results are.
   */
  async listForView(ctx: OrgContext, now = new Date()): Promise<BoxOpDoc[]> {
    const since = new Date(now.getTime() - 7 * 86_400_000);
    const open = await this.coll(ctx).find({ open: true } as never).sort({ updatedAt: -1 }).toArray();
    const finished = await this.coll(ctx).find({ open: { $ne: true }, seenAt: null, updatedAt: { $gte: since } } as never)
      .sort({ updatedAt: -1 }).limit(FINISHED_VIEW_LIMIT).toArray();
    return mergeViewLists(open as BoxOpDoc[], finished as BoxOpDoc[]);
  }

  /** Every open operation of an account — account removal refuses while one exists (Part 2 A4). */
  async countOpenForAccount(ctx: OrgContext, accountId: string): Promise<number> {
    return this.coll(ctx).countDocuments({ accountId, open: true } as never);
  }

  /**
   * One PAGE of the open operations whose automatic retry may be due (Part R), oldest first. Keyset-paginated on
   * (updatedAt, _id) so the sweep walks ALL of them (review W4B-D1, round 2): entries it has to skip — an attempt alive
   * in this process — can never fill a page and hide an operation that needs a retry.
   */
  async listDueForRetry(ctx: OrgContext, now: Date, after?: { updatedAt: Date; _id: string }, limit = RETRY_PAGE_SIZE): Promise<BoxOpDoc[]> {
    const page = after
      ? { $or: [{ updatedAt: { $gt: after.updatedAt } }, { updatedAt: after.updatedAt, _id: { $gt: after._id } }] }
      : {};
    return (await this.coll(ctx).find({
      open: true, state: { $in: ['unknown', 'partial-failed', 'running'] }, 'autoRetry.stoppedReason': null,
      // a SNAPSHOT bound (review W4B-D1, round 3): only operations last changed before this sweep began. One that
      // changes during the walk moves past `now` and waits for the next sweep, so the walk always ends.
      updatedAt: { $lte: now },
      $and: [{ $or: [{ 'autoRetry.nextAt': null }, { 'autoRetry.nextAt': { $lte: now } }] }, page],
    } as never).sort({ updatedAt: 1, _id: 1 }).limit(limit).toArray()) as BoxOpDoc[];
  }

  /**
   * Part R: record the next automatic try — conditional on the try count the sweep read, so of two sweeps (or a sweep
   * and a crash-restart) exactly one claims a given try. Touches only `autoRetry`, which no executor writes.
   */
  async scheduleRetry(ctx: OrgContext, id: string, expectedCount: number, next: { count: number; nextAt: Date },
    expectedRev: number): Promise<boolean> {
    // bound to the REVISION the sweep inspected (review W4B-D4): progress made since (a manual Resume) voids the decision
    const r = await this.coll(ctx).updateOne(
      { _id: id, open: true, ...revIs(expectedRev), 'autoRetry.count': expectedCount, 'autoRetry.stoppedReason': null } as never,
      { $set: { 'autoRetry.count': next.count, 'autoRetry.nextAt': next.nextAt } } as never,
    );
    return r.matchedCount === 1;
  }

  /** Part R: automatic retry stops for this operation, with the reason the owner sees. The owner can still act. */
  async stopRetry(ctx: OrgContext, id: string, reason: string, expectedRev: number): Promise<boolean> {
    // only while the operation is still the version whose failure was judged permanent (review W4B-D4): a stale read
    // must never switch retries off after the owner fixed the cause and resumed it
    const r = await this.coll(ctx).updateOne(
      { _id: id, open: true, ...revIs(expectedRev), 'autoRetry.stoppedReason': null } as never,
      { $set: { 'autoRetry.stoppedReason': reason, 'autoRetry.nextAt': null } } as never,
    );
    return r.matchedCount === 1;
  }

  /**
   * Claim an operation for a NEW attempt (Part 2 A5): replaces `owner.attempt` only if it still equals the one the
   * caller read, so of two simultaneous claims exactly one wins. The caller must already hold the in-process registry.
   */
  async claim(ctx: OrgContext, id: string, expectedAttempt: string, owner: BoxOpDoc['owner'],
    eligible: Record<string, unknown> = {}): Promise<BoxOpDoc | null> {
    // `eligible` is part of the SAME conditional update (review W4A-B2): a decision made on an earlier read of the
    // operation (e.g. "it is still running, so it can be resumed") cannot be acted on once that read is stale.
    return (await this.coll(ctx).findOneAndUpdate(
      { ...eligible, _id: id, 'owner.attempt': expectedAttempt } as never,
      { $set: { owner, updatedAt: new Date() }, $inc: { rev: 1 } } as never,
      { returnDocument: 'after' },
    )) as BoxOpDoc | null;
  }

  /** A progress write bound to the caller's attempt; a lost race throws StaleAttemptError. */
  async write(ctx: OrgContext, id: string, attempt: string, set: Partial<BoxOpDoc> & Record<string, unknown>): Promise<void> {
    const r = await this.coll(ctx).updateOne(
      { _id: id, 'owner.attempt': attempt } as never,
      { $set: { ...set, updatedAt: new Date() }, $inc: { rev: 1 } } as never,
    );
    if (r.matchedCount !== 1) throw new StaleAttemptError(id);
  }

  async markSeen(ctx: OrgContext, id: string): Promise<boolean> {
    const r = await this.coll(ctx).updateOne({ _id: id, seenAt: null } as never, { $set: { seenAt: new Date() } } as never);
    return r.matchedCount === 1;
  }

  /**
   * Close an operation as FAILED and clear the box fence it set, in ONE transaction (review W4A-A7/B1): written
   * separately, a crash between the two left a closed operation whose fence nothing would ever clear, stranding the
   * box. Conditional on the caller's attempt; a lost race changes neither.
   */
  async closeFailed(ctx: OrgContext, op: Pick<BoxOpDoc, '_id' | 'boxId'>, attempt: string,
    set: Partial<BoxOpDoc> & Record<string, unknown>): Promise<void> {
    await this.mongo.withTransaction(async (session) => {
      const store = this.orgStore.for(ctx.orgId);
      const r = await store.collection<BoxOpDoc>('vm_operations').updateOne(
        { _id: op._id, 'owner.attempt': attempt } as never,
        { $set: { ...set, state: 'failed', open: false, updatedAt: new Date() }, $inc: { rev: 1 } } as never,
        { session },
      );
      if (r.matchedCount !== 1) throw new StaleAttemptError(op._id);
      await store.collection('vms').updateOne(
        { _id: op.boxId, deleting: op._id } as never, { $unset: { deleting: '' } } as never, { session },
      );
    });
  }

  /**
   * Remove the box row AND its idle policy/state/signals in ONE transaction (Part 2 B5), conditioned on the row
   * still carrying THIS operation's fence and the deleted VM's `vmId`. If the row now belongs to a replacement VM
   * (the mirror recorded another vmId and cleared the fence), nothing is removed: `replaced`.
   */
  async removeRowAndIdle(ctx: OrgContext, boxId: string, opId: string, vmId: string): Promise<'removed' | 'replaced' | 'gone'> {
    return this.mongo.withTransaction(async (session) => {
      const store = this.orgStore.for(ctx.orgId);
      const vms = store.collection('vms');
      const row = await vms.findOne({ _id: boxId } as never, { session });
      if (!row) return 'gone';
      const r = row as unknown as { deleting?: string; vmId?: string | null };
      if (r.deleting !== opId || (r.vmId && r.vmId !== vmId)) return 'replaced';
      await vms.deleteOne({ _id: boxId, deleting: opId } as never, { session });
      // REQ-BOX-TEMPLATE (design §3.2, §5 "box deleted" row): a row that carried a create request id is remembered as `deleted` in the
      // SAME transaction, so a replay of that id says why the box is gone instead of starting a second machine. An id-less create
      // behaves exactly as before; an id already remembered (account removal got there first) is left alone.
      const journaled = row as unknown as { createRequestId?: unknown; payloadHash?: string | null; accountId?: string; name?: string; fromTemplate?: { templateId: string; versionId: string } | null };
      if (typeof journaled.createRequestId === 'string') {
        const tombstones = store.collection('create_tombstones');
        if ((await tombstones.countDocuments({ requestId: journaled.createRequestId } as never, { session })) === 0) {
          await tombstones.insertOne(newTombstoneDoc(ctx.orgId, {
            requestId: journaled.createRequestId, state: 'deleted', payloadHash: journaled.payloadHash ?? null, accountId: journaled.accountId ?? null,
            boxName: journaled.name ?? null, boxId, error: null, fromTemplate: journaled.fromTemplate ?? null, createProgress: null,
          }) as never, { session });
        }
      }
      await store.collection('idle_state').deleteOne({ _id: boxId } as never, { session });
      await store.collection('idle_policy').deleteOne({ _id: boxId } as never, { session });
      await store.collection('idle_signals').deleteMany({ vmId: boxId } as never, { session });
      return 'removed';
    });
  }
}
