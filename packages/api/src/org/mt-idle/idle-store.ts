/**
 * The narrow, named per-org store seam for the Idle context (§3.6) + its read-model documents.
 *
 * Idle is a FACT-LAYER: three dedicated per-org collections (design §1.1), reached ONLY through this seam — the
 * isolation choke point. `IdleStore.for(orgId)` mirrors `OrgStore.for(orgId)` exactly (it IS `OrgStore` at runtime;
 * `idle_policy`/`idle_state`/`idle_signals` are in `TENANT_COLLECTIONS`, so the adapter uses the typed
 * `collection(name)` — no `as never` bypass); the seam exists so this module's domain logic stays unit-testable
 * WITHOUT standing Mongo (the unit specs inject an in-memory fake for this interface).
 *
 * Each collection is the org's own `o_<orgId>_*` namespace; nothing here can name another org's collection.
 */

/** The idle read-model document (one per VM) — the derived facts the worker reads on the hot path (design §1.1). */
export interface IdleStateDoc {
  _id: string; // == vmId (one doc per VM)
  orgId: string;
  vmId: string;
  workload: 'interactive' | 'serving' | 'k8s';
  lastActiveAtMs: number | null;
  lastSignalReceivedAtMs: number | null; // SERVER receive time of the newest accepted signal (NOT trusted from the agent)
  lastSignalSeq: number; // monotonic per-VM SERVER-assigned sequence (the ordering anchor)
  lastBecameRunningAtMs: number | null; // running-since (post-wake boot-grace anchor)
  idleStateVersion: number; // monotonic, bumped on every state/phase change (UI out-of-order guard)
  protectedJob: { active: boolean; leaseUntilMs: number | null } | null;
  trafficPresent: boolean;
  health: 'up' | 'down' | 'unknown';
  idleSuppressedUntilMs: number | null; // "keep awake" deferral — the only intent-adjacent field, a USER fact
  signalSource: 'agent' | 'coarse' | 'none';
  lastAppliedIdempotencyKey?: string | null; // the most-recent keep-awake key (kept for back-compat)
  appliedKeyRing?: string[]; // bounded ring of recently-applied keep-awake idempotency keys (coalesces k1,k2,k1 — finding #11)
  seenNonces?: string[]; // TTL-bounded replay de-dupe set for ingest (kept small)
}

/** The idle policy document — the org default (`scope:'org'`) or a per-VM override (`scope:'vm'`). */
export interface IdlePolicyDoc {
  _id: string; // 'org-default' for the org default, or the vmId for a per-VM override
  orgId: string;
  scope: 'org' | 'vm';
  vmId?: string;
  enabled: boolean;
  idleThresholdMin: number;
  graceMin: number;
  bootGraceMin: number;
  signalFreshnessSec: number;
  idleOverridesSticky: boolean;
  enabledWorkloads: Array<'interactive' | 'serving' | 'k8s'>;
  allowCoarse: boolean;
}

/** An append-only raw-signal row (capped ring) — audit / diagnose / timeline. */
export interface IdleSignalDoc {
  _id: string;
  orgId: string;
  vmId: string;
  seq: number;
  receivedAtMs: number;
  signalSource: 'agent' | 'coarse';
  correlationId: string;
}

/** The shape of a Mongo updateOne result the CAS path inspects (matchedCount drives the "did my write win?" check). */
export interface IdleUpdateResult {
  matchedCount: number;
  modifiedCount?: number;
  upsertedCount?: number;
}

/**
 * A minimal Mongo-ish collection surface the repos use (subset of `mongodb.Collection`) — keeps the seam narrow.
 * The `updateOne` filter accepts Mongo operator clauses (`$lt`/`$ne`/…) so a CONDITIONAL compare-and-set is
 * expressible (the atomic guard against concurrent ingest / keep-awake — finding from the second-model review).
 */
/** A Mongo-style filter: each known field may be its literal value OR an operator clause ($lt/$ne/$in/…). */
export type IdleFilter<T> = { [K in keyof T]?: T[K] | Record<string, unknown> } & Record<string, unknown>;

export interface IdleCollection<T> {
  findOne(filter: IdleFilter<T>): Promise<T | null>;
  updateOne(filter: IdleFilter<T>, update: Record<string, unknown>, options?: { upsert?: boolean }): Promise<IdleUpdateResult>;
  insertOne(doc: T): Promise<unknown>;
  find(filter: IdleFilter<T>): { sort(s: Record<string, 1 | -1>): { limit(n: number): { toArray(): Promise<T[]> } } };
  /**
   * Delete every doc matching `filter` (a bounded, TYPED delete — NOT a raw db handle). The `idle_signals` capped
   * ring (design §1.1 / §4 "DoS — ingest": "no unbounded growth") uses this to prune the OLDEST rows past the cap:
   * the service computes the cutoff `seq` (newest-N kept via the `{ vmId:1, seq:-1 }` index) and deletes
   * `{ vmId, seq: { $lt: cutoff } }`. Per-org isolation holds — this is reached ONLY through `IdleStore.for(orgId)`,
   * so it can never name another org's collection. Returns the number of rows removed (for the prune log / tests).
   * Optional so the in-memory unit fakes that don't exercise the ring need not implement it.
   */
  deleteMany?(filter: IdleFilter<T>): Promise<{ deletedCount: number }>;
}

/** One org's idle collections — bound by collection NAME (the tenant boundary). Cannot reach another org. */
export interface IdleOrgRepo {
  policy(): IdleCollection<IdlePolicyDoc>;
  state(): IdleCollection<IdleStateDoc>;
  signals(): IdleCollection<IdleSignalDoc>;
  /**
   * Self-healing index provisioning for THIS org's idle collections before a write that depends on an index — the
   * SAME pattern every other tenant repo uses (vms/budget/settings/observability all call `ensureProvisioned`
   * before their first write). Without it, the `idle_signals { vmId:1, seq:-1 }` lookup index only exists if some
   * OTHER path (e.g. POST /orgs) provisioned the org first; an idle write that lands earlier would run against an
   * unindexed collection. Idempotent + memoized per process. May be absent on the in-memory test fake (optional).
   */
  ensureProvisioned?(): Promise<void>;
  readonly orgId: string;
}

/** The choke point: the ONLY way to reach an org's idle collections. Fail-closed without an org id. */
export interface IdleStore {
  for(orgId: string | null | undefined): IdleOrgRepo;
}

export const IDLE_STORE = Symbol('IDLE_STORE');
