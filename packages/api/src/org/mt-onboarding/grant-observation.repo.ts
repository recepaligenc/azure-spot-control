import { Injectable, Logger } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { grantKeyOf, type GrantKey } from './grant-identity';
import type { GrantRecord } from './grant-binding';
import {
  decideObservation, toGrantRecord,
  type Observation, type ObservationRefusal, type StoredGrantSummary,
} from './grant-observation';

/**
 * Where an observed Azure grant is written down: `azure_grants`, a PLATFORM collection.
 *
 * WHY PLATFORM AND NOT PER-ORG. A grant is a fact about the CUSTOMER'S Azure, not about one of our workspaces.
 * The owner's `PAYLAŞIMLI` answer (2026-09-08) allows two of our customers to connect the same subscription, and
 * they must then share one role assignment because Azure refuses a second one for the same principal, role and
 * scope. An org-scoped copy would either duplicate that single fact or hand it an owner it does not have.
 *
 * AND THE ROW NAMES NOBODY. It carries the Azure coordinates and nothing about who is attached; connections point
 * AT it, never the other way. `grant_connections_index` answers "who depends on this grant" and carries the
 * minimum for that one question. Keeping the two apart is what stops a grant lookup becoming a list of our
 * customers.
 *
 * ITS SHARED-COLLECTION CONTRACT IS TWO CONTRACTS, declared in `shared-collection-contracts.ts` and worth stating
 * here because the second one is the load-bearing half:
 *   · `global-uniqueness` — fetched by its unique key on purpose, and the answer must not disclose another
 *     company's record.
 *   · `external-verified-key` — the coordinates come from a customer's own directory, which their administrator
 *     controls. The key is therefore COMPUTED from verified values (see `decideObservation`), never taken from
 *     what Azure reports, so a chosen assignment name cannot aim at somebody else's row.
 */
export interface AzureGrantDoc extends Document {
  /** The COMPUTED grant name — `grantAssignmentName` over the four coordinates. Never a value a caller supplied. */
  _id: string;
  /** The DISPLAY spelling — what the customer sees in their own portal. Never queried by (review R11-04). */
  tenantId: string;
  scope: string;
  /**
   * The KEYS — the exact strings the grant name was hashed from, and the only ones any query uses. Split from the
   * display spelling because `canonicalScope` preserves a resource group's case and the hash folds it: keeping
   * one field for both meant `Dev` and `dev` produced ONE id and TWO stored strings, so an observation could not
   * find its own row and marked it absent.
   */
  tenantKey: string;
  scopeKey: string;
  principalObjectId: string;
  roleDefinitionId: string;
  /** Our notion of what the role is supposed to contain — what `decideBinding` compares to the attempt. */
  roleVersion: string;
  /**
   * `absent` means a COMPLETE look at this place did not return it, i.e. an administrator removed the assignment.
   * It is never set by ageing a row out: see the anti-collapse note in `grant-observation.ts`.
   */
  state: 'present' | 'absent';
  firstObservedAt: Date;
  lastObservedAt: Date;
  absentSince?: Date;
}

/** The place watermark. It orders observations AND is the document that makes them serialise. */
export interface GrantPlaceDoc extends Document {
  _id: string;
  tenantKey: string;
  scopeKey: string;
  lastObservedAt?: Date;
  lastBindAt?: Date;
  /** Always incremented, never merely set — see `touchPlaceForBind` for why that difference is load-bearing. */
  revision?: number;
}

/** Thrown when a stored grant row cannot be read as what it claims to be — refused, never silently dropped. */
export class StoredGrantUnusable extends Error {}

export type ObservationResult =
  | { readonly kind: 'reconciled'; readonly present: number; readonly markedAbsent: number }
  | { readonly kind: 'no-write'; readonly reason: ObservationRefusal | 'stale-observation' | 'unusable-instant' };

@Injectable()
export class GrantObservationRepo {
  private readonly logger = new Logger(GrantObservationRepo.name);

  /** Platform-level, so one flag is enough — unlike the per-org connection collection. */
  private indexed = false;

  constructor(private readonly mongo: MongoService) {}

  private grants() {
    // Spelled as a LITERAL rather than through a constant, deliberately: the shared-collection gate discovers
    // collections by scanning source for known call shapes, and a constant is not one of them (the same blind
    // spot recorded for `grant_connections_index`).
    return this.mongo.registryCollection<AzureGrantDoc>('azure_grants');
  }

  /**
   * Write down what one look at one place found — or write nothing.
   *
   * THE WHOLE PLACE, NOT ONE ROW. An observation is of a (tenant, scope), so it can say both "this grant is here"
   * and "the one we had recorded is gone". Upserting one row at a time could only ever add, which is how a grant
   * an administrator deleted stays a candidate forever and blocks every future attachment at that place with an
   * ambiguity nobody can clear.
   *
   * ONE TRANSACTION, because a half-applied reconciliation is a place that never existed: some rows refreshed,
   * others still claiming to be present. The candidate query would then answer from a state no look produced.
   */
  async recordObservation(
    place: { readonly tenantId: string; readonly scope: string },
    observation: Observation,
    at: Date,
  ): Promise<ObservationResult> {
    /**
     * THE INSTANT IS VALIDATED FIRST. It is the whole ordering mechanism below, and a declared `Date` guarantees
     * nothing about the value inside it — an `Invalid Date` would make every comparison false and silently turn
     * the watermark off (review R11-04 note; the same lesson `NaN <= NaN` taught this module in round 8).
     */
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
      return { kind: 'no-write', reason: 'unusable-instant' };
    }
    const key = grantKeyOf(place.tenantId, place.scope);
    if (key === null) return { kind: 'no-write', reason: 'unusable-place' };
    const placeId = `${key.tenantKey}|${key.scopeKey}`;

    // Before the transaction: `createIndex` cannot run inside one, and nothing else in the application was
    // calling this (see the note in GrantConnectionRepo.bind).
    await this.ensureIndexes();

    try {
      return await this.mongo.withTransaction(async (session: ClientSession) => {
        /**
         * THE PLAN IS COMPUTED INSIDE THE TRANSACTION (review R11-01). It used to be built from a read taken
         * BEFORE the transaction opened, so a grant inserted in between was absent from the plan's write set —
         * and a per-row timestamp fence cannot protect a row the plan never mentions. A retry reused the same
         * stale plan, which made the window wider rather than narrower.
         */
        const watermark = await this.places().findOne({ _id: placeId } as never, { session });
        const stored = await this.storedAt(key, session);

        /**
         * THE WATERMARK IS PER PLACE, NOT PER ROW (review R11-02). An empty complete look writes no grant row, so
         * a per-row fence left it invisible and a later-arriving OLDER look resurrected what it had found gone.
         *
         * AND WHERE NO PLACE ROW EXISTS, IT IS DERIVED FROM THE ROWS THEMSELVES (review R12, executed). A grant
         * written before this mechanism existed — or restored from a backup, or left by a mixed-version rollout —
         * has no place row, and an OLD empty observation was then accepted and marked it absent. Taking the
         * latest instant any row here was observed at closes that without inventing state: the rows ARE the
         * history the place row would have summarised.
         *
         * `<=` rather than `<` so two observations bearing the same instant resolve by the one already recorded
         * rather than by whichever arrived second. That is determinism about the RECORD, not about scheduling —
         * which of two same-instant observations commits first is still the scheduler's business.
         */
        const rowInstants = stored
          .map((r) => r.lastObservedAt)
          .filter((d): d is Date => d instanceof Date && Number.isFinite(d.getTime()));
        const candidates = watermark?.lastObservedAt instanceof Date
          ? [watermark.lastObservedAt, ...rowInstants] : rowInstants;
        const seenAt = candidates.length > 0
          ? new Date(Math.max(...candidates.map((d) => d.getTime()))) : null;
        if (seenAt !== null && at.getTime() <= seenAt.getTime()) {
          return { kind: 'no-write', reason: 'stale-observation' } as ObservationResult;
        }
        const plan = decideObservation({ place, observation, stored });
        if (plan.kind === 'no-write') {
          this.logger.warn(`grant observation at ${key.scopeKey} produced no write: ${plan.reason}`);
          return { kind: 'no-write', reason: plan.reason } as ObservationResult;
        }

        for (const g of plan.upsert) {
          /**
           * EVERY SUPPLIED STRING IS WRAPPED IN `$literal` (review R11-06, executed). In an aggregation-pipeline
           * update a bare string beginning with `$` is a FIELD PATH, not a value: a `roleDefinitionId` of
           * `"$scope"` was hashed as that text and then STORED as whatever the document's scope happened to be,
           * so a row's coordinates could disagree with the `_id` computed from them. The reviewer did not
           * establish a customer-reachable path to inject one, and that is not the standard — a value read from
           * outside this process must never be evaluated as an expression.
           *
           * The coordinates are written only when ABSENT (`$ifNull`), never refreshed: they are what the id is a
           * hash OF, so a row cannot legitimately change them. `roleVersion` IS refreshed, because it is our
           * reading of the role's contents rather than part of its identity.
           */
          const lit = (v: string) => ({ $literal: v });
          await this.grants().updateOne(
            { _id: g.grantId } as never,
            [{
              $set: {
                tenantId: { $ifNull: ['$tenantId', lit(g.tenantId)] },
                scope: { $ifNull: ['$scope', lit(g.scope)] },
                tenantKey: { $ifNull: ['$tenantKey', lit(g.tenantKey)] },
                scopeKey: { $ifNull: ['$scopeKey', lit(g.scopeKey)] },
                principalObjectId: { $ifNull: ['$principalObjectId', lit(g.principalObjectId)] },
                roleDefinitionId: { $ifNull: ['$roleDefinitionId', lit(g.roleDefinitionId)] },
                firstObservedAt: { $ifNull: ['$firstObservedAt', at] },
                roleVersion: lit(g.roleVersion),
                state: 'present',
                lastObservedAt: at,
                absentSince: '$$REMOVE',
              },
            }] as never,
            { session, upsert: true },
          );
        }
        if (plan.markAbsent.length > 0) {
          await this.grants().updateMany(
            { _id: { $in: [...plan.markAbsent] } } as never,
            { $set: { state: 'absent', absentSince: at, lastObservedAt: at } } as never,
            { session },
          );
        }

        /**
         * THE WATERMARK IS WRITTEN LAST AND ALWAYS — including for a look that found nothing and changed nothing.
         * That write is also what SERIALISES this place: two concurrent observations, and a concurrent `bind`,
         * all touch this one document, so Mongo makes them conflict instead of committing disjoint write sets
         * that each believed itself alone (review R11-01/R11-03 — a transactional READ takes no lock).
         */
        await this.places().updateOne(
          { _id: placeId } as never,
          {
            $set: { tenantKey: key.tenantKey, scopeKey: key.scopeKey, lastObservedAt: at },
            // See `touchPlaceForBind`: the conflict protocol needs a GUARANTEED modification, and `$inc` is one.
            $inc: { revision: 1 },
          } as never,
          { session, upsert: true },
        );

        return { kind: 'reconciled', present: plan.upsert.length, markedAbsent: plan.markAbsent.length };
      });
    } catch (err) {
      // A write-write conflict with a concurrent observation or bind is the mechanism working, not a failure to
      // hide: the driver retries a transient one, and anything reaching here is reported rather than swallowed.
      this.logger.warn(`grant observation at ${key.scopeKey} failed: ${(err as Error).message}`);
      throw err;
    }
  }

  /**
   * The place watermark — one row per (tenant, scope), written by EVERY accepted observation and touched by
   * `bind`. It is both the ordering record and the serialisation point; see `recordObservation`.
   */
  private places() {
    return this.mongo.registryCollection<GrantPlaceDoc>('azure_grant_places');
  }

  /**
   * `bind` calls this INSIDE its own transaction so that a concurrent observation of the same place conflicts
   * with it. Without a shared write, the two transactions have disjoint write sets and both commit — which let a
   * connection be created against a grant an observation was marking absent at that very moment (review R11-03).
   */
  async touchPlaceForBind(tenantId: string, scope: string, at: Date, session: ClientSession): Promise<void> {
    /**
     * The INSTANT is checked HERE, not only in the caller (review R17a). `bind` does validate its clock, but a
     * public method that writes a value must not depend on every caller remembering to — the check belongs at
     * the boundary that performs the write.
     */
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
      this.logger.error('place touch refused: the instant is not usable');
      return;
    }
    const key = grantKeyOf(tenantId, scope);
    // An unusable key is not a hole here: `candidatesFor` refuses the same input and returns nothing, so the bind
    // is refused with `no-candidate-grant` rather than proceeding unserialised. Verified by the reviewer against
    // the real path (R12, "unusable bind key"); recorded so a future reader does not have to re-derive it.
    if (key === null) return;
    await this.places().updateOne(
      { _id: `${key.tenantKey}|${key.scopeKey}` } as never,
      {
        /**
         * `$inc` RATHER THAN `$set` — the fix for a hole I had left open (review R12-02, and the reviewer was
         * right that I had bought a false sense of safety). Setting `lastBindAt` to a value the document ALREADY
         * held leaves it unmodified, and an unmodified document takes no write lock: two same-millisecond calls,
         * or a retry replaying the same instant, produced no conflict at all. A counter always changes, so the
         * conflict this whole protocol depends on is guaranteed rather than incidental.
         */
        $inc: { revision: 1 },
        $set: { tenantKey: key.tenantKey, scopeKey: key.scopeKey, lastBindAt: at },
      } as never,
      { session, upsert: true },
    );
  }

  /**
   * The grants currently at a place — what `decideBinding` weighs as candidates.
   *
   * ONLY `present` ROWS. An absent one is a grant an administrator removed; offering it as a candidate would let
   * a workspace attach to an assignment that no longer exists, and every later Azure call would fail with nothing
   * pointing at why.
   *
   * MORE THAN ONE IS AN AMBIGUITY, AND IT IS A REAL ONE. Two present rows at a single place mean two different
   * principals or two different role definitions — a service principal that was recreated, or a role that was
   * replaced without the old assignment being removed. `decideBinding` refuses rather than choosing, because
   * choosing would attach the workspace to whichever we happened to sort first.
   */
  async candidatesFor(tenantId: string, scope: string, session?: ClientSession): Promise<GrantRecord[]> {
    const key = grantKeyOf(tenantId, scope);
    if (key === null) return [];
    /**
     * The SESSION is what lets `bind` read this inside its own transaction. Without it the candidates came from a
     * snapshot taken before the transaction, and an observation marking a grant absent in between produced a
     * connection to an assignment that no longer exists — a correct decision with a wrong outcome.
     */
    const docs = await this.grants()
      .find({ tenantKey: key.tenantKey, scopeKey: key.scopeKey, state: 'present' } as never, { session })
      .toArray();
    /**
     * A row we cannot read is REFUSED, not filtered out. Dropping it silently would answer "no grant here" —
     * which reads as "the deployment has not run yet" and is the wrong thing to tell a customer whose grant is
     * recorded but corrupt.
     */
    const records = docs.map((d) => ({ id: String(d._id), record: toGrantRecord({ ...d, grantId: d._id }) }));
    const broken = records.filter((r) => r.record === null);
    if (broken.length > 0) {
      this.logger.error(`grant rows stored in a shape this code cannot read: ${broken.map((b) => b.id).join(', ')}`);
      throw new StoredGrantUnusable();
    }
    return records.map((r) => r.record as GrantRecord);
  }

  /** What is written down at a place — ids and state only, which is all the reconciliation decision needs. */
  private async storedAt(key: GrantKey, session: ClientSession): Promise<StoredGrantSummary[]> {
    const docs = await this.grants()
      .find({ tenantKey: key.tenantKey, scopeKey: key.scopeKey } as never,
        { projection: { state: 1, lastObservedAt: 1 }, session })
      .toArray();
    /**
     * The STATE is validated here too — found by my own recorded sweep after round 16, not by the reviewer.
     *
     * Its effect is quieter than the others and that is exactly why it is worth naming: a row whose state is
     * neither `present` nor `absent` is invisible to `markAbsent` (which matches `present`) AND to
     * `candidatesFor` (which queries `present`), so it lingers unreconciled and unreported forever. Refusing the
     * look is consistent with every other unreadable row: we do not understand this place.
     */
    const bad = docs.filter((d) => d.state !== 'present' && d.state !== 'absent');
    if (bad.length > 0) {
      this.logger.error(`grant rows with an unrecognised state: ${bad.map((d) => String(d._id)).join(', ')}`);
      throw new StoredGrantUnusable();
    }
    return docs.map((d) => ({ grantId: d._id, state: d.state, lastObservedAt: d.lastObservedAt }));
  }

  /** The place query is the only one this collection serves, so it is the only index it needs. */
  async ensureIndexes(): Promise<void> {
    if (this.indexed) return;
    /**
     * Same backfill, same reasoning as `GrantConnectionRepo.ensureIndexes` — and the same measured note that no
     * such row exists today. Here the consequence is sharper: `storedAt` filters on the keys, so an unkeyed row
     * is invisible to the reconciliation AND to the derived watermark, while the upsert still reaches it by
     * `_id`. The reviewer executed exactly that: a grant observed at 12:00 accepted an observation from 11:00.
     */
    for await (const doc of this.grants().find({
      $or: [{ tenantKey: { $exists: false } }, { scopeKey: { $exists: false } }],
    } as never)) {
      const key = grantKeyOf(doc.tenantId, doc.scope);
      if (key === null) {
        this.logger.error(`grant ${String(doc._id)} has coordinates that cannot be keyed; it is invisible to reconciliation`);
        continue;
      }
      await this.grants().updateOne({ _id: doc._id } as never,
        { $set: { tenantKey: key.tenantKey, scopeKey: key.scopeKey } } as never);
    }
    await this.grants().createIndex({ tenantKey: 1, scopeKey: 1 });
    this.indexed = true;
  }
}
