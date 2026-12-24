/**
 * M5 owned-data repositories (design §2) — the routing/auth/idempotency/record layer. Three stores:
 *  - `EventSourceRegistry`  → the GLOBAL `event_sources` routing+auth directory (resolvable from the URL alone,
 *                              before any org context exists — §2 "why the routing directory is global").
 *  - `DedupeBarrier`        → the GLOBAL hash-only `event_dedupe` idempotency index (§2.1 — no plaintext ids).
 *  - `EventRecordsRepo`     → the PER-ORG `o_<orgId>_event_records` work-queue (§2.1a — tenant detail, isolated).
 *
 * The interfaces below are the narrow seams the service depends on (so it is unit-testable with fakes); the Mongo
 * implementations are thin infrastructure exercised by the GATE-C e2e (which has the replica-set test DB). M5 owns
 * THIS layer; it WRITES the VM mirror + audit ONLY through the org's published repo seams (never a raw handle, §2.2).
 */
import { ForbiddenException, Injectable } from '@nestjs/common';
import type { ClientSession, Collection, Db, Document } from 'mongodb';
import { type TenantDbProvider } from '../org/org-store';
import type { IngestAuthMode, IngestProvider } from '../../../contracts/src/m5-event-ingestion';

/**
 * The narrow GLOBAL-registry seam (codex MINOR): the two M5 GLOBAL stores (`event_sources`, `event_dedupe`) reach
 * their collections through `registryCollection()`, which REFUSES any `o_*` tenant namespace — so they honor the
 * same structural `o_*`-refusal invariant the M6 `activator_keys` / M9.1 `agent_keys` registries already use, rather
 * than the raw `tenantDbForOrgStore()` Db (which bypasses that seam). `MongoService` implements both this and
 * `TenantDbProvider`; the per-org `event_records` store legitimately keeps the raw tenant Db (it IS a tenant
 * namespace `o_<orgId>_event_records`, reached via the injection-hardened name builder).
 */
export interface RegistryDbProvider {
  registryCollection<T extends Document = Document>(name: string): Collection<T>;
}

// DI tokens for the narrow seams (TS interfaces have no runtime identity) — bound to the Mongo impls in the module.
export const EVENT_SOURCE_REGISTRY = Symbol('EVENT_SOURCE_REGISTRY');
export const DEDUPE_BARRIER = Symbol('DEDUPE_BARRIER');
export const EVENT_RECORDS_REPO = Symbol('EVENT_RECORDS_REPO');

// ── Global: the routing + auth directory ───────────────────────────────────────────────────────────────────────
export interface EventSourceDoc {
  _id: string; // = endpointId (opaque "es"+16 random bytes) — appears in the webhook URL path
  orgId: string;
  accountId: string;
  provider: IngestProvider;
  subscriptionId: string; // the cloud subscription this source's events MUST concern
  authMode: IngestAuthMode;
  ingestSecretEnc: string; // AES-256-GCM verifier material — NEVER returned by any API
  ingestSecretId: string; // key/secret version id (rotation)
  prevSecretEnc?: string | null; // previous secret during a rotation overlap window
  expectedSubscriptionName?: string | null; // the Azure event-subscription/topic this source expects
  /** Further accepted names — one endpoint receives from several Azure subscriptions (operations AND health). */
  expectedSubscriptionNames?: string[] | null;
  status: 'active' | 'disabled';
  createdAt: Date;
  lastDeliveryAt?: Date | null;
  lastValidatedAt?: Date | null;
}

export interface EventSourceRegistry {
  /** Resolve an inbound endpoint id → its source (or null). This is the ONLY map from a URL to (org, account). */
  findById(endpointId: string): Promise<EventSourceDoc | null>;
  insert(doc: EventSourceDoc): Promise<EventSourceDoc>;
  listByOrg(orgId: string): Promise<EventSourceDoc[]>;
  /** Rotate: move current → prev, set the new current secret. Returns the updated doc (or null if not found). */
  rotateSecret(orgId: string, endpointId: string, newSecretEnc: string, newSecretId: string): Promise<EventSourceDoc | null>;
  setStatus(orgId: string, endpointId: string, status: 'active' | 'disabled'): Promise<EventSourceDoc | null>;
  markDelivery(endpointId: string, at: Date): Promise<void>;
  markValidated(endpointId: string, at: Date): Promise<void>;
}

// ── Global: the hash-only idempotency barrier ───────────────────────────────────────────────────────────────────
export type DedupeOutcome = 'pending' | 'applied' | 'superseded' | 'rejected';
export interface DedupeDoc {
  _id: string; // = sha256(endpointId:providerEventId) — the unique cross-process barrier
  orgId: string; // the OWNING org — a LOCATOR only (find the durable record on recovery), never an authorizer (§2.1)
  outcome: DedupeOutcome;
  attempts: number;
  updatedAt: Date;
}
export type DedupeInsertResult = 'inserted' | 'duplicate-terminal' | 'duplicate-pending';
export interface DedupeBarrier {
  /**
   * Try to claim the FIRST decision for a hash. Returns:
   *  - 'inserted'           → this process owns it (a fresh pending row was written),
   *  - 'duplicate-terminal' → a prior row exists and is terminal (applied|superseded|rejected) → true no-op,
   *  - 'duplicate-pending'  → a prior row exists but is still pending (crash case) → re-enqueue, do NOT drop.
   */
  claim(dedupeKey: string, orgId: string): Promise<DedupeInsertResult>;
  setOutcome(dedupeKey: string, outcome: DedupeOutcome): Promise<void>;
}

// ── Per-org: the durable work-queue record ──────────────────────────────────────────────────────────────────────
export type RecordState = 'pending' | 'processing' | 'applied' | 'superseded' | 'rejected';
export interface EventRecordDoc {
  _id: string; // = recordId (endpointId:providerEventId) — unique WITHIN the org collection
  orgId: string;
  endpointId: string;
  accountId: string;
  providerEventId: string;
  normalized: Record<string, unknown>; // the DURABLE work item (codex R2-B1) — the normalized provider fields
  vmAzureId?: string;
  kind?: string;
  occurredAt?: Date | null;
  receivedAt: Date;
  processedAt?: Date | null;
  attempts: number;
  state: RecordState;
  /**
   * The outcome this record's owner COMMITTED to, recorded before its consequences were applied (L04).
   *
   * The decision and its consequences cannot be one atomic write — the consequences touch other collections — so
   * they are two, and this field is what makes the pair safe. The first write fixes the DECISION under the
   * ownership fence, which is what stops a losing worker changing it. The record stays non-terminal until the
   * consequences land, which is what stops them being lost: a crash or an exception between the two leaves a
   * drainable record whose decision is already settled, so a later pass re-applies the consequences (they are
   * idempotent by construction — the eviction stamp carries `occurredAt`, the audit row a deterministic id) and
   * never re-decides.
   *
   * An earlier version of this fix committed the record TERMINAL first. That closed the losing-worker race and
   * opened a worse hole: a redelivery of a terminal record is deduped and the drain excludes terminal records, so
   * an audit row lost in that window was lost permanently.
   */
  decidedState?: RecordState | null;
  decidedAt?: Date | null;
  confirmedByApi: boolean;
  /** Durable capture obligation created with the normalized ACK work item; not an applied lifecycle fact. */
  stopCapturePending?: boolean;
  stopCapture?: { version: 1; sourceDigest: string; evidenceIds: string[]; limitations: string[]; recordedAt: Date };
  stopCaptureFence?: number;
  correlationId: string;
  rejectReason?: string | null;
  // Drain-worker lease (design §2.1a — codex R2-B1). The mocked build drains INLINE (the FSM is idempotent, so an
  // inline drain or a future worker drain is equivalent), but the lease fields are part of the durable schema so the
  // out-of-process drain worker is a mechanical add: a worker CAS-claims a pending/expired record by stamping
  // `leaseOwner`/`leaseExpiresAt`, and an expired lease on a non-terminal record is reclaimable (crash recovery).
  leaseOwner?: string | null;
  /**
   * Set when a record cannot be drained because a CAPABILITY IS NOT BUILT — today, the AWS reconcile-against-API
   * confirmer, which is GATE-D and unwired (finding L01, 2026-09-10).
   *
   * It exists because "this failed and we retried" and "this cannot be processed yet" are different states that
   * were sharing one retry budget. `mt-events.service` already documented the right rule — an AWS record is NOT
   * parked at a cap, because there is no AWS backstop and parking sets the global dedupe terminal, so a genuine
   * redelivery becomes a dropped duplicate. The drain worker's generic `attempts >= MAX` park then overrode it: a
   * new consumer breaking a rule the service already had.
   *
   * Carrying the reason on the ROW rather than inferring it from the provider is deliberate. The claim decision
   * stays a pure function of the record, and the day the confirmer lands, the records waiting for it are findable
   * by this field instead of by re-deriving which provider was unsupported when.
   */
  awaitingCapability?: string | null;
  leaseExpiresAt?: Date | null;
}

export interface EventRecordsRepo {
  /** Insert the durable per-org record (the ack barrier's tenant half). Idempotent on the recordId. */
  insert(orgId: string, doc: EventRecordDoc): Promise<void>;
  get(orgId: string, recordId: string): Promise<EventRecordDoc | null>;
  /**
   * Move a record to a terminal/processing state with the resolved kind/reason (the FSM transition), FENCED by the
   * ownership the caller took it under. Returns whether the write applied — false means a newer owner has the
   * record and this caller's decision is stale, so its side effects must not follow.
   */
  setState(
    orgId: string, recordId: string, patch: Partial<EventRecordDoc>,
    fence?: { leaseOwner: string | null | undefined; undecided?: true },
  ): Promise<boolean>;
  /** The pending/expired records this org's drain worker should process (work-queue lease source). */
  listPending(orgId: string, limit: number): Promise<EventRecordDoc[]>;
  /** How many records are held back by an unbuilt capability (excluded from `listPending`). */
  countAwaitingCapability(orgId: string): Promise<number>;
  /**
   * CAS-claim ONE record for draining. Returns the claimed document, or null when another worker won the race.
   *
   * THIS IS THE WHOLE SAFETY ARGUMENT for running a drain worker beside the inline path, so it is a repository
   * operation rather than a read-then-write in the worker: the filter demands the record still be non-terminal AND
   * still unheld-or-expired at the instant of the write, so of two workers that both DECIDED to claim, exactly one
   * matches. The loser sees the winner's `leaseOwner` and future `leaseExpiresAt` and matches nothing.
   */
  claimForDrain(
    orgId: string, recordId: string, owner: string, now: Date, leaseExpiresAt: Date, countsAsAttempt: boolean,
  ): Promise<EventRecordDoc | null>;
  /**
   * Give a claimed record back — ONLY if this owner still holds it (an expired-lease reclaim may have taken it).
   * Stamps `leaseExpiresAt` with the RELEASE time, which is what the worker's idle window then measures from, so a
   * record just attempted is not re-attempted on the very next tick.
   */
  releaseDrainLease(orgId: string, recordId: string, owner: string, releasedAt: Date): Promise<void>;
}

// ── A small injection-hardened per-org collection-name helper (mirrors org-store's tenantCollectionName safety) ──
const SAFE_ORG_ID = /^[a-z0-9]+$/i;
/**
 * Build `o_<orgId>_event_records` with the SAME injection hardening as org-store's `tenantCollectionName` (§5.1 / T6):
 * a bad org id can never inject a path-like name or address another org's namespace. Used because `event_records` is
 * an M5-owned collection reached via the OrgStore Db provider; the integration stage may instead add `event_records`
 * to `TENANT_COLLECTIONS` and route through `TenantRepo` — both are equivalent isolation (see the build report).
 */
export function eventRecordsCollectionName(orgId: string): string {
  if (!orgId || !SAFE_ORG_ID.test(orgId)) {
    throw new ForbiddenException('refusing to build an event_records collection name from an unsafe org id');
  }
  const name = `o_${orgId}_event_records`;
  if (name.length > 200) throw new ForbiddenException('event_records collection name too long');
  return name;
}

// ── Mongo implementations (thin infra; the seams above are what the service + unit tests depend on) ──────────────

@Injectable()
export class MongoEventSourceRegistry implements EventSourceRegistry {
  constructor(private readonly mongo: RegistryDbProvider) {}
  private coll(): Collection<EventSourceDoc> {
    // GLOBAL registry → through the `o_*`-refusing registry seam (codex MINOR), never the raw tenant Db.
    return this.mongo.registryCollection<EventSourceDoc>('event_sources');
  }
  findById(endpointId: string): Promise<EventSourceDoc | null> {
    return this.coll().findOne({ _id: endpointId } as never) as Promise<EventSourceDoc | null>;
  }
  /** Accepted queued deliveries survive disable/secret rotation; immutable routing must still agree. */
  async fenceStopCapture(source: EventSourceDoc, session: ClientSession): Promise<boolean> {
    const result = await this.coll().updateOne({ _id: source._id, orgId: source.orgId, accountId: source.accountId,
      provider: source.provider, subscriptionId: source.subscriptionId } as never,
    { $inc: { stopCaptureFence: 1 } } as never, { session });
    return result.matchedCount === 1;
  }
  async insert(doc: EventSourceDoc): Promise<EventSourceDoc> {
    await this.coll().insertOne(doc as never);
    return doc;
  }
  listByOrg(orgId: string): Promise<EventSourceDoc[]> {
    return this.coll().find({ orgId } as never).toArray() as Promise<EventSourceDoc[]>;
  }
  async rotateSecret(orgId: string, endpointId: string, newSecretEnc: string, newSecretId: string): Promise<EventSourceDoc | null> {
    const cur = await this.coll().findOne({ _id: endpointId, orgId } as never);
    if (!cur) return null;
    await this.coll().updateOne(
      { _id: endpointId, orgId } as never,
      { $set: { prevSecretEnc: cur.ingestSecretEnc, ingestSecretEnc: newSecretEnc, ingestSecretId: newSecretId } } as never,
    );
    return this.coll().findOne({ _id: endpointId, orgId } as never) as Promise<EventSourceDoc | null>;
  }
  async setStatus(orgId: string, endpointId: string, status: 'active' | 'disabled'): Promise<EventSourceDoc | null> {
    const r = await this.coll().updateOne({ _id: endpointId, orgId } as never, { $set: { status } } as never);
    if (r.matchedCount !== 1) return null;
    return this.coll().findOne({ _id: endpointId, orgId } as never) as Promise<EventSourceDoc | null>;
  }
  async markDelivery(endpointId: string, at: Date): Promise<void> {
    await this.coll().updateOne({ _id: endpointId } as never, { $set: { lastDeliveryAt: at } } as never);
  }
  async markValidated(endpointId: string, at: Date): Promise<void> {
    await this.coll().updateOne({ _id: endpointId } as never, { $set: { lastValidatedAt: at } } as never);
  }
}

@Injectable()
export class MongoDedupeBarrier implements DedupeBarrier {
  constructor(private readonly mongo: RegistryDbProvider) {}
  private coll(): Collection<DedupeDoc> {
    // GLOBAL hash-only barrier → through the `o_*`-refusing registry seam (codex MINOR), never the raw tenant Db.
    return this.mongo.registryCollection<DedupeDoc>('event_dedupe');
  }
  async claim(dedupeKey: string, orgId: string): Promise<DedupeInsertResult> {
    try {
      await this.coll().insertOne({ _id: dedupeKey, orgId, outcome: 'pending', attempts: 0, updatedAt: new Date() } as never);
      return 'inserted';
    } catch (err) {
      // E11000 duplicate key → a prior row exists; terminal = true no-op, pending = re-enqueue (codex B2)
      if ((err as { code?: number }).code !== 11000) throw err;
      const prior = await this.coll().findOne({ _id: dedupeKey } as never);
      const terminal = prior?.outcome === 'applied' || prior?.outcome === 'superseded' || prior?.outcome === 'rejected';
      return terminal ? 'duplicate-terminal' : 'duplicate-pending';
    }
  }
  async setOutcome(dedupeKey: string, outcome: DedupeOutcome): Promise<void> {
    await this.coll().updateOne(
      { _id: dedupeKey } as never,
      { $set: { outcome, updatedAt: new Date() }, $inc: { attempts: 1 } } as never,
    );
  }
}

@Injectable()
export class MongoEventRecordsRepo implements EventRecordsRepo {
  // Injected with the same TenantDbProvider (MongoService) the OrgStore uses — the per-org Db, but with M5's own
  // injection-hardened collection name (`event_records` is an M5-owned collection; see the helper note above).
  constructor(private readonly mongo: TenantDbProvider) {}
  private coll(orgId: string): Collection<EventRecordDoc> {
    return (this.mongo.tenantDbForOrgStore() as Db).collection<EventRecordDoc>(eventRecordsCollectionName(orgId));
  }
  async insert(orgId: string, doc: EventRecordDoc): Promise<void> {
    // idempotent on the recordId — a redelivery never duplicates the durable record
    await this.coll(orgId).updateOne(
      { _id: doc._id } as never,
      { $setOnInsert: { ...doc, orgId } as never },
      { upsert: true },
    );
  }
  get(orgId: string, recordId: string): Promise<EventRecordDoc | null> {
    return this.coll(orgId).findOne({ _id: recordId } as never) as Promise<EventRecordDoc | null>;
  }
  /** Bounded retention prerequisite; only this tenant's authenticated capture obligations. */
  async hasPendingStopCapture(orgId: string, accountId: string, resourceId: string, session: ClientSession): Promise<boolean> {
    const escaped = resourceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const row = await this.coll(orgId).findOne({ orgId, accountId, stopCapturePending: true,
      vmAzureId: { $regex: `^${escaped}$`, $options: 'i' } }, { session });
    return row !== null;
  }
  /** Activation reads stay behind the same tenant-namespacing seam as capture and drain. */
  async hasAnyStopCapturePending(orgId: string): Promise<boolean> {
    return await this.coll(orgId).findOne({ stopCapturePending: true }, { maxTimeMS: 5000 }) !== null;
  }
  async hasLegacyAzureStopWork(orgId: string): Promise<boolean> {
    return await this.coll(orgId).findOne({ state: { $in: ['pending', 'processing'] }, $or: [
      { 'normalized.provider': 'azure' }, { vmAzureId: { $regex: '^/subscriptions/', $options: 'i' } },
    ], $and: [{ $or: [
      { stopCapturePending: { $ne: true }, 'stopCapture.version': { $ne: 1 } },
      { stopCapturePending: true, decidedState: { $in: ['applied', 'superseded', 'rejected'] } },
    ] }] } as never, { maxTimeMS: 5000 }) !== null;
  }

  /** A real record write, serialized with takeover/terminal writes in the capture transaction. */
  async fenceStopCapture(record: EventRecordDoc, session: ClientSession): Promise<EventRecordDoc | null> {
    return this.coll(record.orgId).findOneAndUpdate({ _id: record._id, orgId: record.orgId,
      endpointId: record.endpointId, accountId: record.accountId, providerEventId: record.providerEventId,
      state: { $in: ['pending', 'processing'] }, leaseOwner: record.leaseOwner ?? null,
      ...(record.leaseOwner ? { $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] } } : {}),
    } as never, { $inc: { stopCaptureFence: 1 } }, { session, returnDocument: 'after' }) as Promise<EventRecordDoc | null>;
  }
  async recordStopCapture(orgId: string, recordId: string, receipt: NonNullable<EventRecordDoc['stopCapture']>, session: ClientSession): Promise<void> {
    const result = await this.coll(orgId).updateOne({ _id: recordId, orgId } as never,
      [{ $set: { stopCapture: { $literal: receipt }, stopCapturePending: false } },
        { $set: { 'stopCapture.recordedAt': '$$NOW' } }], { session });
    if (result.matchedCount !== 1) throw new Error('Capture work item disappeared');
  }
  /**
   * Write a record's state, FENCED by the ownership the caller took it under (finding L04, 2026-09-10).
   *
   * Claiming and writing are DIFFERENT guarantees, and this method used to provide only the first. `claimForDrain`
   * decides who takes the work; nothing then stopped a worker whose lease had since EXPIRED from writing a terminal
   * decision over the one its successor had already reached. A record could go `superseded` and then back to
   * `applied`, written by an owner that no longer held it.
   *
   * The fence is the `leaseOwner` the record CARRIED when this path took it, which is why it needs no new argument
   * threaded through the drain: the claimed record already has it. It covers both paths with one protocol — the
   * inline ingest path reads a record with no lease, so its fence is `null`, and if a worker has claimed the record
   * since, that fence no longer matches and the inline write is refused. Exactly the same rule, no special case.
   *
   * Returns whether the write APPLIED. A caller that loses the fence must not carry on to its side effects.
   *
   * The fence asserts TWO things, and both are needed: this path still holds the record, and the record is still
   * open. Ownership alone is not enough — a released lease is `null` again, which is the same value an inline
   * path fences on.
   */
  async setState(
    orgId: string, recordId: string, patch: Partial<EventRecordDoc>,
    fence?: { leaseOwner: string | null | undefined; undecided?: true },
  ): Promise<boolean> {
    const filter: Record<string, unknown> = { _id: recordId };
    /**
     * A DECISION MAY BE TAKEN ONCE — `undecided` is what makes that true rather than merely intended (L04, r2).
     *
     * Ownership was not sufficient on its own. An inline drain and the worker can end up holding the SAME lease
     * identity — the inline path loads the durable record after the worker has claimed it — and both would then
     * pass an ownership-only fence and each write its own decision, the second silently replacing the first
     * along with the consequences already applied for it.
     *
     * `null` matches an ABSENT field as well as an explicit null, so a record that has never been decided
     * matches and one that has does not. The CLOSE write deliberately does NOT ask for this: by then a decision
     * exists and is being honoured, which is the opposite case.
     */
    if (fence?.undecided) filter.decidedState = null;
    if (fence) {
      // `null` matches both an explicit null and an ABSENT field, so a row written before leases existed fences
      // correctly as unheld rather than matching nothing.
      filter.leaseOwner = fence.leaseOwner ?? null;
      /**
       * AND STILL OPEN — the half the first version of this fence was missing, and the hole was exactly where a
       * lease is GIVEN BACK. `releaseDrainLease` sets `leaseOwner` to null, so after a worker finished a record
       * and released it, an inline request that had read the record while it was unheld still fenced on `null`
       * and matched again: a record went `applied` and then back to `superseded`, written by a caller whose
       * decision had already been superseded. Ownership answers WHO; it cannot answer whether the question is
       * still open. A record that has reached a terminal state is nobody's to re-decide.
       */
      filter.state = { $in: ['pending', 'processing'] };
    }
    const r = await this.coll(orgId).updateOne(filter as never, { $set: patch as never });
    return r.matchedCount === 1;
  }

  /*
   * `stillHeldBy` USED TO LIVE HERE and was deleted with the pattern it served (L04, 2026-09-10).
   *
   * It answered "does this owner still hold the record?" and was asked immediately before side effects that no
   * database write could fence. That is check-then-act: it narrows a window without closing it, because the lease
   * can lapse between the read and the effect — and the review found exactly that, a worker whose terminal write
   * was refused having already stamped an eviction and written an audit row.
   *
   * The fix made the terminal write itself the claim and moved the side effects inside it, so nothing needs
   * asking beforehand. The method is recorded as removed rather than silently dropped because its presence would
   * invite the pattern back: the next reader with an unfenceable side effect would find a ready-made way to
   * "check first", which is the thing that did not work.
   */
  async listPending(orgId: string, limit: number): Promise<EventRecordDoc[]> {
    // The drain worker runs this once per org per tick, so it is the one read here that must not be a collection
    // scan. `event_records` shipped with NO index at all (measured 2026-09-08) — which cost nothing while nothing
    // queried it, and would have turned the new backstop into a per-tick scan of every tenant's queue.
    await this.ensureDrainIndex(orgId);
    return this.coll(orgId)
      .find({
        state: { $in: ['pending', 'processing'] },
        /**
         * Records waiting on an UNBUILT capability are excluded here rather than skipped later, because the batch
         * is bounded and taken oldest-first: a run of them at the head fills every batch and the drainable records
         * behind them are never even looked at (independent review, 2026-09-10). The drain then reports a healthy
         * pass while a queue quietly stops moving — the exact failure this worker was built to end.
         *
         * They are not lost by being excluded: nothing could drain them anyway, which is what the flag means. The
         * count is reported separately (`awaitingCapability` on the pass) so they stay VISIBLE rather than merely
         * absent — an invisible backlog is how the first one went unnoticed.
         *
         * `null` matches an absent field as well as an explicit null, so ordinary records — which never carry the
         * flag — all match.
         */
        awaitingCapability: null,
      } as never)
      .sort({ receivedAt: 1 } as never) // oldest first — the record that has waited longest is drained first
      .limit(limit)
      .toArray() as Promise<EventRecordDoc[]>;
  }

  /** How many records are held back by an unbuilt capability — reported so the backlog cannot be invisible. */
  async countAwaitingCapability(orgId: string): Promise<number> {
    return this.coll(orgId).countDocuments({
      state: { $in: ['pending', 'processing'] },
      awaitingCapability: { $ne: null },
    } as never);
  }

  async claimForDrain(
    orgId: string, recordId: string, owner: string, now: Date, leaseExpiresAt: Date, countsAsAttempt: boolean,
  ): Promise<EventRecordDoc | null> {
    /**
     * The CAS. Every condition here is load-bearing:
     *  - `state` non-terminal      → a record another path just finished is never re-opened;
     *  - unheld OR expired lease   → of two workers that both decided to claim, exactly one write matches, because
     *                                the winner leaves `leaseOwner` set and `leaseExpiresAt` in the future.
     * `state: 'processing'` is set on the claim so the record's own row says a drainer has it; `listPending`
     * already selects `processing`, so a worker that dies still leaves the record visible to the next tick.
     */
    const filter = {
      _id: recordId,
      state: { $in: ['pending', 'processing'] },
      $or: [{ leaseOwner: null }, { leaseExpiresAt: { $lte: now } }],
    };
    const update: Record<string, unknown> = { $set: { leaseOwner: owner, leaseExpiresAt, state: 'processing' } };
    // Charged ONLY for reclaiming a dead drain's record (see event-drain-claim.ts) — an ordinary hold is charged by
    // drainRecord itself, and charging both would halve the retry budget for worker-drained records.
    if (countsAsAttempt) update.$inc = { attempts: 1 };
    const claimed = await this.coll(orgId).findOneAndUpdate(filter as never, update as never, { returnDocument: 'after' });
    return (claimed ?? null) as EventRecordDoc | null;
  }

  async releaseDrainLease(orgId: string, recordId: string, owner: string, releasedAt: Date): Promise<void> {
    // `leaseOwner: owner` is the guard: if an expired-lease reclaim already took this record, the release must not
    // clear the NEW owner's lease out from under it.
    await this.coll(orgId).updateOne(
      { _id: recordId, leaseOwner: owner } as never,
      { $set: { leaseOwner: null, leaseExpiresAt: releasedAt } } as never,
    );
  }

  /**
   * Create the drain query's index once per org per process. Memoized on success only, so a failure leaves the next
   * attempt free to retry; a failure SERVES UNINDEXED rather than failing the tick, because a missing index makes
   * the backstop slow and a thrown ensure makes it absent — and absent is the defect F03 already was.
   */
  private static readonly DRAIN_MEMO_MAX = 512; // org ids remembered; see the u6 accumulation inventory
  private readonly drainIndexed = new Set<string>();
  private async ensureDrainIndex(orgId: string): Promise<void> {
    if (this.drainIndexed.has(orgId)) return;
    try {
      await this.coll(orgId).createIndex({ state: 1, receivedAt: 1 });
      // Capped, cleared wholesale on overflow — the same shape the delivery log's memo uses, and safe for the same
      // reason: losing an entry costs one redundant idempotent `createIndex`, never correctness.
      if (this.drainIndexed.size >= MongoEventRecordsRepo.DRAIN_MEMO_MAX) this.drainIndexed.clear();
      this.drainIndexed.add(orgId);
    } catch {
      // Deliberately quiet per call: the worker logs its own pass outcome, and a per-tick warning for a permission
      // the deployment has not granted would be one log line per org per minute forever.
    }
  }
}
