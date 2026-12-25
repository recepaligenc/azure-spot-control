/**
 * The narrow, named per-org store seam for the Domains context (§3.6) + its documents + the two GLOBAL uniqueness
 * registries.
 *
 * Domains owns (design §2): per-org collections `domains` · `domain_challenges` · `box_mappings` · `host_revisions`
 * · `cert_orders` · `outbox`, reached ONLY through `DomainsStore.for(orgId)` — the isolation choke point (it IS
 * `OrgStore.for(orgId)` at runtime once the integration stage adds these names to `TENANT_COLLECTIONS`; the seam
 * lets this module's logic be unit-testable WITHOUT standing Mongo and WITHOUT editing the shared whitelist here —
 * exactly the mt-idle pattern). The two GLOBAL registries (`domain_registry`, `host_registry_global`) enforce the
 * cross-org uniqueness invariants and carry NO secrets / NO Azure data — the M5 `event_sources` global-vs-org split.
 *
 * NO RAW `db.collection()` ON A TENANT NAMESPACE in app code: all per-org access is via the OrgStore-backed adapter
 * (module file), the globals via the injection-hardened name helper (mirrors `eventRecordsCollectionName`).
 *
 * NOTE — secrets: the `recordValueHmac` on a challenge is an HMAC (not a secret); NO TLS private key and NO DNS-write
 * credential is ever stored in any of these shapes (design §5 "vendor holds metadata only").
 */
import type { NameGeneration } from '../../azure/ownership-names';
import type {
  DomainApexKind,
  DomainOwnership,
  DomainTlsStatus,
  DnsRecordType,
  WildcardRecordState,
  ReverifyMode,
  DomainEventV1,
  DomainEventType,
} from '../../../../contracts/src/m8-domains';

// ── Per-org documents (design §2) ───────────────────────────────────────────────────────────────────────────────
export interface DomainDoc {
  _id: string; // domainId
  orgId: string;
  domain: string; // canonical
  accountId: string;
  ownership: DomainOwnership;
  ownershipEpoch: number; // monotonic — bumped on every ownership transition (the event-ordering authority)
  apexKind: DomainApexKind;
  dns: { wildcardRecord: WildcardRecordState; recordType: DnsRecordType; target: string | null };
  /** Which DNS record names this domain was asked to publish; missing = 1 (`_spot-…`). Never changed afterwards. */
  nameGeneration?: NameGeneration;
  /**
   * A monotonic counter with NO domain meaning — it exists ONLY so the mapBox guard performs a REAL modification and
   * therefore takes a write lock on this document (U6-O1c).
   *
   * Measured, not assumed: a `$set` writing a field to the value it already holds reports `modifiedCount: 0` and does
   * NOT take the lock, so a concurrent writer is NOT refused. The guard's first version did exactly that — it read as
   * a CAS, passed its tests, and would have silently failed to close the mapBox↔release race. `$inc` always modifies.
   *
   * A TOP-LEVEL field: the guard `$inc`s `mapGuardSeq` on the document itself. It was declared inside `dns` until
   * 2026-09-19 (a misplaced line), so the type described a field the database never had.
   */
  mapGuardSeq?: number;
  tls: { status: DomainTlsStatus; notAfter?: string | null; renewDueAt?: string | null; lastOrderError?: string | null };
  lastVerifiedAt?: string | null;
  reverifyDueAt?: string | null;
  reverifyEpoch: number; // bumped each re-verify cycle — binds the rotated nonce (codex-r5)
  reverifyMode: ReverifyMode;
  reverifyFailureCount: number;
  reverifyWindowStartedAt?: string | null;
  nextReverifyAt?: string | null;
  correlationId?: string | null;
  createdAt: string;
  /** When the release tombstone committed. Absent on tombstones written before 2026-09-19. */
  releasedAt?: string | null;
  /**
   * Set once the release cascade has COMPLETED (`completeRelease`). A tombstone without it still has residue somewhere
   * — a mapping, a claim, a challenge, a live certificate order or the global slot — and the release-residue sweeper
   * runs the cascade again until it is set.
   */
  releaseCleanedAt?: string | null;
}

export interface DomainChallengeDoc {
  _id: string; // challengeId
  orgId: string;
  domainId: string;
  recordName: string;
  nameGeneration?: NameGeneration; // the generation of `recordName`; missing = 1
  recordValueHmac: string; // the ONLY stored proof material — NO plaintext nonce (codex-7)
  state: 'pending' | 'satisfied' | 'expired' | 'failed';
  attempts: number;
  expiresAt: string;
  reverifyEpoch: number; // 0 = install-time, >0 = a re-verify cycle
  createdAt: string;
}

export interface BoxMappingDoc {
  _id: string; // the canonical host <sub>.<domain>
  orgId: string;
  domainId: string;
  sub: string;
  boxAzureId: string; // NEVER an address
  accountId: string;
  enabled: boolean;
  mappingRevision: number;
  createdAt: string;
  /**
   * The token of the host-claim GENERATION this mapping was created under (codex U6-r10).
   *
   * Releasing the claim must use the token bound to the mapping being removed, NOT a token read fresh at unmap time:
   * a concurrent re-map rotates the claim, so a late read returns the NEW token and the release then deletes a claim
   * the incoming mapping depends on. Storing it here makes the two lifecycles one fact.
   */
  claimToken?: string;
}

export interface HostRevisionDoc {
  _id: string; // the canonical host
  orgId: string;
  revision: number; // monotonic, SURVIVES unmap/release (never deleted with the mapping doc — codex-r3)
  lastTouchedAt: string;
}

export interface CertOrderDoc {
  _id: string; // orderId
  orgId: string;
  domainId: string;
  accountId: string;
  certName: string;
  sans: string[]; // {*.<domain>} for subdomain, {<domain>, *.<domain>} for apex (codex-r5)
  state: 'requested' | 'dns01_pending' | 'ready' | 'installing' | 'installed' | 'failed' | 'superseded';
  orderUrl?: string | null; // the ACME order URL — the idempotency key (a retry re-drives the SAME order)
  attempts: number;
  nextAttemptAt?: string | null;
  retryAfter?: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  lastError?: string | null; // sanitized
  notAfter?: string | null;
  createdAt: string;
}

export interface OutboxDoc {
  _id: string; // eventId (the dedupe id)
  orgId: string;
  type: DomainEventType;
  payload: DomainEventV1;
  /**
   * `dispatched` is written ONLY by a relay that has had the event ACCEPTED by a broker. The in-process bus is a
   * diagnostic buffer, not delivery, so it must never set this (U6, 2026-07-27) — a row marked dispatched would be
   * skipped forever by the eventual relay.
   */
  state: 'pending' | 'dispatched' | 'quarantined';
  createdAt: string;
}

// ── The narrow Mongo-ish collection surface the repos use (subset of mongodb.Collection) — keeps the seam narrow,
//    mirrors idle-store's IdleCollection (so the logic is testable with in-memory fakes). ─────────────────────────
export type DomainsFilter<T> = { [K in keyof T]?: T[K] | Record<string, unknown> } & Record<string, unknown>;
export interface DomainsUpdateResult {
  matchedCount: number;
  modifiedCount?: number;
  upsertedCount?: number;
}
/**
 * Options passed straight through to the driver. The only member today is `session`, which is how a caller makes a
 * state change and its outbox row ONE atomic write (U6-O1). It is typed loosely on purpose: the seam must not drag a
 * `mongodb` type into every consumer and fake — the Mongo adapter is the real collection, so the driver validates it.
 */
export interface DomainsOpOptions {
  session?: unknown;
}

export interface DomainsCollection<T> {
  findOne(filter: DomainsFilter<T>, options?: DomainsOpOptions): Promise<T | null>;
  /**
   * `sort`/`limit` are optional so every existing caller is unchanged. They exist for the outbox BACKLOG PROBE
   * (U6/codex-r2): "the oldest pending row" must be answered by the `{state, createdAt}` index, not by pulling an
   * unbounded backlog into memory to sort it — which is the very failure the probe measures.
   */
  find(filter: DomainsFilter<T>): {
    toArray(): Promise<T[]>;
    sort(spec: Record<string, 1 | -1>): { limit(n: number): { toArray(): Promise<T[]> }; toArray(): Promise<T[]> };
  };
  /** Counted in the database — a backlog is precisely the thing that must not be materialised to be measured. */
  countDocuments(filter: DomainsFilter<T>): Promise<number>;
  insertOne(doc: T, options?: DomainsOpOptions): Promise<unknown>;
  updateOne(filter: DomainsFilter<T>, update: Record<string, unknown>, options?: { upsert?: boolean } & DomainsOpOptions): Promise<DomainsUpdateResult>;
  deleteOne(filter: DomainsFilter<T>, options?: DomainsOpOptions): Promise<{ deletedCount: number }>;
  deleteMany(filter: DomainsFilter<T>): Promise<{ deletedCount: number }>;
}

/** One org's domain collections — bound by collection NAME (the tenant boundary). Cannot reach another org. */
export interface DomainsOrgRepo {
  readonly orgId: string;
  domains(): DomainsCollection<DomainDoc>;
  challenges(): DomainsCollection<DomainChallengeDoc>;
  boxMappings(): DomainsCollection<BoxMappingDoc>;
  hostRevisions(): DomainsCollection<HostRevisionDoc>;
  certOrders(): DomainsCollection<CertOrderDoc>;
  outbox(): DomainsCollection<OutboxDoc>;
}

/** The choke point: the ONLY way to reach an org's domain collections. Fail-closed without an org id. */
export interface DomainsStore {
  /**
   * Run `fn` atomically over this store's collections, passing the session every write must carry (U6-O1).
   *
   * It lives on the STORE, not on the service, because a transaction is an infrastructure capability and the
   * orchestration layer must stay free of driver types (§3.6). Callers pass the session straight into the collection
   * calls; anything that does not take it is simply NOT in the transaction, which is deliberate — the GLOBAL
   * uniqueness registry is excluded on purpose (see `verify`).
   *
   * REQUIRED, not optional: an optional transaction is a silent downgrade waiting to happen. The in-memory fake
   * implements it as a plain inline call and says so, rather than pretending to provide atomicity a unit test could
   * then "prove".
   */
  transact<T>(fn: (session: unknown) => Promise<T>): Promise<T>;
  for(orgId: string | null | undefined): DomainsOrgRepo;
  /**
   * Make sure this org's indexes are the current ones before a write that depends on them (2026-09-19).
   *
   * Per-org indexes are created when an org is provisioned, and provisioning runs once per process on first use — so
   * an org created before an index CHANGED keeps the old index until something provisions it again. Registration is
   * the write the live-domain index governs, and nothing on the domains path used to provision: an existing org
   * registering a domain it had released would still have met the old index and its duplicate-key 500. REQUIRED, like
   * `transact`, so an adapter cannot silently skip it.
   */
  ensureIndexes(orgId: string): Promise<void>;
}

export const DOMAINS_STORE = Symbol('DOMAINS_STORE');

// ── The two GLOBAL uniqueness registries (cross-org barriers, design §2) ────────────────────────────────────────
export interface DomainRegistryDoc {
  _id: string; // = the canonical domain (globally unique)
  orgId: string;
  accountId: string;
  state: 'verified' | 'reclaimable';
  verifiedAt: string;
  reclaimableAfter?: string | null;
  /** See `ClaimToken`. */
  token?: string;
}
export interface HostRegistryGlobalDoc {
  _id: string; // = the fully-qualified <sub>.<domain> (globally unique)
  orgId: string;
  domainId: string;
  /** See `ClaimToken`. */
  token?: string;
  /**
   * When this GENERATION of the claim was taken (set on create, refreshed on every adopting claim).
   *
   * A host claim can outlive its mapping — the claim is released after the tenant commit, so a crash in that window
   * leaves one — and reclaiming it safely is the sweeper's job, because only a sweeper can know a slot has been
   * unused long enough to be certainly dead. That judgement needs an AGE, and until 2026-07-27 host claims carried
   * none: the domain registry has `reclaimableAfter`, host claims had nothing (codex U6-r11 caught the deferral
   * pointing at a mechanism that did not exist here).
   *
   * It is recorded NOW rather than with the sweeper because the information cannot be recovered later: a claim made
   * today with no timestamp is one the sweeper could never age-qualify.
   */
  claimedAt?: string;
}

/**
 * A CLAIM TOKEN — the generation of a global slot, rotated on EVERY successful claim, and the only thing that may
 * authorise releasing it (codex U6-r8/r9, after two weaker mechanisms failed).
 *
 * WHY NEITHER EARLIER ATTEMPT WORKED. Compensation must not release a slot someone else is now relying on.
 *   · "did I create it?" — no: A creates, B adopts the SAME row and commits on top, A fails and deletes B's slot.
 *   · "does anything depend on it?" — no: the check and the delete are separate operations, so B can commit its
 *     dependency in between and A still deletes.
 * Both ask a question whose answer can change before the delete lands. A token makes the delete itself CONDITIONAL:
 * `release` deletes only a row still carrying the token the caller was given. Because an adopting claimer ROTATES the
 * token, a stale holder's delete matches nothing and is a silent no-op — which is exactly the desired outcome.
 *
 * Rotation is what makes it work; a token that stayed fixed would be no better than "did I create it?", since the
 * adopter would hold the same value.
 */
export type ClaimToken = string;

/** The outcome of a claim, with the token that authorises releasing THIS generation of the slot. */
export interface ClaimResult {
  outcome: 'created' | 'existing' | 'taken';
  /** Present iff `outcome !== 'taken'` — the rotated token now on the row. */
  token?: ClaimToken;
}

/** The cross-org barrier on VERIFIED ownership (the unique `_id` insert at verify time wins the slot — design §4.1). */
export interface DomainRegistry {
  /** Atomically claim the global slot for a domain. Returns 'won' (this org now holds it) or 'taken' (another org). */
  /**
   * `created` — WE inserted the slot in this call · `existing` — it was already ours and was refreshed ·
   * `taken` — another org holds it.
   *
   * The created/existing split is a CORRECTNESS requirement, not information for its own sake (codex U6-r7): a caller
   * that fails afterwards must compensate by releasing the slot, and it may only do that for a slot IT acquired.
   * Folding same-org idempotency into a single `won` made the caller unable to tell, so a failed retry deleted the
   * slot of an ALREADY-SUCCEEDED operation.
   */
  tryClaim(domain: string, orgId: string, accountId: string, verifiedAt: string): Promise<ClaimResult>;
  findByDomain(domain: string): Promise<DomainRegistryDoc | null>;
  /** Downgrade a verified row to reclaimable (re-verify sustainedly failed — §4.3). */
  setReclaimable(domain: string, orgId: string, reclaimableAfter: string): Promise<boolean>;
  /** Re-assert verified (a re-verify success during the grace clears reclaimable). */
  clearReclaimable(domain: string, orgId: string): Promise<boolean>;
  /** Release the slot (the past-grace reclaim cascade / an owner release). */
  /** COMPARE-AND-DELETE: removes the slot only while it still carries `token` (see `ClaimToken`). */
  release(domain: string, orgId: string, token: ClaimToken): Promise<boolean>;
}

/** The cross-org barrier on a fully-qualified host (defense-in-depth beyond the per-domain claim — design §2). */
export interface HostRegistryGlobal {
  /** Claim a host globally. 'won' = inserted, 'taken' = another org already holds it (→ 409 HOST_TAKEN generic). */
  /** Same contract, for the same compensation reason as `DomainRegistry.tryClaim`. */
  tryClaim(host: string, orgId: string, domainId: string): Promise<ClaimResult>;
  findByHost(host: string): Promise<HostRegistryGlobalDoc | null>;
  /** COMPARE-AND-DELETE: removes the claim only while it still carries `token` (see `ClaimToken`). */
  release(host: string, orgId: string, token: ClaimToken): Promise<boolean>;
  /**
   * Claims whose CURRENT generation was taken before `claimedBeforeIso`, ordered by `_id` and starting AFTER
   * `afterId` — the sweeper's candidate page.
   *
   * THE CURSOR IS A PROGRESS GUARANTEE, not an optimisation (codex). A bounded pass with no ordering re-reads the
   * same first N rows every time; and since every long-lived MAPPED claim is also "stale" by age and is skipped, the
   * same N live claims can fill every pass forever while real orphans further down the collection are never
   * examined. Ordering by `_id` plus a rotating cursor bounds the time to reach any claim at ceil(total / limit)
   * passes.
   *
   * A claim without `claimedAt` (written before that field existed) is NEVER returned: its age is unknown, and the
   * lease is entirely an argument about age. Guessing would reclaim a live slot.
   */
  listStale(claimedBeforeIso: string, limit: number, afterId?: string): Promise<HostRegistryGlobalDoc[]>;
}

/**
 * THE CLAIM LEASE — the fencing protocol that makes reclaiming a host claim safe (U6-R10-open (c)).
 *
 * THE RACE IT CLOSES. A claim can outlive its mapping (the claim is released after the tenant commit, so a crash in
 * between leaves one). Reclaiming needs to know the claim is dead, and AGE ALONE CANNOT TELL YOU: a `mapBox` may
 * claim, stall before writing its mapping, and resume after a sweeper deleted the claim — committing a mapping with
 * no global slot behind it.
 *
 * THE PROTOCOL. Both sides obey the same clock, and the producer is bound by it too — a rule only the sweeper honours
 * leaves the identical race:
 *   · PRODUCER — `mapBox` REFUSES TO COMMIT if its claim's generation is older than `CLAIM_LEASE_MS`. A stalled
 *     producer therefore aborts instead of writing a mapping whose claim may already be gone.
 *   · SWEEPER — reclaims only claims older than `CLAIM_LEASE_MS + CLAIM_LEASE_SKEW_MS`, and only when the owning org
 *     holds no mapping for that host.
 * The skew is the gap between "the producer last checked" and "the producer's commit lands". A transaction takes
 * milliseconds; the skew is a minute.
 *
 * THE RESIDUAL, stated exactly (this wording is the reviewer's, because three earlier attempts of mine were wrong —
 * "both sides use one clock", "only under a minute-long freeze", and "the next unmap/release clears it"):
 *
 *   Safety is conditional on the maximum positive sweeper-to-producer clock offset, INCLUDING clock steps and drift,
 *   plus the worst-case elapsed time from `mapBox`'s final claim check to transaction commit, being less than
 *   `CLAIM_LEASE_SKEW_MS`. If that bound is exceeded, the sweeper can observe no committed mapping and delete the
 *   checked claim before `mapBox` commits, leaving a mapping without a global host claim. Cleanup is NOT guaranteed:
 *   this sweeper finds claims without mappings, not mappings without claims, and a later unmap/release may never run
 *   or may fail.
 *
 * And do NOT describe that state as harmless: a mapping without its global uniqueness barrier permits conflicting
 * ownership. Whether it becomes an exposure depends on downstream routing and tenant enforcement (the ownershipEpoch
 * ordering rule and the release cascade), which is defence this protocol has stopped contributing to — not a
 * guarantee it still provides.
 */
export const CLAIM_LEASE_MS = 5 * 60_000;
export const CLAIM_LEASE_SKEW_MS = 60_000;

export const DOMAIN_REGISTRY = Symbol('DOMAIN_REGISTRY');
export const HOST_REGISTRY_GLOBAL = Symbol('HOST_REGISTRY_GLOBAL');

// ── Injection-hardened global collection names (mirror org-store's tenantCollectionName + event-store's helper) ──
const SAFE_COLLECTION = /^[a-z0-9_]+$/;
/** Validate a fixed global collection name (defense-in-depth; these are constants, never user input). */
export function assertGlobalCollectionName(name: string): string {
  if (!SAFE_COLLECTION.test(name) || name.length > 64) {
    throw new Error('refusing an unsafe global collection name');
  }
  return name;
}
