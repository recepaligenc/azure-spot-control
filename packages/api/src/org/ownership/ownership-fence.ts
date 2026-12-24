/**
 * TRANSACTIONAL FENCING of the ownership protocol (design/MULTI-TENANT-DESIGN.md §13.5, OP-05/OP-13/OP-21/OP-25).
 *
 * Every protected database step runs in ONE Mongo transaction that
 *   1. WRITES the registry document under the fence key `{_id, orgId, 'op.id', 'op.attempt', 'op.step'}` — a write,
 *      not a read, so a concurrent attempt that changed the document is a write conflict and exactly one of the two
 *      transactions survives; and
 *   2. performs the protected write with the same session.
 * If step 1 matches nothing the transaction aborts with `OperationLostError`: another attempt owns the operation now.
 * That outcome is distinct from an expected RESULT of the protected write (e.g. the quarantine clear finding a newer
 * quarantine, §13.6.4), which commits normally.
 *
 * What the callback may do. `withTransaction` retries the callback on a transient error (a write conflict is one), so
 * the protected write must be database work only: no Azure call, no clock read (time is `$$NOW` inside a pipeline
 * update), nothing whose repetition has an effect outside the transaction. The fence itself calls nothing but the
 * registry write and the protected write.
 *
 * `OperationLostError` is thrown from inside the callback and carries no transient-transaction label, so the driver's
 * retry loop aborts and rethrows it — an attempt that lost the operation is never retried (§13.5).
 *
 * The lease renewal (`renewLease`) is the other write an attempt makes to its own document. It addresses
 * `{_id, orgId, 'op.id', 'op.attempt'}` and NEVER touches `op.step` — the step counter belongs to the main flow alone,
 * so a renewal tick that lands between two steps cannot make the next step find a counter it did not expect (§13.4).
 * It matches nothing once `maxAgeAt` has passed.
 *
 * Every filter below carries `orgId` as a literal key (the shared-collection gate,
 * `org/shared-collection-org-filter.gate.spec.ts`), and the collection name is written at each call site so the gate
 * can see which collection a filter belongs to.
 */
import type { ClientSession, Document } from 'mongodb';
import type { MongoService } from '../../mongo/mongo.service';
import { LEASE_STALE_MS, UNRESOLVED_WRITE_STATES } from './ownership-record';

/** The two members of `MongoService` the fence uses — a narrow seam, so a fake registry can stand in for it in unit tests. */
export type FenceMongo = Pick<MongoService, 'withTransaction' | 'registryCollection'>;

/** Identifies one attempt at one step of one operation on one VM's registry document. */
export interface FenceKey {
  /** The document `_id` — the lowercase canonical ARM id. */
  id: string;
  orgId: string;
  opId: string;
  attempt: string;
  /** The step counter the attempt holds; the fenced write bumps it to `step + 1`. */
  step: number;
}

/** What identifies an attempt for the lease renewal (no step). */
export type LeaseKey = Omit<FenceKey, 'step'>;

/** Another attempt owns the operation now (or it ended). Never retried (§13.5). */
export class OperationLostError extends Error {
  constructor(public readonly key: FenceKey) {
    super(`operation lost: ${key.opId} attempt ${key.attempt} step ${key.step} no longer owns ${key.id}`);
    this.name = 'OperationLostError';
  }
}

/** A terminal step was refused because a ledger entry is `issuing`, `accepted` or `unknown` (§13.4). The fence key still matched. */
export class UnresolvedWriteError extends Error {
  constructor(public readonly key: FenceKey) {
    super(`terminal refused: ${key.opId} still has an unresolved ledger write on ${key.id}`);
    this.name = 'UnresolvedWriteError';
  }
}

/**
 * The registry half of a fenced step.
 *  - `step`   — a phase change / ledger entry / audit-bearing step. The fence adds `$set {'op.step': S + 1}` itself.
 *  - `end`    — a terminal or `failed` transition. The update must remove or replace `op` itself; the fence does not
 *               bump the step (the counter goes with the `op`), and the filter additionally forbids any `writes[]`
 *               entry in `issuing | accepted | unknown` (§13.4: no terminal with an unresolved write).
 *  - `remove` — an `end` that deletes the document (the `failed` edge when the prior shape was "absent").
 * `update` is an operator document or an aggregation pipeline (`$$NOW` needs the pipeline form).
 */
export type RegistryWrite =
  | { kind: 'step'; update: Document | Document[]; requireStaleLeaseAt?: Date; requireUnexpiredAttempt?: boolean }
  | { kind: 'end'; update: Document | Document[] }
  | { kind: 'remove' };

/** The transaction settings of §13.5 (OP-25). */
export const FENCE_TRANSACTION_OPTIONS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
} as const;

/** `{ op.writes: no element in an unresolved state }` — the terminal guard of §13.4. */
export const NO_UNRESOLVED_WRITE = {
  'op.writes': { $not: { $elemMatch: { state: { $in: [...UNRESOLVED_WRITE_STATES] } } } },
} as const;

const COMPLETION_TIME = { $expr: { $lt: ['$$NOW', '$op.maxAgeAt'] } };

const touchesStep = (path: string): boolean => path === 'op' || path === 'op.step' || path.startsWith('op.step.');

/** The update with the fence's own `op.step` bump added; refuses an update that touches the counter itself. */
export function withStepBump(update: Document | Document[], nextStep: number): Document | Document[] {
  if (Array.isArray(update)) {
    for (const stage of update) {
      for (const op of ['$set', '$addFields', '$project']) {
        const body = stage[op];
        if (body && typeof body === 'object' && Object.keys(body).some(touchesStep)) {
          throw new Error('fencedStep: the update must not touch op.step — the fence owns the counter');
        }
      }
      if ('$replaceRoot' in stage || '$replaceWith' in stage || ('$unset' in stage && [stage.$unset].flat().some((p: string) => touchesStep(p)))) {
        throw new Error('fencedStep: the update must not replace the root or unset op — use kind: end');
      }
    }
    return [...update, { $set: { 'op.step': nextStep } }];
  }
  for (const [operator, body] of Object.entries(update)) {
    if (!operator.startsWith('$')) throw new Error('fencedStep: a replacement document is not an update — use an operator document or a pipeline');
    if (body && typeof body === 'object' && Object.keys(body).some(touchesStep)) {
      throw new Error('fencedStep: the update must not touch op.step — the fence owns the counter');
    }
  }
  return { ...update, $set: { ...(update.$set as Document | undefined), 'op.step': nextStep } };
}

/**
 * Run one fenced step. Returns the protected write's result and the step counter the caller now holds
 * (`step + 1` for a `step` write; unchanged for an `end`/`remove`, after which the operation has no counter).
 *
 * Order inside the transaction: the REGISTRY write first (so a lost operation fails before the protected write runs),
 * then the protected write with the same session. Throws `OperationLostError` when the fence key matches nothing, and
 * `UnresolvedWriteError` when an `end` step finds the key intact but an unresolved ledger entry present.
 */
export async function fencedStep<T = void>(
  mongo: FenceMongo,
  key: FenceKey,
  write: RegistryWrite,
  protectedWrite?: (session: ClientSession) => Promise<T>,
): Promise<{ result: T; step: number }> {
  if (!Number.isSafeInteger(key.step) || key.step < 0) throw new Error('fencedStep: step must be a non-negative integer');
  const guarded = write.kind !== 'step';
  const staleAt = write.kind === 'step' ? write.requireStaleLeaseAt : undefined;
  const unexpiredAttempt = write.kind === 'step' && write.requireUnexpiredAttempt === true;
  if (unexpiredAttempt && staleAt !== undefined) throw new Error('fencedStep: new-write and stale-lease rights are mutually exclusive');
  if (staleAt !== undefined && (!(staleAt instanceof Date) || !Number.isFinite(staleAt.getTime()))) throw new Error('fencedStep: invalid original renewal timestamp');
  // Override only: keep the ORIGINAL renewal observation across transaction retries, and
  // require Mongo server-time eligibility. A concurrent successful renewal wins before audit.
  const staleLeaseGuard = staleAt === undefined ? {} : {
    'op.renewedAt': staleAt,
    $expr: { $or: [
      { $eq: ['$op.attempt', 'none'] },
      { $lt: ['$op.renewedAt', { $subtract: ['$$NOW', LEASE_STALE_MS] }] },
      { $gte: ['$$NOW', '$op.maxAgeAt'] },
    ] },
  };
  // validate (and build) the update BEFORE a transaction opens: a malformed update is the caller's bug, not a retry
  const update = write.kind === 'step' ? withStepBump(write.update, key.step + 1)
    : write.kind === 'end' ? write.update : undefined;
  return mongo.withTransaction(async (session) => {
    let matched: number;
    if (write.kind === 'remove') {
      const r = await mongo.registryCollection('vm_claims').deleteOne(
        { _id: key.id, orgId: key.orgId, 'op.id': key.opId, 'op.attempt': key.attempt, 'op.step': key.step, ...NO_UNRESOLVED_WRITE, ...COMPLETION_TIME } as never,
        { session },
      );
      matched = r.deletedCount;
    } else {
      const r = await mongo.registryCollection('vm_claims').updateOne(
        { _id: key.id, orgId: key.orgId, 'op.id': key.opId, 'op.attempt': key.attempt, 'op.step': key.step, ...(guarded ? { ...NO_UNRESOLVED_WRITE, ...COMPLETION_TIME } : unexpiredAttempt ? COMPLETION_TIME : staleLeaseGuard) } as never,
        update as never,
        { session },
      );
      matched = r.matchedCount;
    }
    if (matched === 0) {
      if (guarded) {
        // distinguish "the key no longer matches" from "the key matches but a ledger entry is unresolved"
        const intact = await mongo.registryCollection('vm_claims').findOne(
          { _id: key.id, orgId: key.orgId, 'op.id': key.opId, 'op.attempt': key.attempt, 'op.step': key.step, ...COMPLETION_TIME } as never,
          { session, projection: { _id: 1 } },
        );
        if (intact) throw new UnresolvedWriteError(key);
      }
      throw new OperationLostError(key);
    }
    const result = protectedWrite ? await protectedWrite(session) : (undefined as T);
    return { result, step: write.kind === 'step' ? key.step + 1 : key.step };
  }, FENCE_TRANSACTION_OPTIONS);
}

/**
 * Renew the lease of a running attempt (§13.4): `renewedAt` and the legacy `claimedAt` become server time. The filter is
 * `{_id, orgId, 'op.id', 'op.attempt'}` plus "before `maxAgeAt`" (`$expr` against `$$NOW`) — it NEVER names `op.step`
 * and never writes it. Returns false when it matched nothing: the attempt was taken over, ended, or is past `maxAgeAt`,
 * and it must stop at its next local check. A single-document update is atomic on its own; a session is accepted only
 * so a caller can place the renewal inside a transaction it already holds.
 */
export async function renewLease(mongo: FenceMongo, key: LeaseKey, session?: ClientSession): Promise<boolean> {
  const r = await mongo.registryCollection('vm_claims').updateOne(
    { _id: key.id, orgId: key.orgId, 'op.id': key.opId, 'op.attempt': key.attempt, $expr: { $lt: ['$$NOW', '$op.maxAgeAt'] } } as never,
    [{ $set: { 'op.renewedAt': '$$NOW', claimedAt: '$$NOW' } }] as never,
    // a write concern may not be set on an operation inside a transaction (the transaction carries its own)
    session ? { session } : { writeConcern: { w: 'majority' } },
  );
  return r.matchedCount === 1;
}
