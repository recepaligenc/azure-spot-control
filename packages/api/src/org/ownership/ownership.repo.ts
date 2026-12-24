/**
 * The REGISTRY REPOSITORY of the ownership protocol (design/MULTI-TENANT-DESIGN.md §13.3, §13.5, §13.6.1, §13.6.6).
 * Build step 1: it persists the pure transitions of `ownership-record.ts` and wraps the fence of `ownership-fence.ts`.
 * It contains no operation logic (step 4), writes nothing to Azure (step 2) and is not read by the worker yet (step 3).
 * It is not registered in any Nest module yet either — the first consumer registers it (global rule: a constructor
 * dependency is wired in the composition root together with the code that needs it).
 *
 * TIME. Every timestamp this repository writes, and every time predicate it enforces, is Mongo SERVER time (`$$NOW`,
 * §13.3) inside an aggregation-pipeline update — the application clock is used only for the PREDICTION in `accept`
 * (which row of the §13.6.1 table applies); the compare-and-set that follows re-checks staleness on the server, so a
 * skewed application clock can at worst make a takeover attempt miss, never take over a live lease.
 *
 * LITERALS. A pipeline `$set` treats a string that begins with `$` as a field path. Every caller-supplied value
 * (actor, ids, tag intents, reasons) is therefore wrapped in `$literal` (`lit`), so a value such as `$op.id` cannot be
 * evaluated as an expression.
 *
 * FILTERS. Every `vm_claims` filter carries `orgId` as a literal key (the shared-collection gate,
 * `org/shared-collection-org-filter.gate.spec.ts`): a cross-organization read uses `orgId: {$exists: true}` (every shape
 * carries it, §13.3), an acquisition of a `released`/`unclaimed` document uses the `$or` form of §13.3, and the
 * collection name is written at each call site so the gate can see it.
 */
import { Injectable, Logger } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import type { OrgContext } from '../org.service';
import {
  LEASE_STALE_MS, OP_MAX_AGE_MS, QUIET_WINDOW_MS, RECEIPTS_KEPT, TAKEOVER_BLOCKING_WRITE_STATES,
  buildOp, compensationFor, dispatchAcceptance, normalizeClaim,
  type Acceptance, type AzureRef, type ClaimView, type OpPhase, type OpRequest, type OpRecord, type Receipt,
} from './ownership-record';
import {
  FENCE_TRANSACTION_OPTIONS, OperationLostError, fencedStep, renewLease,
  type FenceKey, type LeaseKey, type RegistryWrite,
} from './ownership-fence';

/** `$literal` over a value with every `undefined` removed (the driver would store it as null). */
function stripUndefined<T>(v: T): T {
  if (Array.isArray(v)) return v.map(stripUndefined) as unknown as T;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => [k, stripUndefined(x)])) as T;
  }
  return v;
}
const lit = (v: unknown): Document => ({ $literal: stripUndefined(v) });
const litAll = (o: Record<string, unknown>): Document => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, lit(v)]));

/** `{ op.writes: no element that blocks a takeover }` — `accepted` (a resumable poller) does not (build step 4, rule a). */
const NO_TAKEOVER_BLOCKING_WRITE = {
  'op.writes': { $not: { $elemMatch: { state: { $in: [...TAKEOVER_BLOCKING_WRITE_STATES] } } } },
} as const;

/** `gen + 1`, counting an absent `gen` (a legacy document or an upsert's empty document) as 0. */
const GEN_PLUS_ONE: Document = { $add: [{ $ifNull: ['$gen', 0] }, 1] };
const SERVER_NOW = '$$NOW';
const MAX_AGE_FROM_NOW: Document = { $add: [SERVER_NOW, OP_MAX_AGE_MS] };

/** The receipts array with one receipt appended and the last `RECEIPTS_KEPT` kept; `fields` is an expression object. */
function receiptsAppended(fields: Document): Document {
  return {
    $slice: [
      { $concatArrays: [{ $ifNull: ['$receipts', []] }, [{ $mergeObjects: [fields, { finishedAt: SERVER_NOW }] }]] },
      -RECEIPTS_KEPT,
    ],
  };
}

/** A receipt built from the stored `op` (so it always describes the operation that is ending) plus the outcome. */
function receiptOfStoredOp(outcome: string, reason?: string): Document {
  return {
    opId: '$op.id', request: '$op.request', kind: '$op.kind', mirrorId: '$op.target.mirrorId',
    outcome: lit(outcome), ...(reason === undefined ? {} : { reason: lit(reason) }),
  };
}

export interface StartInput {
  orgId: string;
  accountId: string;
  azure: AzureRef;
  request: OpRequest;
  /** Supplied by the caller (a ULID, §13.2) — stable across retries of the same request. */
  opId: string;
  /** The new attempt id (any unique string other than `'none'`). */
  attempt: string;
  actor: string;
  target?: OpRecord['target'];
  admissionId?: string;
  /** Named retries can only resume this exact operation, never acquire a new one. */
  resumeOperationId?: string;
}

export type BeginResult =
  | { action: 'started' | 'taken-over'; doc: ClaimView }
  | Exclude<Acceptance, { action: 'start' } | { action: 'takeover' }>;

/** The compare-and-set for a start or takeover lost to a concurrent writer too many times in a row. */
export class NamedOperationChangedError extends Error {}
export class OwnershipScopeMismatchError extends Error {}

export class AcquisitionContendedError extends Error {
  constructor(public readonly claimId: string) {
    super(`could not acquire ${claimId}: the registry document kept changing under the compare-and-set`);
    this.name = 'AcquisitionContendedError';
  }
}

/** Retention of an `unclaimed` document or a `released` tombstone (§13.3, OP-26): 7 days, measured on the server clock. */
export const REGISTRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What the worker read of a VM's registry document BEFORE its fresh Azure read (§13.7): the document as normalised
 * (`null` = absent) and the application-clock instant of the read, used only for the "released later than the read"
 * guard — the generation is the real fence.
 */
export interface ObservationFence {
  orgId: string;
  accountId: string;
  azure: AzureRef;
  observed: ClaimView | null;
  readAt: Date;
}

/**
 * `written` — the registry write and the protected write both committed.
 * `refused` — the generation moved, the document is (or became) `op`, or it was released after the read; nothing written.
 * `raced`   — a duplicate key: someone else created the registry document (or the protected write's row) meanwhile.
 */
export type ObservationOutcome = 'written' | 'refused' | 'raced';

const isDuplicateKey = (e: unknown): boolean => (e as { code?: number } | null)?.code === 11000;
const BEGIN_ATTEMPTS = 3;

@Injectable()
export class OwnershipRepo {
  private readonly log = new Logger(OwnershipRepo.name);

  constructor(private readonly mongo: MongoService) {}

  /** The document for a VM, from any organization (`orgId` is on every shape), normalised; `null` when absent. */
  async get(azureId: string, session?: ClientSession): Promise<ClaimView | null> {
    const raw = await this.mongo.registryCollection('vm_claims').findOne({ _id: azureId.toLowerCase(), orgId: { $exists: true } } as never, { session });
    return raw ? normalizeClaim(raw) : null;
  }

  /** Bounded, org-scoped round-robin candidates. The application-clock cutoff is only a prediction;
   * the ledger checks the actual quiet window again on Mongo server time before any settlement.
   */
  async dueUnknown(ctx: OrgContext, after: string | null, limit = 25): Promise<ClaimView[]> {
    const rows = await this.mongo.registryCollection('vm_claims').find({
      orgId: ctx.orgId, state: 'op', ...(after ? { _id: { $gt: after } } : {}),
      'op.writes': { $elemMatch: { state: { $in: ['unknown', 'issuing'] }, issueBy: { $lte: new Date(Date.now() - QUIET_WINDOW_MS) } } },
    } as never).sort({ _id: 1 }).limit(Math.max(1, Math.min(25, limit))).toArray();
    return rows.map(normalizeClaim);
  }

  /** Read the document and decide which row of the §13.6.1 table applies. Pure decision; the application clock predicts. */
  async accept(i: { azureId: string; request: OpRequest; orgId: string }): Promise<Acceptance> {
    return dispatchAcceptance({ doc: await this.get(i.azureId), request: i.request, orgId: i.orgId, now: new Date() });
  }

  /** accept → acquire / takeover, re-reading when the compare-and-set loses; every other outcome is returned as decided. */
  async begin(i: StartInput): Promise<BeginResult> {
    const id = i.azure.resourceId.toLowerCase();
    for (let n = 0; n < BEGIN_ATTEMPTS; n++) {
      const observed = await this.get(id);
      if (observed?.orgId === i.orgId && observed.op && observed.accountId !== i.accountId) throw new OwnershipScopeMismatchError();
      const a = dispatchAcceptance({ doc: observed, request: i.request, orgId: i.orgId, now: new Date() });
      if (i.resumeOperationId && (a.action === 'start' || (a.action === 'takeover' && a.observed.op.id !== i.resumeOperationId))) throw new NamedOperationChangedError();
      if (i.resumeOperationId && 'operationId' in a && a.operationId !== i.resumeOperationId) throw new NamedOperationChangedError();
      if (a.action === 'start') {
        const doc = await this.acquire(i, a);
        if (doc) return { action: 'started', doc };
      } else if (a.action === 'takeover') {
        const doc = await this.takeover(i, a);
        if (doc) return { action: 'taken-over', doc };
      } else {
        return a;
      }
    }
    throw new AcquisitionContendedError(id);
  }

  /**
   * START (§13.6.1): insert (absent) or compare-and-set (from `confirmed` / `released` / `unclaimed`) a new operation,
   * `gen + 1`, `op.prior` = the shape replaced. Returns the new document, or `null` when the set lost to a concurrent
   * writer (re-read and decide again — `begin` does).
   */
  async acquire(i: StartInput, accepted: Extract<Acceptance, { action: 'start' }>): Promise<ClaimView | null> {
    const id = i.azure.resourceId.toLowerCase();
    const op = buildOp({ opId: i.opId, request: i.request, attempt: i.attempt, actor: i.actor, target: i.target, admissionId: i.admissionId, prior: accepted.prior, now: new Date(0) });
    const { startedAt: _s, renewedAt: _r, maxAgeAt: _m, ...opFixed } = op;
    const pipeline: Document[] = [
      { $set: {
        orgId: lit(i.orgId), accountId: lit(i.accountId), azure: lit({ ...i.azure, resourceId: id }),
        state: lit('op'), gen: GEN_PLUS_ONE, nonce: lit(i.attempt), claimedAt: SERVER_NOW,
        op: { $mergeObjects: [lit(opFixed), { startedAt: SERVER_NOW, renewedAt: SERVER_NOW, maxAgeAt: MAX_AGE_FROM_NOW }] },
        receipts: { $cond: [{ $and: [{ $eq: ['$orgId', lit(i.orgId)] }, { $eq: ['$accountId', lit(i.accountId)] }] }, { $ifNull: ['$receipts', []] }, []] },
      } },
      { $unset: ['releasedAt', 'lastObservedAt'] },
    ];
    const observed = accepted.observed;
    try {
      if (!observed) {
        // INSERT only. The filter can match nothing but an absent document; if one appeared meanwhile the upsert's
        // insert hits the unique `_id` and loses with E11000, which is the lost race, not an error.
        const r = await this.mongo.registryCollection('vm_claims').findOneAndUpdate(
          { _id: id, orgId: { $exists: false } } as never, pipeline as never,
          { upsert: true, returnDocument: 'after', includeResultMetadata: true },
        );
        if (!r.lastErrorObject?.upserted || !r.value) return null;
        // This command's post-image is the only fence we acquired. A later get could
        // return a successor operation or tenant after abandonment and reacquisition.
        return normalizeClaim(r.value);
      }
      let swapped: unknown;
      if (observed.state === 'confirmed' && observed.legacy) {
        // today's documents carry no `gen`; the legacy compare-and-set key was the nonce (mt-governance.service.ts:227)
        swapped = await this.mongo.registryCollection('vm_claims').findOneAndUpdate(
          { _id: id, orgId: i.orgId, state: 'confirmed', nonce: observed.nonce, gen: { $exists: false } } as never, pipeline as never, { returnDocument: 'after' });
      } else if (observed.state === 'confirmed') {
        swapped = await this.mongo.registryCollection('vm_claims').findOneAndUpdate(
          { _id: id, orgId: i.orgId, state: 'confirmed', gen: observed.gen } as never, pipeline as never, { returnDocument: 'after' });
      } else {
        // released / unclaimed: acquirable by any organization (§13.3 filter form), pinned to the observed generation
        swapped = await this.mongo.registryCollection('vm_claims').findOneAndUpdate(
          { _id: id, state: observed.state, gen: observed.gen, $or: [{ orgId: i.orgId }, { state: { $in: ['released', 'unclaimed'] } }] } as never,
          pipeline as never, { returnDocument: 'after' });
      }
      return swapped ? normalizeClaim(swapped) : null;
    } catch (e) {
      if (isDuplicateKey(e)) return null;
      throw e;
    }
  }

  /**
   * TAKEOVER (§13.6.6 step 1): compare-and-set on the old attempt id (or on `'none'` after a stopped attempt) with
   * `gen + 1`, a new attempt id, and a new `startedAt` / `renewedAt` / `maxAgeAt` (the new attempt's own 30 minutes —
   * a takeover resets the clock, which is what lets a long operation continue through successive attempts, §13.4).
   * The operation id, request, kind, target, actor, prior, admission and ledger are kept; `op.step` is NOT reset
   * (the fence counter only grows). Re-checked on the server: the lease is stale (or the attempt ended, or `maxAgeAt`
   * passed), `renewedAt` is still the value that was observed, and no ledger entry is `issuing` or `unknown` (an
   * `accepted` poller does not block: the new attempt resumes it first, §13.6.6 step 2).
   */
  async takeover(i: Pick<StartInput, 'orgId' | 'accountId' | 'attempt'>, accepted: Extract<Acceptance, { action: 'takeover' }>): Promise<ClaimView | null> {
    const seen = accepted.observed;
    if (seen.accountId !== i.accountId) throw new OwnershipScopeMismatchError();
    if (seen.legacy) throw new Error('takeover: a legacy document is never taken over directly — it carries an unresolved write by construction');
    const op = seen.op;
    const swapped = await this.mongo.registryCollection('vm_claims').findOneAndUpdate(
      {
        _id: seen._id, orgId: i.orgId, accountId: i.accountId, azure: seen.azure, state: 'op', gen: seen.gen,
        'op.id': op.id, 'op.attempt': op.attempt, 'op.renewedAt': op.renewedAt,
        ...NO_TAKEOVER_BLOCKING_WRITE,
        $expr: { $or: [
          { $eq: ['$op.attempt', 'none'] },
          { $lt: ['$op.renewedAt', { $subtract: [SERVER_NOW, LEASE_STALE_MS] }] },
          { $gte: [SERVER_NOW, '$op.maxAgeAt'] },
        ] },
      } as never,
      [{ $set: {
        gen: GEN_PLUS_ONE, nonce: lit(i.attempt), claimedAt: SERVER_NOW,
        'op.attempt': lit(i.attempt), 'op.startedAt': SERVER_NOW, 'op.renewedAt': SERVER_NOW, 'op.maxAgeAt': MAX_AGE_FROM_NOW,
      } }] as never,
      { returnDocument: 'after' },
    );
    return swapped ? normalizeClaim(swapped) : null;
  }

  /**
   * LEGACY CONVERSION (§13.6.1, build step 4 rule b): a document written by today's code (`pending` / `adopting`, no
   * `op`, no `gen`) becomes the STORED shape on first contact. The caller has just read the VM fresh and says which
   * phase the unfinished adopt resumes at (`admitted` = still unmanaged, before the claim; `verified` = the tags are
   * already ours). The synthetic `unknown` write that `normalizeClaim` derives becomes a STORED `unknown` entry
   * (`issueBy` = the legacy `claimedAt`), resolvable by D1's quiet window like any other; the attempt is `'none'`, so a
   * takeover needs only that resolution. One compare-and-set on the legacy keys (`nonce`, no `gen`, no `op`) — a
   * concurrent conversion or a legacy writer still running loses and gets `null`.
   */
  async convertLegacy(view: ClaimView, i: { opId: string; phase: Extract<OpPhase, 'admitted' | 'verified'> }): Promise<ClaimView | null> {
    if (!view.legacy || view.state !== 'op' || !view.op) throw new Error('convertLegacy: only a legacy pending/adopting document converts');
    const synthetic = view.op;
    const stored = {
      id: i.opId, request: 'adopt', attempt: 'none', step: 0, phase: i.phase,
      startedAt: view.claimedAt, renewedAt: view.claimedAt, maxAgeAt: synthetic.maxAgeAt,
      actor: 'legacy', target: {}, prior: synthetic.prior,
      writes: [{ seq: 0, kind: 'vm-tags-merge', resourceId: view._id, intent: { operation: 'Merge', tags: [] }, state: 'unknown', issueBy: view.claimedAt, issuedAt: view.claimedAt }],
    };
    const swapped = await this.mongo.registryCollection('vm_claims').findOneAndUpdate(
      { _id: view._id, orgId: view.orgId, state: { $in: ['pending', 'adopting'] }, nonce: view.nonce, gen: { $exists: false }, op: { $exists: false } } as never,
      [{ $set: {
        state: lit('op'), gen: GEN_PLUS_ONE, azure: lit(view.azure), nonce: lit('none'),
        op: lit(stored), receipts: { $ifNull: ['$receipts', []] },
      } }] as never,
      { returnDocument: 'after' },
    );
    return swapped ? normalizeClaim(swapped) : null;
  }

  /**
   * The document of ONE organization that an operation touching mirror row `mirrorId` left (§13.6.3): while the
   * operation runs through `op.target.mirrorId`, afterwards through `receipts.mirrorId`. Both are indexed with `orgId`
   * first (`mongo.service.ts`), so this is a seek and never reaches another organization's documents.
   */
  async findByMirror(orgId: string, mirrorId: string): Promise<ClaimView | null> {
    const raw = await this.mongo.registryCollection('vm_claims').findOne(
      { orgId, $or: [{ 'op.target.mirrorId': mirrorId }, { 'receipts.mirrorId': mirrorId }] } as never);
    return raw ? normalizeClaim(raw) : null;
  }

  /** The document of one organization that carries operation `opId` — running (`op.id`) or finished (`receipts.opId`). */
  async findByOperationId(orgId: string, opId: string): Promise<ClaimView | null> {
    const raw = await this.mongo.registryCollection('vm_claims').findOne(
      { orgId, $or: [{ 'op.id': opId }, { 'receipts.opId': opId }] } as never);
    return raw ? normalizeClaim(raw) : null;
  }

  /** Failure receipts survive restoring an absent claim, scoped by organization and resource. */
  async archivedReceipt(orgId: string, azureId: string, opId: string): Promise<(Receipt & { accountId: string }) | null> {
    const row = await this.mongo.registryCollection('vm_claim_receipts').findOne({
      _id: `${orgId}|${azureId.toLowerCase()}`, orgId,
    } as never);
    return (row?.receipts as Array<Receipt & { accountId: string }> | undefined)?.find(r => r.opId === opId) ?? null;
  }

  async archivedMirrorReceipt(orgId: string, mirrorId: string, opId: string, request: OpRequest): Promise<Receipt | null> {
    const row = await this.mongo.registryCollection('vm_claim_receipts').findOne({
      orgId, receipts: { $elemMatch: { opId, mirrorId, request } },
    } as never);
    return (row?.receipts as Receipt[] | undefined)?.find(r => r.opId === opId && r.mirrorId === mirrorId && r.request === request) ?? null;
  }

  /** One fenced step (§13.5) — see `ownership-fence.ts`. */
  fencedStep<T = void>(key: FenceKey, write: RegistryWrite, protectedWrite?: (session: ClientSession) => Promise<T>): Promise<{ result: T; step: number }> {
    return fencedStep(this.mongo, key, write, protectedWrite);
  }

  /** Lease renewal (§13.4): never touches `op.step`; false = taken over, ended, or past `maxAgeAt`. */
  renew(key: LeaseKey, session?: ClientSession): Promise<boolean> {
    return renewLease(this.mongo, key, session);
  }

  /** Append a receipt (last 5 kept) to the organization's own document; `finishedAt` is server time. */
  async pushReceipt(azureId: string, orgId: string, receipt: Omit<Receipt, 'finishedAt'>): Promise<boolean> {
    const r = await this.mongo.registryCollection('vm_claims').updateOne(
      { _id: azureId.toLowerCase(), orgId } as never,
      [{ $set: { receipts: receiptsAppended(lit(receipt)) } }] as never,
    );
    return r.matchedCount === 1;
  }

  /**
   * TERMINAL step (§13.4, §13.6): `confirmed` (adopt / repair / re-adopt) or `released` (release), with `gen + 1`, the
   * `op` removed, the legacy fields refreshed and a receipt pushed — in one fenced step with the caller's protected
   * write. The filter forbids any ledger entry in `issuing | accepted | unknown`; if one is present it throws
   * `UnresolvedWriteError` (and `OperationLostError` when the key no longer matches).
   */
  terminal<T = void>(key: FenceKey, to: 'confirmed' | 'released', outcome: string, protectedWrite?: (session: ClientSession) => Promise<T>): Promise<{ result: T; step: number }> {
    const toSet: Document = to === 'released' ? { state: lit('released'), releasedAt: SERVER_NOW } : { state: lit('confirmed') };
    return this.fencedStep(key, {
      kind: 'end',
      update: [
        { $set: { ...toSet, nonce: lit('none'), claimedAt: SERVER_NOW, gen: GEN_PLUS_ONE, receipts: receiptsAppended(receiptOfStoredOp(outcome)) } },
        { $unset: ['op', 'lastObservedAt', ...(to === 'confirmed' ? ['releasedAt'] : [])] },
      ],
    }, protectedWrite);
  }

  /**
   * The `failed` edge (§13.6.1): ONE fenced step that restores the document to the `op.prior` recorded at acceptance
   * (read from the stored operation, the single source), pushes a `{outcome: 'failed', reason}` receipt, and runs the
   * caller's protected writes (admission settlement, failure audit fact). Same ledger guard as `terminal`. When the
   * prior shape was "absent" the document is removed; its bounded receipt archive is written in the SAME transaction.
   */
  async fail<T = void>(key: FenceKey, reason: string, protectedWrite?: (session: ClientSession) => Promise<T>): Promise<{ result: T; step: number }> {
    const raw = await this.mongo.registryCollection('vm_claims').findOne({ _id: key.id, orgId: key.orgId } as never);
    const cur = raw ? normalizeClaim(raw) : null;
    if (!cur?.op || cur.op.id !== key.opId || cur.op.attempt !== key.attempt) throw new OperationLostError(key);
    const c = compensationFor(cur.op.prior);
    const archiveAndWrite = async (session: ClientSession): Promise<T> => {
      const receipt = { opId: cur.op!.id, request: cur.op!.request, kind: cur.op!.kind,
        mirrorId: cur.op!.target.mirrorId, accountId: cur.accountId, outcome: 'failed', reason };
      await this.mongo.registryCollection('vm_claim_receipts').updateOne(
        { _id: `${key.orgId}|${key.id}`, orgId: key.orgId } as never,
        [{ $set: { orgId: lit(key.orgId), azureId: lit(key.id), receipts: receiptsAppended(lit(receipt)) } }] as never,
        { session, upsert: true },
      );
      return protectedWrite ? await protectedWrite(session) : undefined as T;
    };
    if (c.remove) return this.fencedStep(key, { kind: 'remove' }, archiveAndWrite);
    const sameOwner = cur.op.prior.state !== 'absent' && cur.op.prior.orgId === cur.orgId && cur.op.prior.accountId === cur.accountId;
    return this.fencedStep(key, {
      kind: 'end',
      update: [
        { $set: { ...litAll(c.set), gen: GEN_PLUS_ONE, receipts: sameOwner ? receiptsAppended(receiptOfStoredOp('failed', reason)) : lit([]) } },
        { $unset: c.unset },
      ],
    }, archiveAndWrite);
  }
  /**
   * THE WORKER'S GENERATION FENCE (§13.7, answers OP-08). One transaction that WRITES the registry document and then
   * runs `protectedWrite` (the mirror-row insert) with the same session:
   *  - observed absent  → insert `{state: 'unclaimed', gen: 0, orgId}`; a duplicate key means someone created it first;
   *  - observed present → `{_id, orgId: {$exists: true}, state ∈ {unclaimed, confirmed, released}, gen: G}` →
   *    `$set {lastObservedAt: $$NOW}`. The filter refuses a document that moved (any operation bumps `gen`), one in
   *    state `op` (also a legacy `pending` / `adopting`, which are not in the allowed list), and a `released` tombstone
   *    whose `releasedAt` is later than the read. A legacy `confirmed` document has no `gen` field; it is matched on
   *    `gen: {$exists: false}`, the same key `acquire` uses.
   * Nothing but database work runs inside the callback (§13.5), so a transient-error retry is safe.
   */
  async fenceObservation(f: ObservationFence, protectedWrite: (session: ClientSession) => Promise<void>): Promise<ObservationOutcome> {
    const id = f.azure.resourceId.toLowerCase();
    try {
      return await this.mongo.withTransaction(async (session): Promise<ObservationOutcome> => {
        let written: boolean;
        if (!f.observed) {
          const r = await this.mongo.registryCollection('vm_claims').updateOne(
            { _id: id, orgId: { $exists: false } } as never,
            [{ $set: {
              orgId: lit(f.orgId), accountId: lit(f.accountId), azure: lit({ ...f.azure, resourceId: id }),
              state: lit('unclaimed'), gen: lit(0), nonce: lit('none'), claimedAt: SERVER_NOW, receipts: lit([]), lastObservedAt: SERVER_NOW,
            } }] as never,
            { upsert: true, session },
          );
          written = r.upsertedCount === 1;
        } else {
          const r = await this.mongo.registryCollection('vm_claims').updateOne(
            {
              _id: id, orgId: { $exists: true }, state: { $in: ['unclaimed', 'confirmed', 'released'] },
              gen: f.observed.legacy ? { $exists: false } : f.observed.gen,
              $or: [{ state: { $ne: 'released' } }, { releasedAt: { $lte: f.readAt } }],
            } as never,
            [{ $set: { lastObservedAt: SERVER_NOW } }] as never,
            { session },
          );
          written = r.matchedCount === 1;
        }
        if (!written) return 'refused';
        await protectedWrite(session);
        return 'written';
      }, FENCE_TRANSACTION_OPTIONS);
    } catch (e) {
      if (isDuplicateKey(e)) return 'raced';
      throw e;
    }
  }

  /**
   * RETENTION SWEEP (§13.3, OP-26): remove this organization's `released` tombstones and `unclaimed` documents that are
   * older than `retentionMs` (7 days) and whose VM is not in `listedIds`. Age is read on the SERVER clock: `releasedAt`
   * for a tombstone, `lastObservedAt` for an observation fence (each falling back to `claimedAt`). A document with no
   * usable timestamp is never removed. `listedIds` must be the VMs listed by EVERY account of the organization — the
   * caller sweeps only after a complete listing. Returns the number of documents removed.
   */
  async sweepStale(orgId: string, listedIds: Iterable<string>, retentionMs = REGISTRY_RETENTION_MS): Promise<number> {
    const listed = [...new Set([...listedIds].map((x) => x.toLowerCase()))];
    const age: Document = {
      $cond: [
        { $eq: ['$state', 'released'] },
        { $ifNull: ['$releasedAt', { $ifNull: ['$claimedAt', SERVER_NOW] }] },
        { $ifNull: ['$lastObservedAt', { $ifNull: ['$claimedAt', SERVER_NOW] }] },
      ],
    };
    const r = await this.mongo.registryCollection('vm_claims').deleteMany({
      orgId, state: { $in: ['released', 'unclaimed'] }, _id: { $nin: listed },
      $expr: { $lt: [age, { $subtract: [SERVER_NOW, retentionMs] }] },
    } as never);
    return r.deletedCount;
  }

  /**
   * BOX DELETE (§13.3 "Retention", §13.11): the delete operation of the app ends with the removal of the registry
   * document, in the delete's own bookkeeping step, AFTER the VM is read gone. The caller (`BoxDeleteExecutor`) calls this
   * only once Azure confirmed the VM deleted and the box row is gone or removed; the call is idempotent, so a Resume that
   * re-runs the step is harmless.
   *
   * The filter removes a document only when ALL of these hold (OP-20: `orgId` is a literal key):
   *  - it is this organization's (`orgId: ctx.orgId`);
   *  - it is at rest — `confirmed`, `unclaimed` or `released`. An `op` document is NEVER removed here: a running operation is
   *    refused by the delete's own box-activity registration, and one found anyway is left to its own terminal step and to
   *    the retention sweep (logged as a warning naming the operation);
   *  - it is identity-bound: `azure.instanceId` is absent, or equals the instance id of the VM that was deleted, so a
   *    replacement VM created at the same address keeps its record (`deletedInstanceId` null = the deleted VM's id was
   *    never recorded; only a document that records no instance id is then removed).
   * Returns `removed`, `kept-op` (an operation document is in the way) or `absent` (nothing to remove, or the document
   * belongs to another VM instance / organization — in every such case it is left untouched).
   */
  async removeOnBoxDelete(ctx: Pick<OrgContext, 'orgId'>, azureIdLower: string, deletedInstanceId: string | null): Promise<'removed' | 'kept-op' | 'absent'> {
    const id = azureIdLower.toLowerCase();
    const instanceIdMatches: Document[] = [{ 'azure.instanceId': { $exists: false } }, { 'azure.instanceId': null }];
    if (deletedInstanceId) instanceIdMatches.push({ 'azure.instanceId': deletedInstanceId });
    const r = await this.mongo.registryCollection('vm_claims').deleteOne({
      _id: id, orgId: ctx.orgId, state: { $in: ['confirmed', 'unclaimed', 'released'] },
      $or: instanceIdMatches,
    } as never);
    if (r.deletedCount === 1) return 'removed';
    const left = await this.mongo.registryCollection('vm_claims').findOne({ _id: id, orgId: ctx.orgId } as never) as { state?: string; op?: { id?: string } } | null;
    if (left?.state === 'op') {
      this.log.warn(`box delete left registry document ${id} in place: operation ${left.op?.id ?? 'unknown'} is running or unfinished on it`);
      return 'kept-op';
    }
    return 'absent';
  }
}
