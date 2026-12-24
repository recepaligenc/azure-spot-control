import { Injectable, Logger } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore, type TenantCollection } from '../org-store';
import type { OrgContext } from '../org.service';
import { canonicalScope, grantKeyOf } from './grant-identity';
import { decideBinding, type AttemptRecord, type AttemptStatus, type BindDecision, type BindRefusal, type ConnectionRecord } from './grant-binding';
import { GrantObservationRepo, StoredGrantUnusable } from './grant-observation.repo';

/**
 * Where a workspace's attachment to a SHARED Azure grant is stored, and the ONE operation that creates it.
 *
 * TWO COLLECTIONS IN TWO DIFFERENT PLACES, and the split is forced by the owner's `PAYLAŞIMLI` answer rather than
 * chosen for tidiness:
 *
 *   `grant_connections`  → per-org (a TENANT collection, so the org id is the collection NAME — the stronger
 *                          isolation, §X0b). One row per workspace attachment.
 *   `azure_grants`       → PLATFORM-level. A grant is the Azure fact and belongs to NO org: two of our customers
 *                          may legitimately be attached to the same one, so an org-scoped copy would either
 *                          duplicate it or pick an owner it does not have.
 *
 * AND THE GRANT ROW NAMES NOBODY. It carries the Azure coordinates and nothing about who is attached — connections
 * point AT it, never the other way. That is the shared-collection contract C (`global-uniqueness`) taken
 * seriously: the row is fetched by its unique key on purpose, and its answer must not disclose another company's
 * record. A `connectedOrgs: []` field would have made every read a cross-tenant disclosure.
 */

/** One workspace's attachment. Physically isolated by the collection name; the fields below are the contract. */
export interface GrantConnectionDoc extends Document {
  _id: string;
  orgId: string;
  grantId: string;
  tenantId: string;
  /** Canonical, so `(orgId, tenantId, scope)` is a key two spellings cannot escape. */
  scope: string;
  /**
   * The FOLDED keys — the same producer the grant identity hashes from (`grantKeyOf`).
   *
   * The display spelling above is what the customer sees; these are what the uniqueness rule and every lookup
   * use. Keeping only the display form meant one workspace could hold TWO connections at ONE place, spelled
   * `Dev` and `dev`: `activeAt` missed the first and the unique index permitted the second, so the
   * one-attachment-per-workspace-per-place rule the owner chose was not actually enforced (review R12-01,
   * executed). The grant repository had already been split this way; the connection had not, which is what
   * makes it a sweep failure rather than a new defect.
   */
  tenantKey: string;
  scopeKey: string;
  /**
   * Bumped on disconnect, so work issued earlier is recognisable as stale (§R6-06).
   *
   * THE FENCE MUST CARRY THE CONNECTION ID, not just this number (review R10-02). A reconnect creates a NEW
   * connection starting at generation 1, so a consumer that resolves "the active connection for this
   * workspace and scope" and then compares only the generation can match old `A/1` against new `B/1`. The
   * generation is meaningful WITHIN one connection identity and meaningless across two.
   *
   * And it establishes RECOGNITION, not cancellation: checking the fence before an Azure call does not stop a
   * disconnect landing between the check and the call.
   */
  generation: number;
  state: 'active' | 'revoked';
  revokedAt?: Date;
  /** The attempt that authorised THIS attachment, kept for audit — never re-read to authorise anything later. */
  authorisedByAttemptId: string;
  createdAt: Date;
}

/**
 * `azure_grants` now EXISTS, in `grant-observation.repo.ts` — it arrived with the code that reads and writes it,
 * which is what the earlier note here was waiting for. `bind` below reads its candidates from there.
 *
 * The minimal cross-org view of who is attached to what. Deliberately thin — see `dependentsOfGrant`.
 */
export const GRANT_INDEX_COLLECTION = 'grant_connections_index';
/**
 * The call sites below spell the name as a LITERAL rather than using this constant, and that is deliberate: the
 * shared-collection gate discovers collections by scanning source for known call shapes, and a constant is not one
 * of them — it read this live collection as a DEAD declaration. Its own docblock warns that a computed access can
 * slip past, which is the same blind spot pointing the other way. Recorded as a finding rather than worked around
 * silently; the constant stays for callers that want a name rather than a string.
 */

export interface GrantIndexDoc extends Document {
  _id: string; // the connection id
  grantId: string;
  orgId: string;
  state: 'active' | 'revoked';
}

/** What a cross-org dependency question is allowed to learn: that an attachment exists, and whose. Nothing more. */
export interface GrantDependent {
  readonly connectionId: string;
  readonly orgId: string;
  readonly grantId: string;
  readonly state: 'active' | 'revoked';
}

/**
 * THE RULE, stated once instead of as three separate fixes: no argument reaches a Mongo filter in this module
 * without a TYPE check and a SHAPE check.
 *
 * It is a rule rather than three checks because I closed this defect one argument at a time. Round 16 found
 * `attemptId` going into a filter raw — `{ $ne: null }` is an OPERATOR there, matching a row the caller never
 * named — and I fixed that argument. My own sweep afterwards found `disconnect` and `dependentsOfGrant` doing the
 * same thing, untouched. Closing the instance the evidence names is how a defect comes back somewhere else.
 *
 * `RegExp.test` COERCES, so the type check is not redundant with the grammar: `.test(undefined)` is `true`
 * (round 15). Both halves, always.
 */
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
function isOpaqueId(v: unknown): v is string { return typeof v === 'string' && OPAQUE_ID.test(v); }

const GRANT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** A grant id is a v5 UUID this codebase COMPUTED (`grantAssignmentName`), so its shape is known exactly. */
function isGrantId(v: unknown): v is string { return typeof v === 'string' && GRANT_ID_SHAPE.test(v); }

function isInstant(v: unknown): v is Date { return v instanceof Date && Number.isFinite(v.getTime()); }

@Injectable()
export class GrantConnectionRepo {
  private readonly connections: TenantCollection = 'grant_connections';

  private readonly logger = new Logger(GrantConnectionRepo.name);

  /**
   * Which orgs' indexes this process has already ensured. PER-ORG because the collection is per-org — the org id
   * is its NAME — so one flag would index the first workspace and leave every other one unprotected.
   *
   * AND IT IS CAPPED, because per-org means it grows with the CUSTOMER COUNT. A static gate in this repo caught
   * that (`u6-static.gates.spec.ts` — every growable in-memory collection is declared with what bounds it), and
   * it was right to: an uncapped memo in a long-lived process is an accumulator wearing an optimisation's name.
   * The policy is the one already used beside it for an index memo: clear wholesale on overflow, because losing
   * an entry costs one redundant `ensureIndexes` — idempotent — and never correctness.
   */
  private static readonly MEMO_MAX = 512;

  private readonly indexed = new Set<string>();

  constructor(
    private readonly orgStore: OrgStore,
    private readonly mongo: MongoService,
    private readonly grants: GrantObservationRepo,
  ) {}

  /**
   * Bind this workspace to a grant — consuming the attempt and creating the connection TOGETHER, or neither.
   *
   * WHY A TRANSACTION AND NOT AN ORDERING. I first proposed "insert the connection, then mark the attempt
   * consumed", on the grounds that the insert is the authoritative act. A review executed two counterexamples
   * that a clever ordering cannot fix (R4-03):
   *
   *   · the attempt is CANCELLED between the decision and the insert — the connection lands anyway and is
   *     authoritative, having been authorised by something that no longer authorises anything;
   *   · two concurrent clicks on ONE attempt for DIFFERENT scopes — both decisions pass, both inserts succeed
   *     because their keys differ, only one consumption wins, and TWO authoritative connections exist from a
   *     single-use authorisation.
   *
   * Neither is a race between two writes to one document, so single-document atomicity cannot reach them. The
   * conditional consumption and the insert must commit together or not at all, which is what this does.
   *
   * THE CONSUMPTION PREDICATE CARRIES EXPIRY, not just `status: 'open'` — a sweeper's lag would otherwise admit a
   * dead attempt, and the sweeper is exactly the thing that is late when the system is busy.
   */
  async bind(ctx: OrgContext, input: {
    /**
     * AN ID, NOT AN ATTEMPT — and this is the whole point of the change (2026-09-08).
     *
     * This method used to take the attempt OBJECT and the candidate grants, both from its caller, and decide on
     * them. Round 9 found half of that: the predicate matched an attempt by id while the decision used the
     * caller's fields, so the repository "checked one thing and acted on another". I fixed the predicate and read
     * two fields back. Today, sweeping for siblings, I found the rest of the same shape — `expectedRoleVersion`
     * and `expectedPrincipalObjectId` were never re-read, so a caller could present an attempt whose expectations
     * happened to match whatever grant was observed and the drift refusal would never fire; and a caller-supplied
     * `tenantId` chose which rows were read out of a SHARED collection.
     *
     * Reading two more fields back would have been the third patch of one defect. Taking an ID removes the
     * category: there is no caller-supplied authorisation input left to sweep for, and a field added to the
     * attempt tomorrow is covered without anyone remembering to extend a comparison.
     */
    readonly attemptId: string;
    readonly now: Date;
    readonly newConnectionId: string;
  }): Promise<BindDecision> {
    /**
     * THE ATTEMPT ID IS VALIDATED BEFORE IT REACHES A QUERY (review R16-03, executed). It went straight into a
     * Mongo filter, so `{ $ne: null }` passed through as an OPERATOR rather than a value and matched a row the
     * caller never named. That is a NoSQL-injection primitive at an authorisation boundary, and the fact that no
     * HTTP route reaches it yet is a fact about today, not a property of the method.
     *
     * AND THE CLOCK IS VALIDATED HERE TOO, not after the decision: `touchPlaceForBind` WRITES `now` into the
     * place document before any refusal is computed, and returning a refusal does not abort the transaction.
     */
    if (!isOpaqueId(input.attemptId)) return { kind: 'refuse', reason: 'attempt-id-unusable' };
    if (!isInstant(input.now)) return { kind: 'refuse', reason: 'unusable-instant' };
    /**
     * The connection id is OURS to mint, so it is held to a shape rather than trusted. An unrestricted id was the
     * other half of R14-01: it is stored, compared, and written into an aggregation expression, and a value like
     * `$status` is a live field path in the last of those.
     */
    /**
     * THE TYPE CHECK COMES FIRST, and its absence made the grammar decorative (review R15-01, which I
     * re-executed: `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(undefined)` is TRUE). `RegExp.test` coerces its
     * argument to a string, so `undefined`, `null`, `123` and `true` all matched — and the WRITES then used the
     * original value, not the coerced one. This is my own standing rule about the hostile table arriving as a
     * finding: a type check and a validity check are different checks, and I had written only the second.
     */
    if (!isOpaqueId(input.newConnectionId)) return { kind: 'refuse', reason: 'connection-id-unusable' };
    /**
     * THE INDEXES ARE ENSURED ON THE PRODUCTION PATH, and their absence was the defect.
     *
     * Nothing in the application called `ensureIndexes` — the only caller was the e2e suite. So in a real
     * deployment the unique index never existed, and the owner's rule that this whole design rests on — ONE
     * attachment per workspace per place — was enforced nowhere but inside a test. Both suites stayed green
     * precisely BECAUSE the test did the wiring the app did not; that is the signature of this class, which
     * CLAUDE.md already records happening three times.
     *
     * BEFORE `withTransaction`, not inside: `createIndex` cannot run in a transaction. The memo keeps the
     * backfill scan off the hot path after the first bind for an org.
     */
    await this.ensureIndexes(ctx.orgId);

    const attempts = this.orgStore.for(ctx.orgId).collection<Document>('express_attempts');
    const conns = this.orgStore.for(ctx.orgId).collection<GrantConnectionDoc>(this.connections);

    try {
      return await this.mongo.withTransaction(async (session: ClientSession) => {
        /**
         * EVERYTHING THE DECISION RESTS ON IS READ IN ONE SNAPSHOT, INSIDE THE TRANSACTION.
         *
         * The previous version decided outside and re-verified parts of it inside, which left a window I could
         * not close by adding more read-backs: an observation marking a grant absent between the candidate read
         * and the commit produced a connection to an assignment that no longer exists — nothing wrong with the
         * decision, and the wrong outcome anyway.
         *
         * READING INSIDE IS NOT BY ITSELF THE FIX, and my first version of this sentence said it was. A
         * transactional read takes no lock, so two transactions with disjoint write sets both commit; what
         * actually serialises them is `touchPlaceForBind` below, and the honest claim is about that write rather
         * than about the session (review R11-03, R12-02).
         */
        const stored = await attempts.findOne({ _id: input.attemptId, orgId: ctx.orgId } as never, { session });
        if (!stored) return { kind: 'refuse', reason: 'attempt-not-found' } as BindDecision;
        // Express V2 owns a separate grant journal and atomic account commit on this collection.
        if ((stored as unknown as { schemaVersion?: number }).schemaVersion === 2) return { kind: 'refuse', reason: 'attempt-record-unusable' } as BindDecision;

        const attempt = readAttempt(stored as StoredAttempt);
        // Our own row, unreadable. Distinguished from `not-found` on purpose: one is a wrong link the customer
        // can act on, the other is an incident on our side, and a surface must not offer "try again" for it.
        if (attempt === null) return { kind: 'refuse', reason: 'attempt-record-unusable' } as BindDecision;

        const scope = canonicalScope(attempt.expectedScope);
        const placeKey = grantKeyOf(attempt.tenantId, attempt.expectedScope);
        if (scope === null || placeKey === null) {
          return { kind: 'refuse', reason: 'grant-scope-mismatch' } as BindDecision;
        }

        /**
         * THE ATTEMPT'S OWN RESULT IS ITS ANSWER — read on the ORDINARY path, not only in the duplicate-key catch
         * (review R12-04, executed). I had put the read in the catch alone, where a replay never reaches it: the
         * normal path answered from "some active connection at this place", so after C1 was disconnected and a
         * DIFFERENT attempt created C2, replaying attempt A returned `already-bound: C2` — somebody else's
         * connection reported as A's result, with no exception raised anywhere.
         *
         * A revoked result is stated rather than substituted. The attempt did its job and the connection was
         * later disconnected; handing back a newer one would hide exactly the fact the caller needs.
         */
        /**
         * ABSENT, MALFORMED AND USABLE ARE THREE ANSWERS (review R15-02, executed). The check used to be "a
         * non-empty string, else fall through", so a `boundConnectionId` of `123` was silently treated as NO
         * result — and the place lookup below then answered with somebody else's later connection. A reference
         * we cannot read is an integrity fact about our own record, never an invitation to substitute.
         *
         * A consumed attempt with no usable result is the same fact one step along: the attempt was spent, and
         * what it produced is not recorded. Answering it from "some active connection here" is exactly the
         * substitution R13-04 removed from the open case.
         */
        const resolved = resolvePriorResult((stored as { boundConnectionId?: unknown }).boundConnectionId, attempt.status);
        if (resolved !== null) {
          if (resolved.kind === 'refuse') return resolved as BindDecision;
          const own = await conns.findOne({ _id: resolved.connectionId, orgId: ctx.orgId } as never, { session });
          /**
           * MISSING AND REVOKED ARE DIFFERENT ANSWERS (review R13-05). I had folded them: every outcome other
           * than `active` became "revoked", so an attempt pointing at a row that is simply NOT THERE told the
           * operator a disconnect had happened. Missing authoritative state is an integrity incident, and the
           * surface that reports it has to say something else entirely.
           */
          return classifyPriorConnection(own, resolved.connectionId) as BindDecision;
        }

        /**
         * ONE STALENESS THAT REMAINS, bounded and stated (review R17b). A `disconnect` committing between this
         * read and our commit is not prevented: its write set (the connection and the platform index) is
         * disjoint from ours (the attempt and the place document), so both transactions commit. The reply can
         * then say `already-bound` about a connection that has just been revoked.
         *
         * It is a stale REPLY, not a corrupt state: both records agree that the connection is revoked, and the
         * attempt now records that connection — so the customer's next call meets `attempt-result-revoked` and
         * is told the truth. Closing it would mean writing to the connection row on a path whose whole point is
         * that it does not mutate one, which buys a fresher answer with a worse contract.
         */
        /**
         * TOUCH THE PLACE BEFORE READING IT (review R11-03, and the reviewer was right that my note overstated
         * the earlier fix). Passing a session made the candidate read part of this transaction; it did NOT stop a
         * concurrent observation marking the grant absent and committing, because a transactional READ takes no
         * lock and the two write sets were disjoint. Writing the shared place document gives them something to
         * conflict over, so one of the two aborts and retries instead of both believing they were alone.
         */
        await this.grants.touchPlaceForBind(attempt.tenantId, scope, input.now, session);
        const candidates = await this.grants.candidatesFor(attempt.tenantId, scope, session);
        const existing = await this.activeAt(ctx, attempt.tenantId, scope, session);
        const decision = decideBinding({ attempt, candidates, existing, actingOrgId: ctx.orgId, now: input.now });

        /**
         * AN `already-bound` ANSWER IS RECORDED, WHICH MAKES IT TERMINAL (review R13-04, executed).
         *
         * It used to return here and change nothing, so the attempt stayed OPEN with no result. The reviewer ran
         * the consequence: bind(B) is answered `already-bound: C1`; C1 is later disconnected; replaying B then
         * BINDS and creates C2 — a disconnect undone by a stale attempt, with no fresh authorisation, which is
         * exactly what this module's contract says single-use prevents. My earlier prior-result fix protected
         * only attempts that CREATED a connection, never one answered from an existing connection.
         *
         * Consuming it under the same server-clock predicate is what makes the answer stick; a replay then meets
         * the prior-result branch above and is told the truth about that connection.
         */
        if (decision.kind === 'already-bound' && attempt.status === 'open') {
          await attempts.updateOne(
            { _id: input.attemptId, orgId: ctx.orgId, status: 'open' } as never,
            [{
              $set: {
                status: { $cond: [{ $gt: ['$expiresAt', '$$NOW'] }, 'consumed', '$status'] },
                consumedAt: { $cond: [{ $gt: ['$expiresAt', '$$NOW'] }, '$$NOW', '$consumedAt'] },
                /**
                 * `$literal` — the SAME class I fixed in the observation repo and did not sweep into the
                 * pipeline I added here (review R14-01). A bare string beginning with `$` is a FIELD PATH: a
                 * connection created as `$status` would be written back as the document's own status, so a
                 * replay would hunt for a connection called `open`. The id is also validated at creation now, so
                 * neither half depends on the other.
                 */
                boundConnectionId: { $cond: [{ $gt: ['$expiresAt', '$$NOW'] }, { $literal: decision.connectionId }, '$boundConnectionId'] },
              },
            }] as never,
            { session },
          );
          /**
           * AND THE WRITE'S OUTCOME IS CHECKED (review R14, "expired already-bound"). `decideBinding` answers
           * `already-bound` before it looks at status or expiry — deliberately, so a customer retrying after an
           * uncertain result gets their connection rather than a lecture about an attempt that did its job. But
           * the `$$NOW` predicate leaves an EXPIRED attempt unconsumed, and returning `already-bound` anyway
           * would be claiming a terminal answer that was never recorded. The attempt is expired, so say that.
           */
          const after = await attempts.findOne({ _id: input.attemptId, orgId: ctx.orgId } as never, { session });
          if ((after as StoredAttempt | null)?.status !== 'consumed') {
            return { kind: 'refuse', reason: 'attempt-expired' } as BindDecision;
          }
        }
        if (decision.kind !== 'bind') return decision;

        /**
         * CONSUME BY A SERVER CLOCK (R9-02). The predicate used `input.now`, a value the CALLER supplies and one
         * an automatic retry reuses, so a pause between the decision and this write let an attempt that had since
         * expired pass a comparison against a frozen clock. `$$NOW` is evaluated by the server AT THE WRITE.
         *
         * It still runs as a CONDITIONAL write rather than trusting the read above: the read is in this
         * transaction, but the predicate is what makes two concurrent binds on one attempt resolve to one.
         */
        const consumed = await attempts.findOneAndUpdate(
          { _id: input.attemptId, orgId: ctx.orgId, status: 'open' } as never,
          [{
            $set: {
              status: { $cond: [{ $gt: ['$expiresAt', '$$NOW'] }, 'consumed', '$status'] },
              consumedAt: { $cond: [{ $gt: ['$expiresAt', '$$NOW'] }, '$$NOW', '$consumedAt'] },
            },
          }] as never,
          { session, returnDocument: 'after', includeResultMetadata: false },
        );
        const after = consumed as StoredAttempt | null;
        /**
         * The two failures are told apart rather than folded (review R15, routing note). The predicate matches
         * only an OPEN attempt, so a null result means it was not open; a returned row still `open` means the
         * server clock found it expired at the moment of the write. A caller shown "not open" for an expiry
         * cannot tell whether to issue a fresh attempt or to look for a cancellation.
         */
        if (!after) throw new AttemptNoLongerBindable('attempt-not-open');
        if (after.status !== 'consumed') throw new AttemptNoLongerBindable('attempt-expired');

        /**
         * The platform index row is written in the SAME transaction. If it were written afterwards, a crash
         * between the two would leave a live attachment invisible to the cross-org dependency question — and the
         * product would then advise a customer to delete a role somebody else is using, which is the one outcome
         * the owner's PAYLAŞIMLI answer made possible and this whole path exists to prevent.
         */
        await this.mongo.registryCollection<GrantIndexDoc>('grant_connections_index').insertOne({
          _id: input.newConnectionId, grantId: decision.grantId, orgId: ctx.orgId, state: 'active',
        } as never, { session });

        await conns.insertOne({
          _id: input.newConnectionId,
          orgId: ctx.orgId,
          grantId: decision.grantId,
          tenantId: attempt.tenantId,
          scope,
          tenantKey: placeKey.tenantKey,
          scopeKey: placeKey.scopeKey,
          generation: 1,
          state: 'active',
          authorisedByAttemptId: input.attemptId,
          createdAt: input.now,
        } as never, { session });

        /**
         * THE RESULT IS RECORDED ON THE ATTEMPT, in the same commit (R9-04). Without it, a retry can only be
         * answered by looking for "some active connection at this place", which is a different question: after a
         * disconnect and a fresh attempt, that lookup would hand the first caller somebody else's later
         * connection and call it their result.
         */
        await attempts.updateOne(
          { _id: input.attemptId, orgId: ctx.orgId } as never,
          { $set: { boundConnectionId: input.newConnectionId } } as never,
          { session },
        );

        return decision;
      });
    } catch (err) {
      if (err instanceof AttemptNoLongerBindable) return { kind: 'refuse', reason: err.reason };
      if (err instanceof StoredRecordUnusable || err instanceof StoredGrantUnusable) {
        return { kind: 'refuse', reason: 'stored-record-unusable' };
      }
      /**
       * A duplicate on the TARGET KEY means another attachment for this workspace at this place committed first,
       * so the second caller is told what is true: it is already bound. A duplicate on an `_id` is a DIFFERENT
       * event — a reused connection id — and answering it with somebody else's connection would be a wrong
       * answer wearing a reassuring shape (R9-03). The two are told apart by which index collided.
       */
      if (isDuplicateKey(err) && collidedOn(err, 'orgId_1_tenantKey_1_scopeKey_1')) {
        /**
         * THE ATTEMPT'S OWN RESULT IS READ, not "some active connection at this place" (review R11 adjacent
         * finding). `boundConnectionId` was being WRITTEN and never read, while the comment above claimed it was
         * what protected a retry — so after a disconnect and a fresh attempt this path would hand the first
         * caller somebody else's LATER connection and call it their result. The field now does the job its own
         * docblock claimed for it, and the place lookup is only the fallback for an attempt that has none.
         */
        const attemptRow = await this.orgStore.for(ctx.orgId).collection<Document>('express_attempts')
          .findOne({ _id: input.attemptId, orgId: ctx.orgId } as never) as (StoredAttempt & { boundConnectionId?: unknown }) | null;
        /**
         * THE SAME RESOLUTION AS THE ORDINARY PATH, and it is one function now rather than a second copy
         * (review R16-01). The copy had already drifted twice: it answered `already-bound` without looking at
         * the connection's state, and then it lacked the consumed-without-result guard the ordinary path grew.
         * A defect fixed in one of two copies is a defect that comes back.
         */
        const status = typeof attemptRow?.status === 'string' ? attemptRow.status : null;
        const resolved = resolvePriorResult(attemptRow?.boundConnectionId, status);
        if (resolved !== null) {
          if (resolved.kind === 'refuse') return resolved;
          const own = await this.orgStore.for(ctx.orgId).collection<GrantConnectionDoc>(this.connections)
            .findOne({ _id: resolved.connectionId, orgId: ctx.orgId } as never);
          return classifyPriorConnection(own, resolved.connectionId);
        }
        /**
         * NO RECORDED RESULT, SO NO RESULT IS INVENTED — and this one change closes two defects at once, both of
         * which I introduced or left in the previous pass and found by reading rather than by review.
         *
         * (1) It used to look up "some active connection at this place" and answer `already-bound` with it,
         *     recording nothing. That is precisely the non-terminal answer R13-04 removed from the ordinary
         *     path: a later disconnect would leave this attempt able to bind again, and the connection it named
         *     was never this attempt's to claim.
         * (2) That lookup went through `activeAt`, which since round 16 THROWS on an unreadable row — from
         *     inside this catch block, so the same corrupt row produced a refusal on one path and an uncaught
         *     exception on the other. Removing the lookup removes the inconsistency rather than patching it.
         *
         * Reaching here means a concurrent writer committed an attachment for this place between our decision
         * and our insert. The honest answer is to say so and let the caller retry: the retry takes the ordinary
         * path, finds that connection, and RECORDS it. The reviewer's advice on this branch was to refuse an
         * unexpected collision rather than invent a second write protocol, and this is that.
         */
        return { kind: 'refuse', reason: 'bind-conflicted' };
      }
      throw err;
    }
  }

  /**
   * Disconnect this workspace's attachment — OUR RECORD ONLY, never the customer's Azure.
   *
   * WHAT IT DOES NOT DO, because the owner's `PAYLAŞIMLI` answer made the difference load-bearing: it does not
   * touch the role assignment. Under exclusive ownership disconnecting and revoking were the same act; now
   * another of our customers may still be attached to that grant, so removing it here would break them.
   * `observeRoleDeletionDependents` is what a surface asks before it says anything about deletion.
   *
   * THE GENERATION IS BUMPED, not just the state (§R6-06). Work already issued under generation N — a queued job,
   * an in-flight reconcile — must be recognisable as stale afterwards; a state flag alone cannot do that, because
   * a reconnect would return the row to `active` and the old work would look current again.
   *
   * BOTH ROWS MOVE TOGETHER. The per-org connection and the platform index row are updated in ONE transaction:
   * updating them apart is how the cross-org dependency count drifts, and a drifted count is the input to
   * "may we advise deleting this role?" — the one question whose wrong answer breaks another customer.
   */
  async disconnect(ctx: OrgContext, connectionId: string, now: Date): Promise<'revoked' | 'not-found' | 'unusable-input'> {
    /**
     * The same rule as `bind`, and this method had none of it. `connectionId` went straight into `{_id: …}`, so a
     * Mongo operator would have matched a row the caller never named — and `now` was written as `revokedAt`
     * without being an instant. ONE outcome for both because the operator's action is identical: the CALLER is
     * wrong, fix the caller. The log line says which.
     */
    if (!isOpaqueId(connectionId) || !isInstant(now)) {
      this.logger.error(`disconnect refused: ${!isOpaqueId(connectionId) ? 'unusable connection id' : 'unusable instant'}`);
      return 'unusable-input';
    }
    const conns = this.orgStore.for(ctx.orgId).collection<GrantConnectionDoc>(this.connections);
    return this.mongo.withTransaction(async (session: ClientSession) => {
      /**
       * READ AND VALIDATE BEFORE WRITING — found by my own new test, which is the point of having written it.
       *
       * The update ran FIRST and carried `$inc: { generation: 1 }`, so a row whose generation was not a number
       * made Mongo throw `Cannot apply $inc to a value of non-numeric type` straight out of this method. A caller
       * saw a raw driver error — a 500 — instead of the named refusal the validation was added to produce. The
       * check has to precede the write, not follow it.
       *
       * The update KEEPS its full predicate, so this is not a read-then-write race: the read is ADVISORY — it
       * decides whether to attempt the write — and `state: 'active'` is what makes two concurrent disconnects
       * resolve to one revoke and one generation bump.
       *
       * ONE DEPENDENCY STATED RATHER THAN ASSUMED (review R17b): the LOSER of that race gets `not-found` only
       * because `withTransaction` retries a write conflict and the retry's read then sees the revoked row. That
       * is a property of the transaction helper, not of the predicate. Said out loud because a future change to
       * retry handling would turn a clean `not-found` into a raw conflict error, and nothing here would show it.
       */
      const existing = await conns.findOne(
        { _id: connectionId, orgId: ctx.orgId, state: 'active' } as never, { session });
      if (existing === null) return 'not-found';
      if (toRecord(existing) === null) {
        this.logger.error(`connection ${connectionId} is stored in a shape this code cannot read; disconnect refused`);
        return 'unusable-input';
      }

      const res = await conns.findOneAndUpdate(
        { _id: connectionId, orgId: ctx.orgId, state: 'active' } as never,
        { $set: { state: 'revoked', revokedAt: now }, $inc: { generation: 1 } } as never,
        /**
         * `includeResultMetadata: false` is EXPLICIT, not inherited (review R10-03).
         *
         * I first wrote `res?.value ?? res` to tolerate both driver shapes. A reviewer evaluated it: with a
         * metadata-returning driver, a no-match returns `{ value: null, ok: 1 }` — and `?? ` sees a non-null
         * ENVELOPE, so `!row` is never true. The method would then never answer `not-found`, and worse, could
         * update the index row and report `revoked` when nothing matched. The pinned driver is 7.x, which
         * returns the document directly, so the fallback was dead code that would have come alive silently on a
         * downgrade. Pinning the option says what we depend on instead of guessing what we were given.
         */
        { session, returnDocument: 'after', includeResultMetadata: false },
      );
      /**
       * The row was validated above, and `row.grantId` is copied into the platform projection below — the index
       * that answers "would deleting this role break somebody else?" (review R17a). A second check here would be
       * a copy that can disagree with the first; the ordering is what makes one check enough.
       */
      const row = res as GrantConnectionDoc | null;
      if (!row) return 'not-found';

      /**
       * A MISSING PROJECTION IS REPAIRED, NOT REFUSED — I had this trade backwards (review R10-01).
       *
       * My first version ABORTED when the index row was absent, reasoning that continuing ratifies a drift. The
       * reviewer showed what that actually buys: the rollback leaves the connection ACTIVE and the projection
       * still missing — the same dangerous undercount, now with a customer who cannot revoke. Refusing preserved
       * the invariant by keeping access alive, which is the wrong way round.
       *
       * Two requirements, separated: local revocation must SUCCEED, and deletion advice must be UNAVAILABLE while
       * the accounting is incomplete. So the row is reconstructed from the authoritative connection — every field
       * present, not a bare `{state}` upsert that would leave an unusable row — and the drift is reported so the
       * gap is visible rather than silently healed.
       */
      const mirrored = await this.mongo.registryCollection<GrantIndexDoc>('grant_connections_index').updateOne(
        { _id: connectionId, orgId: ctx.orgId } as never,
        { $set: { state: 'revoked', grantId: row.grantId, orgId: row.orgId } } as never,
        { session, upsert: true },
      );
      if (mirrored.matchedCount !== 1) {
        // Reported, never swallowed (§3.7): the projection was missing, so every dependency count taken before
        // now was an UNDERCOUNT — which is the input to "may we advise deleting this role?".
        this.logger.error(`grant index row was missing for connection ${connectionId}; reconstructed on disconnect`);
      }
      return 'revoked';
    });
  }

  /** This workspace's ACTIVE attachment at a place, or null. Canonicalised, so two spellings are one lookup. */
  async activeAt(ctx: OrgContext, tenantId: string, scope: string, session?: ClientSession): Promise<ConnectionRecord | null> {
    const key = grantKeyOf(tenantId, scope);
    if (key === null) return null;
    const doc = await this.orgStore.for(ctx.orgId).collection<GrantConnectionDoc>(this.connections)
      .findOne({ orgId: ctx.orgId, tenantKey: key.tenantKey, scopeKey: key.scopeKey, state: 'active' } as never, { session });
    if (doc === null) return null;
    const record = toRecord(doc);
    if (record === null) {
      // Reported, never swallowed (§3.7). A row we cannot read is an integrity fault, and returning `null` would
      // say "nothing is attached here" — which is how a second attachment to one place gets created.
      this.logger.error(`connection ${String(doc._id)} is stored in a shape this code cannot read`);
      throw new StoredRecordUnusable();
    }
    return record;
  }

  /**
   * EVERY dependent of a grant, across workspaces — the read that answers "would deleting this role break
   * somebody else?".
   *
   * IT IS PLATFORM-WIDE ON PURPOSE, and that is a deliberate exception rather than an oversight: the question is
   * inherently cross-tenant, and asking it inside one org's collection would ALWAYS answer "nobody else" — which
   * is the dangerous answer, because it is the one that tells a customer to delete a role another customer is
   * using.
   *
   * SO IT READS AN INDEX, AND THE INDEX CARRIES ALMOST NOTHING. The connections themselves stay in per-org
   * collections, where the org id is the collection NAME and isolation is physical (§X0b). What lives at platform
   * level is one minimal row per attachment — grant, connection, org, state — written in the SAME transaction as
   * the connection, so the two cannot drift. It holds no tenant id, no scope, no name: a dependency COUNT needs
   * none of them, and a field nobody needs is a disclosure waiting for a careless caller.
   */
  async dependentsOfGrant(grantId: string): Promise<GrantDependent[]> {
    /**
     * THIS ONE THROWS RATHER THAN RETURNING EMPTY, and the direction is the whole point.
     *
     * An empty dependent list MEANS "nobody else is attached, deleting this role is safe" — so returning `[]`
     * for an id we could not read would produce the single answer this whole design exists to prevent: telling a
     * customer to delete a role another of our customers is using. A refusal is recoverable; a confident wrong
     * "nobody" is not.
     *
     * The id is a v5 UUID this codebase COMPUTED, so its shape is known exactly and a filter never sees anything
     * else — the same unchecked-selector class round 16 found on `attemptId`, which I had not swept to here.
     */
    if (!isGrantId(grantId)) {
      // A DEDICATED type, so a caller handles it deliberately instead of catching `Error` and falling back to
      // `[]` — which would restore the exact answer the throw exists to prevent (review R17a, non-blocking note).
      throw new GrantDependencyLookupRefused(grantId);
    }
    const docs = await this.mongo.registryCollection<GrantIndexDoc>('grant_connections_index')
      .find({ grantId } as never).toArray();
    return docs.map((d) => ({ connectionId: d._id, orgId: d.orgId, grantId: d.grantId, state: d.state }));
  }

  /** Indexes. The unique one IS the ownership rule the owner chose: one attachment per workspace per place. */
  async ensureIndexes(orgId: string): Promise<void> {
    if (this.indexed.has(orgId)) return;
    const conns = this.orgStore.for(orgId).collection<GrantConnectionDoc>(this.connections);

    /**
     * BACKFILL THE FOLDED KEYS BEFORE THE UNIQUE INDEX EXISTS (review R13-01).
     *
     * An HONEST NOTE ON WHY THIS IS HERE. The reviewer raised it as a migration blocker for legacy rows, and I
     * MEASURED first: this feature has never been deployed, and no `grant_*` collection exists in any database on
     * this host, so there are no legacy rows today. I built it anyway. "No such data exists" is a fact about
     * today, not an invariant the code can rest on — and the failure it would produce is silent and bad: a row
     * without keys is invisible to `activeAt`, so one workspace could hold two attachments to one place, while
     * two such rows collide on `(orgId, null, null)` and stop the unique index being created at all.
     *
     * Derived from the row's own stored coordinates rather than guessed, and idempotent — it touches only rows
     * that lack a key. The stale display-spelling index is dropped in the same pass, because leaving it would
     * keep enforcing the rule the new one replaces.
     */
    // BOTH keys, not just one: a row carrying `tenantKey` and missing `scopeKey` is equally invisible, and a
    // scan that looks only at the first field silently leaves it behind (review R14, backfill note).
    for await (const doc of conns.find({
      $or: [{ tenantKey: { $exists: false } }, { scopeKey: { $exists: false } }],
    } as never)) {
      const key = grantKeyOf(doc.tenantId, doc.scope);
      if (key === null) {
        // Reported, never silently skipped: a row we cannot key is one the uniqueness rule cannot cover.
        this.logger.error(`connection ${String(doc._id)} has coordinates that cannot be keyed; uniqueness not enforced for it`);
        continue;
      }
      await conns.updateOne({ _id: doc._id } as never,
        { $set: { tenantKey: key.tenantKey, scopeKey: key.scopeKey } } as never);
    }
    /**
     * ONLY the expected "no such index" is ignored. Swallowing every error hid a real one — an injected
     * `Unauthorized` let `ensureIndexes` resolve as though the stale index were gone while it kept enforcing the
     * rule it replaced (review R14, index note).
     */
    await conns.dropIndex('orgId_1_tenantId_1_scope_1').catch((err: unknown) => {
      const code = (err as { code?: unknown })?.code;
      if (code === 27 || code === 26) return;                       // IndexNotFound / NamespaceNotFound
      throw err;
    });
    /**
     * `(orgId, tenantId, scope)` UNIQUE — NOT `(tenantId, scope)`.
     *
     * The exclusive key was what I proposed first, and it would have forbidden exactly what the owner authorised
     * on 2026-09-08: two of our customers connecting one subscription. The partial filter keeps a REVOKED row
     * from reserving the key forever, so a workspace that disconnects can attach again later.
     */
    /**
     * ON THE FOLDED KEYS, not the display spelling (review R12-01). Indexed on `tenantId`/`scope` it enforced
     * nothing for a customer who spelled one resource group two ways: two rows, one place, and the owner's
     * one-attachment-per-workspace rule silently not in force.
     */
    await conns.createIndex(
      { orgId: 1, tenantKey: 1, scopeKey: 1 },
      { unique: true, partialFilterExpression: { state: 'active' }, name: 'orgId_1_tenantKey_1_scopeKey_1' },
    );
    await conns.createIndex({ grantId: 1 });
    /**
     * The PLATFORM index needs its own index on `grantId` — the cross-org dependency question is asked THERE, not
     * in the tenant collection, and I had indexed only the one that does not serve it (review R9, point e).
     */
    await this.mongo.registryCollection<GrantIndexDoc>('grant_connections_index').createIndex({ grantId: 1 });
    // Marked only after every step succeeded: a half-built index set memoised as done is worse than none, because
    // nothing would ever try again.
    if (this.indexed.size >= GrantConnectionRepo.MEMO_MAX) this.indexed.clear();
    this.indexed.add(orgId);
  }
}

/** The stored attempt, as it really is on disk: every field optional, because a document is not a type. */
interface StoredAttempt {
  _id?: unknown; orgId?: unknown; status?: unknown; expiresAt?: unknown;
  tenantId?: unknown; expectedScope?: unknown;
  expectedPrincipalObjectId?: unknown; expectedRoleVersion?: unknown;
}

/**
 * Turn a stored document into the authorisation this method decides on — or refuse it.
 *
 * EVERY FIELD IS CHECKED, and that is the point rather than defensiveness: `decideBinding` compares the observed
 * grant against all four expectations, so an attempt missing one would either crash on a `.toLowerCase()` of
 * `undefined` or, worse, compare `undefined !== undefined` and pass. A declared TypeScript type is erased at
 * runtime and guarantees nothing about what a collection actually holds — the same lesson `Invalid Date` taught
 * this module in round 8.
 */
function readAttempt(d: StoredAttempt): AttemptRecord | null {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
  const GUID_SHAPE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  const attemptId = str(d._id);
  const orgId = str(d.orgId);
  const status = str(d.status);
  const tenantId = str(d.tenantId);
  const expectedScope = str(d.expectedScope);
  const expectedPrincipalObjectId = str(d.expectedPrincipalObjectId);
  const expectedRoleVersion = str(d.expectedRoleVersion);
  const expiresAt = d.expiresAt instanceof Date && Number.isFinite(d.expiresAt.getTime()) ? d.expiresAt : null;
  if (!attemptId || !orgId || !status || !tenantId || !expectedScope
    || !expectedPrincipalObjectId || !expectedRoleVersion || !expiresAt) return null;
  /**
   * The tenant and principal must be GUIDs, because the grant identity requires it. Without this a malformed
   * stored tenant reached `grantKeyOf`, came back null, and was reported as `grant-scope-mismatch` — a refusal
   * that sends the reader to the customer's scope when the fault is in our own row (review R15, routing note).
   */
  if (!GUID_SHAPE.test(tenantId) || !GUID_SHAPE.test(expectedPrincipalObjectId)) return null;
  /**
   * …and the SCOPE must be one we can canonicalise (review R16-02). Checked only for non-emptiness, a stored
   * `expectedScope: 'nonsense'` came back as `grant-scope-mismatch` — which points the reader at the customer's
   * subscription when the fault is in our own row. The same diagnostic defect the tenant check just closed.
   */
  if (canonicalScope(expectedScope) === null) return null;
  if (!ATTEMPT_STATUSES.includes(status as AttemptStatus)) return null;
  return {
    attemptId, orgId, status: status as AttemptStatus, expiresAt, tenantId, expectedScope,
    expectedPrincipalObjectId, expectedRoleVersion,
  };
}

/** The closed set, so an unknown status is refused rather than carried into the decision as a string. */
const ATTEMPT_STATUSES: readonly AttemptStatus[] = ['open', 'consumed', 'expired', 'cancelled', 'superseded'];

/** Thrown INSIDE the transaction to abort it — never surfaces to a caller (see the catch above). */
/**
 * What an attempt's RECORDED RESULT means, before we go looking for the connection it names.
 *
 * ONE function, used by the ordinary path AND the duplicate-key recovery. They were two copies and the copy
 * drifted twice (review R13-05, then R16-01) — first missing the state check, then missing the
 * consumed-without-result guard. A defect fixed in one of two copies is a defect that comes back.
 */
function resolvePriorResult(
  bound: unknown,
  status: string | null,
): { kind: 'lookup'; connectionId: string } | { kind: 'refuse'; reason: BindRefusal } | null {
  /**
   * `isOpaqueId`, not merely "a non-empty string" (review R17a). The rule this module states is a type check AND
   * a shape check, and this function was holding only half of it — accepting `$status`, `bad id` or a 65-character
   * string. Those are ordinary equality values in a filter rather than an injection, so this is about CONSISTENCY
   * and about what a corrupt record means: an id our own code could never have minted is not a result, it is a
   * damaged row.
   */
  const usable = isOpaqueId(bound);
  if (usable) return { kind: 'lookup', connectionId: bound };
  // Present but unreadable is an integrity fact about our own record, never an invitation to substitute.
  if (bound !== undefined && bound !== null) return { kind: 'refuse', reason: 'attempt-result-unusable' };
  // `consumed` is the ONE status that asserts a result existed; the others never produced one.
  if (status === 'consumed') return { kind: 'refuse', reason: 'attempt-result-missing' };
  return null;
}

/** What the connection an attempt names actually is. `revoked` is recognised; anything else is an incident. */
function classifyPriorConnection(own: GrantConnectionDoc | null, connectionId: string): BindDecision {
  if (own === null) return { kind: 'refuse', reason: 'attempt-result-missing' };
  if (own.state === 'active') return { kind: 'already-bound', connectionId };
  if (own.state === 'revoked') return { kind: 'refuse', reason: 'attempt-result-revoked' };
  return { kind: 'refuse', reason: 'attempt-result-unusable' };
}

/**
 * The dependency lookup could not be PERFORMED. Deliberately not an empty result: an empty dependent list means
 * "nobody else is attached, deleting this role is safe", and that is the one answer this design exists to
 * prevent giving wrongly.
 */
export class GrantDependencyLookupRefused extends Error {
  constructor(grantId: unknown) {
    super(`dependency lookup refused: the grant id is not one this codebase could have produced (${typeof grantId})`);
  }
}

/** Thrown when a stored connection or grant row cannot be read as what it claims to be. */
class StoredRecordUnusable extends Error {}

class AttemptNoLongerBindable extends Error {
  constructor(readonly reason: 'attempt-not-open' | 'attempt-expired') { super(reason); }
}

/**
 * The per-org connection and its platform projection disagree. Deliberately NOT caught and smoothed over: this
 * is the state in which the cross-org dependency count is wrong, and that count decides whether we tell a
 * customer it is safe to delete a role another customer is using.
 */
export class GrantIndexOutOfSync extends Error {
  constructor(connectionId: string) { super(`grant index row missing for connection ${connectionId}`); }
}

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

/** Which index a duplicate-key error came from. A conflated answer is a wrong answer wearing a reassuring shape. */
function collidedOn(err: unknown, indexName: string): boolean {
  const message = typeof err === 'object' && err !== null ? String((err as { message?: unknown }).message ?? '') : '';
  return message.includes(indexName);
}

/**
 * A stored row is a DOCUMENT, not an instance of its declared type (review R16-03, executed): a connection with
 * `tenantId: 123` reached `decideBinding` and died on `.toLowerCase is not a function`. A crash there is not a
 * safe failure — it happens after the place write and inside the transaction — so the row is checked and an
 * unusable one is refused by name instead.
 */
function toRecord(d: GrantConnectionDoc): ConnectionRecord | null {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
  // Same rule again: this id becomes `decision.connectionId` and is written back into the attempt, so it is held
  // to the grammar this codebase mints rather than to "some string" (review R17a).
  const connectionId = isOpaqueId(d._id) ? d._id : null;
  const orgId = str(d.orgId);
  const grantId = str(d.grantId);
  const tenantId = str(d.tenantId);
  const scope = str(d.scope);
  if (!connectionId || !orgId || !grantId || !tenantId || !scope) return null;
  if (typeof d.generation !== 'number' || !Number.isFinite(d.generation)) return null;
  if (d.state !== 'active' && d.state !== 'revoked') return null;
  return { connectionId, orgId, grantId, tenantId, scope, generation: d.generation, state: d.state };
}
