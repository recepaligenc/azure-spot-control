import { Injectable, Logger } from '@nestjs/common';
import type { OrgContext } from '../org/org.service';
import { OrgStore, type TenantCollection } from '../org/org-store';
import { MongoService } from '../mongo/mongo.service';
import { coerceCorrelationId, describeMalformedId, isCorrelationId, type IngestDeliveryDoc } from './ingest-delivery-log';
import { envNumber } from '../common/env-number';

/**
 * Where a delivery-log row is STORED — the routing this deliberately kept out of the pure module.
 *
 * TWO SINKS, and the split is forced by a fact rather than chosen for tidiness: a delivery is authenticated by the
 * endpoint id in its URL, so a delivery to an id we do not recognise has NO TENANT. There is no org whose collection
 * it could go in, and inventing one — attaching it to the org that "probably" owns a similar id, or dropping it into
 * whichever org happens to be in context — would put a stranger's traffic inside a customer's data. So:
 *
 *   resolved   → `o_<orgId>_ingest_deliveries`   (physically isolated, like every tenant collection)
 *   unresolved → `ingest_deliveries_unmatched`   (platform-level, PLATFORM-ADMIN ONLY, never tenant-readable)
 *
 * The unmatched sink is a SHARED collection with no `orgId` — deliberately, and it is exempt from the shared-
 * collection org-filter gate for the same reason `orgs` is: rows there belong to no org, so an `orgId` filter on it
 * would be meaningless rather than protective. What protects it is that nothing tenant-facing reads it at all.
 *
 * RETENTION IS BOUNDED BY CONSTRUCTION. This log grows with inbound traffic, including traffic an attacker chooses
 * to send, so an unbounded log is a disk-exhaustion vector that a stranger controls (§5.1). A TTL index expires rows
 * rather than relying on a prune job that might never be wired.
 */

/** How long a delivery row is kept. Long enough to debug "it stopped working last week", short enough to stay bounded. */
export const DELIVERY_LOG_TTL_DAYS = envNumber('INGEST_DELIVERY_LOG_TTL_DAYS', 30, { integer: true, max: 24_855 }) /* × 86400 must fit Mongo's 32-bit expireAfterSeconds */;

/**
 * A paging argument the caller got wrong — TYPED, so a boundary can map it to a 400 without matching on a message.
 *
 * The repository defends its contract against EVERY caller, not only the one route that exists today; a generic
 * `Error` from here would surface as a 500 for the next caller, which is the wrong answer to malformed input
 * (review, 2026-08-31). The route validates first, so this is belt-and-braces — but the braces are what hold if
 * the two layers ever drift, and the whole reason the repository validates at all is that they might.
 */
export class InvalidPagingError extends Error {
  constructor(message: string) { super(message); this.name = 'InvalidPagingError'; }
}

/**
 * How long one delivery-log page may spend in the database.
 *
 * It exists for the DEGRADED case: when index creation has failed the query runs on whatever plan is available,
 * and a `limit` bounds only the rows handed back, never the documents examined or sorted.
 */
export const LIST_MAX_TIME_MS = 5_000;

/** The platform-level sink for deliveries that never resolved to a tenant. */
export const UNMATCHED_COLLECTION = 'ingest_deliveries_unmatched';

/**
 * Deliberately NOT an `OrgScopedRepo`.
 *
 * That base class requires every document to carry a non-optional `orgId`, which is exactly right for data that
 * always belongs to a tenant — and exactly wrong here: an unmatched delivery HAS no tenant, and forcing one on it
 * would mean either inventing an owner or dropping the row. Rather than bend the type to fit, this repo reaches the
 * tenant namespace through the SAME validated `OrgStore.for()` choke point the base class uses, so the org-id
 * validation and the physical-isolation guarantee are unchanged.
 */
@Injectable()
export class IngestDeliveryRepo {
  private readonly collectionName: TenantCollection = 'ingest_deliveries';

  /**
   * A BOUNDED memo of which namespaces already have their indexes, so index creation costs one round-trip per org
   * per process instead of one per delivery.
   *
   * It is capped rather than left to grow with the tenant count — an unbounded per-org accumulator is a slow leak
   * whose size is set by how successful the product is, which is the worst possible growth condition. On overflow
   * the memo is simply dropped: `createIndex` is idempotent, so the only cost of forgetting is one redundant call,
   * and correctness never depends on the memo being complete.
   */
  private static readonly MEMO_MAX = 512;
  private indexed = new Set<string>();

  private memoize(key: string): void {
    if (this.indexed.size >= IngestDeliveryRepo.MEMO_MAX) this.indexed.clear();
    this.indexed.add(key);
  }

  /**
   * ONE attempt in flight per namespace, and a BACKOFF after a failure (review, 2026-08-31, round 3).
   *
   * Best-effort index creation on the read path fixed one fault and opened another: against a `createIndex` that
   * keeps failing — a missing grant, a conflicting definition — every read paid a round-trip, and concurrent
   * reads all paid it at once, each logging. That is a retry storm aimed at the database that is already unwell.
   * The in-flight promise collapses the concurrent case; `nextRetryAt` bounds the sequential one.
   */
  private static readonly INDEX_RETRY_MS = 60_000;
  private static readonly INDEX_RETRY_MAX_MS = 15 * 60_000;
  private static readonly INDEX_RETRY_JITTER = 0.5; // ±50% — see `jittered`

  /**
   * TWO SEPARATE CONTROLS, because the first design conflated them and coupled tenants (review, round 6).
   *
   * It had ONE shared cooldown set by any failure. That is only correct if every failure is process-wide, and
   * they are not: an `IndexOptionsConflict` belongs to ONE tenant's collection, and letting it suppress everyone
   * else's index creation degrades healthy tenants for up to the full ceiling. Worse, one tenant's success reset
   * the shared escalation, so a genuinely persistent failure beside a healthy neighbour never escalated at all —
   * the behaviour depended on request ordering.
   *
   * So failure state is PER-COLLECTION, and what bounds pathological CARDINALITY is a rate limit on attempts,
   * which shares finite capacity without sharing failure history. The two answer different questions: "has this
   * collection been failing?" and "how much index-creation work may this process do at all?"
   */
  private backoff = new Map<string, { at: number; failures: number }>();

  /**
   * The index-ensure attempts running RIGHT NOW — one per namespace, deleted in a `finally`.
   *
   * Its size is bounded by the TOKEN BUCKET, not by how many orgs are calling: the token is taken BEFORE an entry
   * is created, so a denied org returns without allocating anything. A burst of 100k distinct ids therefore adds
   * at most the burst size to this map, not 100k promises (review, round 7).
   */
  private inFlight = new Map<string, Promise<void>>();

  /**
   * A token bucket over index-creation ATTEMPTS ON THE READ PATH — burst, then one per second, process-wide.
   *
   * WHAT IT DOES NOT GATE, which is what makes the small budget safe: the WRITE path ensures indexes directly and
   * takes no token. A tenant's indexes are therefore built on its FIRST DELIVERY — the moment the collection
   * comes into existence — so an onboarding wave of two hundred tenants is not competing for these tokens at all
   * (review, round 7, asking whether onboarding starves). The read path's ensure is a BACKSTOP for the one case
   * the write path cannot cover: a tenant holding old rows that has received no delivery since deploy.
   *
   * THE CONTRACT, stated at its real strength rather than a comfortable one: the read-path ensure is BEST
   * EFFORT, and eventual index creation is NOT guaranteed until a delivery occurs. There is no queue and no
   * reservation, so a denied read does not hold a place in a line — under sustained contention an idle tenant
   * could stay unindexed indefinitely. An earlier version of this paragraph said "a little longer", which is
   * true of the ordinary case and quietly false of the one worth writing down (review, round 8).
   *
   * That is acceptable because the fallback is a slower read rather than a failed one, and because any delivery
   * to that tenant ends it. It is made DETECTABLE rather than merely documented by the counters below — a
   * best-effort behaviour nobody can observe is indistinguishable from a broken one.
   *
   * Each process has its own budget, and a restart restores the burst.
   */
  private static readonly INDEX_ATTEMPT_BURST = 32;
  private static readonly INDEX_ATTEMPT_REFILL_MS = 1_000;
  private attemptTokens = IngestDeliveryRepo.INDEX_ATTEMPT_BURST;
  private tokensRefilledAt = performance.now();

  /**
   * Process-wide counters for the backstop, with NO tenant labels — deliberately low cardinality, because a
   * per-tenant counter is the same unbounded-by-customer-count accumulator the gate beside this file exists to
   * catch. They do not repair starvation; they make it visible, which is the difference between a documented
   * best-effort behaviour and an invisible one (review, round 8).
   */
  private ensureStats = { admitted: 0, denied: 0, succeeded: 0, failed: 0 };

  /** A snapshot of the read-path index-ensure counters, for a health or diagnostic surface. */
  indexEnsureStats(): { admitted: number; denied: number; succeeded: number; failed: number } {
    return { ...this.ensureStats };
  }

  private readonly logger = new Logger(IngestDeliveryRepo.name);

  constructor(private readonly orgStore: OrgStore, private readonly mongo: MongoService) {}

  /**
   * Record one delivery. Routes by whether it resolved to a tenant.
   *
   * NEVER THROWS. A logging failure must not turn a delivery Azure would otherwise consider accepted into a 500 that
   * makes Event Grid retry — that would let a broken log manufacture duplicate events, which is a far worse fault
   * than a missing log line. The failure is reported through the caller's logger instead of being swallowed (§3.7).
   */
  async record(doc: IngestDeliveryDoc): Promise<void> {
    /**
     * `_id` IS THE CURSOR, so it is NORMALISED here rather than persisted malformed and complained about.
     *
     * The first version of this check logged and wrote the row anyway, on the reading that only a tie boundary
     * degraded. That reading was too kind: a malformed id landing as the LAST row of a page makes the caller's
     * next cursor invalid, and pagination STOPS — the whole log becomes unreadable past that point, not one row
     * (review, 2026-08-31, round 3). Nothing is lost by normalising: the id is a digest of the original, so a
     * retried STRING id still lands on the same row and `record()`'s idempotency is unchanged, and a bounded
     * rendering of the original is kept beside it. A non-string id has no derivable identity and takes a fresh
     * one — see `coerceCorrelationId` for why a duplicate row beats merging two deliveries into one.
     */
    const rawId: unknown = doc._id;
    if (!isCorrelationId(rawId)) {
      this.logger.error(`delivery id was not a correlation id (${typeof rawId}); stored under a derived id`);
      doc = { ...doc, _id: coerceCorrelationId(rawId), malformedSourceId: describeMalformedId(rawId) } as IngestDeliveryDoc;
    }
    if (doc.orgId) {
      await this.ensureTenantIndexes(doc.orgId);
      await this.orgStore.for(doc.orgId).collection<IngestDeliveryDoc>(this.collectionName)
        .updateOne({ _id: doc._id } as never, { $setOnInsert: doc } as never, { upsert: true });
      return;
    }
    await this.ensureUnmatchedIndexes();
    await this.mongo.registryCollection<IngestDeliveryDoc>(UNMATCHED_COLLECTION)
      .updateOne({ _id: doc._id } as never, { $setOnInsert: doc } as never, { upsert: true });
  }

  /**
   * The tenant's own deliveries, newest first — optionally NARROWED to one source, and pageable.
   *
   * `orgId` is carried by the COLLECTION NAME here (physical isolation), so this cannot read another org's rows even
   * if the filter were wrong — the stronger of the two isolation mechanisms (§X0b).
   *
   * WHY THE FILTER EXISTS (2026-08-31). This returned the newest 50 across the whole org and nothing else, so a
   * screen offering "deliveries for this source" had to filter what it was given — and for a quiet source whose
   * rows had fallen off the end of those 50, that produces a confident "nothing arrived" when things did arrive.
   * A design review caught the promise before it was built; this makes the promise keepable.
   *
   * WHAT THIS VIEW COVERS, stated as `scope` rather than implied. Every row here is TENANT-ATTRIBUTED: a delivery
   * that matched no source at all is stored in the platform's own unmatched collection and can never appear in a
   * tenant's log, filtered or not. That is deliberate and it is not a gap to close — such a row has no defensible
   * tenant owner, and handing it to one would mean showing a tenant traffic aimed at somebody else. Surfacing them
   * is a platform-admin capability, not this one.
   *
   * An earlier version reported `excludesUnattributed`, which was an honesty label that was not accurate: it meant
   * "a source filter was applied", and it said `false` on the org-wide read although genuinely unmatched rows are
   * absent there too. `scope` says what the view IS; `sourceFiltered` says whether it was narrowed.
   *
   * A CURSOR IS ONLY MEANINGFUL WITH THE FILTER THAT PRODUCED IT. Nothing binds `endpointId` into the cursor, so
   * continuing one page's cursor under a different `endpointId` is not a traversal of anything — it is a new
   * query starting at an arbitrary point. That is defined as invalid rather than defended against, because
   * making the cursor opaque to enforce it would cost every caller readability for a mistake no caller has.
   *
   * NO SNAPSHOT, and the first version of this paragraph over-claimed. Paging walks live data, so a traversal can
   * miss rows two ways: one inserted above a boundary already issued, and one EXPIRED BY THE TTL INDEX between
   * pages. Rows are never mutated, so nothing is repeated and nothing changes under the reader — but "nothing is
   * dropped" was false the moment retention was bounded, which is the same page of this file.
   */
  async listForOrg(
    ctx: OrgContext,
    opts: { limit?: number; endpointId?: string; before?: Date; beforeId?: string } = {},
  ): Promise<{
    rows: IngestDeliveryDoc[];
    /** More rows exist — continue with the LAST row's `receivedAt` AND `_id`, together. */
    hasMore: boolean;
    /** What this view covers. Only ever tenant-attributed: unmatched traffic belongs to the platform, not a tenant. */
    scope: 'tenant-attributed';
    /** Whether the rows were narrowed to one source. */
    sourceFiltered: boolean;
  }> {
    /**
     * A BAD LIMIT IS REFUSED, not quietly turned into a good one — the SAME defect class as the malformed
     * `endpointId` that used to drop its filter (review, 2026-08-31). `Math.floor(x) || 50` read a caller's `0`
     * as "unspecified" and answered with 50, and a `NaN` the same way; a fraction was floored in silence.
     *
     * The upper CLAMP is different and is kept deliberately: a page size above the maximum is a request the
     * server may honour partially, and it is documented here as the contract rather than left to be discovered.
     */
    const requested = opts.limit ?? 50;
    if (!Number.isInteger(requested) || requested < 1) {
      throw new InvalidPagingError(`limit must be a whole number of at least 1, got ${String(opts.limit)}`);
    }
    const capped = Math.min(200, requested);
    const filter: Record<string, unknown> = { orgId: ctx.orgId };
    /**
     * A MALFORMED SOURCE ID THROWS — it does not quietly drop the filter (review, 2026-08-31).
     *
     * The first version skipped an out-of-grammar id and called that "matches nothing" in its own comment, and a
     * test of mine asserted the skip and passed. Dropping the filter does not match nothing; it matches
     * EVERYTHING — a request to narrow answered by widening, fail-open dressed as fail-closed. The controller
     * validates too, but a repository whose stated behaviour is wrong is a trap for the next caller.
     */
    const wantsSource = opts.endpointId !== undefined;
    if (wantsSource) {
      if (typeof opts.endpointId !== 'string' || !/^[A-Za-z0-9_:-]{1,128}$/.test(opts.endpointId)) {
        throw new InvalidPagingError('endpointId is not a well-formed source id');
      }
      filter.endpointId = opts.endpointId;
    }
    /**
     * THE CURSOR IS BOTH HALVES OR NEITHER. `before` alone steps over every remaining row sharing that
     * millisecond — the very loss the tie-break exists to prevent, reachable by simply omitting an optional
     * argument. An incomplete pair is a caller error, not a degraded mode.
     */
    const hasBefore = opts.before !== undefined;
    const hasBeforeId = opts.beforeId !== undefined;
    if (hasBefore !== hasBeforeId) throw new InvalidPagingError('paging needs both `before` and `beforeId`, or neither');
    /**
     * AND THE ID HALF IS CHECKED AGAINST THE CONTRACT `_id` ACTUALLY HOLDS — not merely "a string" (review).
     *
     * Mongo brackets comparisons by BSON type: `{_id: {$lt: <string>}}` does not compare against an ObjectId or a
     * BinData, it matches nothing. A cursor half of the wrong shape therefore does not fail — it silently drops
     * every tied row, the exact loss the tie-break exists to prevent. `isCorrelationId` is the same rule the
     * generator mints by, so a cursor that passes it is a value `_id` can really hold.
     */
    if (hasBeforeId && !isCorrelationId(opts.beforeId)) throw new InvalidPagingError('beforeId is not a correlation id');
    /**
     * A KEYSET CURSOR, not a bare timestamp — two deliveries can share a `receivedAt` to the millisecond, and a
     * plain `$lt` on time would step straight over the second one. A row silently missing from a page is exactly
     * the false-empty this whole change exists to prevent, one layer down.
     *
     * `_id` breaks the tie because it is unique and the sort below is stable on it.
     */
    if (hasBefore) {
      if (!(opts.before instanceof Date) || !Number.isFinite(opts.before.getTime())) throw new InvalidPagingError('`before` is not a valid instant');
      filter.$or = [
        { receivedAt: { $lt: opts.before } },
        { receivedAt: opts.before, _id: { $lt: opts.beforeId } },
      ];
    }

    /**
     * INDEXES ON THE READ PATH TOO — but BEST-EFFORT, which the first version of this fix got wrong.
     *
     * They were ensured only when a delivery was RECORDED, so a tenant holding old rows that had received no new
     * delivery since deploy was queried with no index at all — the one tenant whose log is long enough for it to
     * matter. Awaiting index creation on the read path fixed that and introduced a worse fault in its place: a
     * `createIndex` that fails on permissions, a conflicting definition, or a blip then FAILED THE READ, turning
     * a query that would merely have been slow into a 500 (review, 2026-08-31).
     *
     * So a failure here degrades to an unindexed read rather than no read, under a TIME BUDGET.
     *
     * The first version justified degrading by "the page is capped at 200 rows". That argument was wrong and the
     * reviewer was right to reject it: a limit bounds what is RETURNED, never what is EXAMINED — without the
     * compound index Mongo can scan the collection and run a blocking sort, which on a busy tenant is an
     * availability problem for everything else on that database, not merely a slow log. `maxTimeMS` below bounds
     * it — but only approximately, and only server-side EXECUTION: not the rows examined, and not pool wait,
     * server selection or network time. It is a ceiling on the damage, not a latency guarantee.
     */
    await this.tryEnsureIndexes(ctx.orgId);

    // One more than asked, so "is there another page?" is ANSWERED rather than guessed from a full page.
    const rows = (await this.orgStore.for(ctx.orgId).collection<IngestDeliveryDoc>(this.collectionName)
      .find(filter as never)
      .sort({ receivedAt: -1, _id: -1 }) // stable: the tie-break the cursor above relies on
      .limit(capped + 1)
      // A ceiling on WORK, not on rows — the one thing that bounds a degraded, unindexed plan (round 3).
      .maxTimeMS(LIST_MAX_TIME_MS)
      .toArray()) as IngestDeliveryDoc[];

    return { rows: rows.slice(0, capped), hasMore: rows.length > capped, scope: 'tenant-attributed', sourceFiltered: wantsSource };
  }

  /**
   * One delivery by its correlation id, within the caller's org.
   *
   * The lookup goes through the SAME normalisation the write does, so `record(x)` followed by `getForOrg(x)`
   * keeps working for a malformed string id rather than silently returning null — normalising only one side of
   * an identity is how a row becomes unreachable by the very id the app log printed (review, round 4).
   */
  async getForOrg(ctx: OrgContext, correlationId: string): Promise<IngestDeliveryDoc | null> {
    return this.orgStore.for(ctx.orgId).collection<IngestDeliveryDoc>(this.collectionName)
      .findOne({ _id: coerceCorrelationId(correlationId), orgId: ctx.orgId } as never);
  }

  /**
   * Best-effort, single-flight, backed off. Never throws: the caller has already decided a slow read beats none.
   */
  private async tryEnsureIndexes(orgId: string): Promise<void> {
    if (this.indexed.has(orgId)) return;
    const now = Date.now();
    const state = this.backoff.get(orgId);
    if (state !== undefined && now < state.at) return; // this collection is backed off — serve unindexed, quietly

    let run = this.inFlight.get(orgId);
    if (!run) {
      /**
       * The token check sits HERE, after the in-flight lookup and before the attempt is created, because the
       * bound has to hold under CONCURRENCY and not merely in steady state. The previous version checked a
       * timestamp that only a completed failure could move, so a burst of reads across many orgs all saw an open
       * circuit and all launched before the first rejection arrived — the test proved sequential suppression and
       * said nothing about the concurrent case (review, round 6).
       */
      if (!this.takeAttemptToken()) { this.ensureStats.denied++; return; }
      this.ensureStats.admitted++;
      run = this.ensureTenantIndexes(orgId)
        .then(() => { this.backoff.delete(orgId); this.ensureStats.succeeded++; })
        .catch((err) => {
          this.ensureStats.failed++;
          this.rememberBackoff(orgId);
          this.logger.warn(`delivery-log index ensure failed for org ${orgId}; serving unindexed: ${String(err)}`);
        })
        .finally(() => { this.inFlight.delete(orgId); });
      this.inFlight.set(orgId, run);
    }
    await run;
  }

  /**
   * Refill by elapsed time, then spend one. Bounds total attempt WORK regardless of how many orgs are failing.
   *
   * MONOTONIC time, not the wall clock: a clock stepped backwards would otherwise suppress refill until real time
   * caught up, turning an NTP correction into an outage of the backstop (review, round 7).
   *
   * The refill origin advances by WHOLE periods so the fractional remainder is preserved and there is no drift —
   * but it is RESET while the bucket is at capacity. Otherwise time spent full is banked: sit full for 999 ms,
   * spend the whole burst, and a thirty-third token appears 1 ms later, so the real burst envelope depends on
   * when the process happened to start rather than on the configured size.
   */
  private takeAttemptToken(): boolean {
    const now = performance.now();
    const full = this.attemptTokens >= IngestDeliveryRepo.INDEX_ATTEMPT_BURST;
    if (full) {
      this.tokensRefilledAt = now; // time spent at capacity is not banked
    } else {
      const earned = Math.floor((now - this.tokensRefilledAt) / IngestDeliveryRepo.INDEX_ATTEMPT_REFILL_MS);
      if (earned > 0) {
        this.attemptTokens = Math.min(IngestDeliveryRepo.INDEX_ATTEMPT_BURST, this.attemptTokens + earned);
        this.tokensRefilledAt += earned * IngestDeliveryRepo.INDEX_ATTEMPT_REFILL_MS;
      }
    }
    if (this.attemptTokens < 1) return false;
    this.attemptTokens--;
    return true;
  }

  /**
   * Record when THIS collection may try again — escalating, jittered, and evicted by age rather than wholesale.
   *
   * The failure count lives beside the deadline in the same entry, so escalation is per-collection: a neighbour's
   * success can no longer erase a persistent failure's history, and a persistent failure can no longer hold a
   * healthy neighbour down. A missing grant does not heal by being asked again, so the interval doubles to a
   * ceiling; jitter on top keeps replicas from becoming retryable in unison.
   */
  private rememberBackoff(orgId: string): void {
    const failures = (this.backoff.get(orgId)?.failures ?? 0) + 1;
    if (!this.backoff.has(orgId) && this.backoff.size >= IngestDeliveryRepo.MEMO_MAX) {
      const now = Date.now();
      for (const [k, v] of this.backoff) if (v.at <= now) this.backoff.delete(k); // expired first
      if (this.backoff.size >= IngestDeliveryRepo.MEMO_MAX) {
        // Still full: drop the single OLDEST deadline, never the whole table — unlike the memo beside it, an
        // entry here controls an external side effect, so discarding them all has a real cost.
        let oldest: string | undefined; let oldestAt = Infinity;
        for (const [k, v] of this.backoff) if (v.at < oldestAt) { oldest = k; oldestAt = v.at; }
        if (oldest !== undefined) this.backoff.delete(oldest);
      }
    }
    const base = Math.min(
      IngestDeliveryRepo.INDEX_RETRY_MAX_MS,
      IngestDeliveryRepo.INDEX_RETRY_MS * 2 ** Math.min(8, failures - 1),
    );
    this.backoff.set(orgId, { at: this.jittered(base), failures });
  }

  /** A deadline `base` from now, spread ±50%, so replicas do not all become retryable at the same instant. */
  private jittered(base: number): number {
    const spread = base * IngestDeliveryRepo.INDEX_RETRY_JITTER;
    return Date.now() + base + Math.floor((Math.random() * 2 - 1) * spread);
  }

  private async ensureTenantIndexes(orgId: string): Promise<void> {
    if (this.indexed.has(orgId)) return;
    const coll = this.orgStore.for(orgId).collection<IngestDeliveryDoc>(this.collectionName);
    // The ORG-WIDE read sorts and pages on BOTH keys, so the index carries both — `{receivedAt}` alone does not
    // support the compound sort the cursor depends on (review, 2026-08-31).
    await coll.createIndex({ receivedAt: -1, _id: -1 });
    // …and the per-source view sorts by time WITHIN one source, which is what keeps a quiet endpoint's rows from
    // costing a scan of the whole log.
    await coll.createIndex({ endpointId: 1, receivedAt: -1, _id: -1 });
    await coll.createIndex({ receivedAt: 1 }, { expireAfterSeconds: DELIVERY_LOG_TTL_DAYS * 86_400 });
    this.memoize(orgId); // only on success: a failed ensure must leave the next attempt free to retry

  }

  private async ensureUnmatchedIndexes(): Promise<void> {
    if (this.indexed.has(UNMATCHED_COLLECTION)) return;
    const coll = this.mongo.registryCollection<IngestDeliveryDoc>(UNMATCHED_COLLECTION);
    await coll.createIndex({ receivedAt: -1 });
    await coll.createIndex({ receivedAt: 1 }, { expireAfterSeconds: DELIVERY_LOG_TTL_DAYS * 86_400 });
    this.memoize(UNMATCHED_COLLECTION);
  }
}
