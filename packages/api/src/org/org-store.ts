import { ForbiddenException } from '@nestjs/common';
import type { ClientSession, Collection, Db, Document, IndexDescription, TransactionOptions } from 'mongodb';
import { ClosureRow, subtreeOf } from './org-closure';
import { LIVE_DOMAIN_OWNERSHIP } from '../../../contracts/src/m8-domains';

// The PER-ORG tenant-data collections (design §3). One physical set per org node; the collection NAME is the
// tenant boundary, so there is no shared tenant-data collection to leak from. The six `domain*`/`box_mappings`/
// `host_revisions`/`cert_orders`/`outbox` entries are M8's per-org collections — added here so M8's DomainsStore
// adapter resolves them through the SAME validated `OrgStore.for(orgId)` choke point (without it, the runtime
// whitelist rejects them and every M8 DB-backed route throws — codex blocker).
export const TENANT_COLLECTIONS = [
  'accounts', 'vms', 'audit', 'cost', 'budget', 'settings',
  'cloud_connections', 'cloud_power', 'cloud_cost',
  'domains', 'domain_challenges', 'box_mappings', 'host_revisions', 'cert_orders', 'outbox',
  // M10 access — the per-org drift-report cache (a projection of the last drift check; the source of truth is always a
  // fresh provider observe). accessMode/accessModeMeta ride the existing `vms` doc; defaultAccessMode/activatorSource
  // ride `settings` — only the drift cache needs its own collection (design §2).
  'access_drift',
  // M11 observability per-org collections (design §2): SLO target config, the export-egress audit, and the
  // evaluator's SLO/per-box-drift dedupe state. Derivation-layer state only — no cloud data. Added here so
  // `TenantRepo.collection()` accepts them through the SAME validated choke point (without it the runtime
  // whitelist rejects the namespaces).
  'slo_targets', 'export_audit', 'slo_state',
  // M9 idle & workload-aware auto-stop per-org collections (m9-idle-autostop-DESIGN §1.1): the idle policy doc(s)
  // (org-default + per-VM overrides), the per-VM idle read-model the worker reads on the hot path, and the
  // append-only capped ring of raw ingested signals (audit/timeline). Fact-layer only — never an intent/tag write,
  // never cloud data. Added here so `TenantRepo.collection()` accepts them through the SAME validated `OrgStore.for`
  // choke point — WITHOUT this the runtime whitelist (`tenantCollectionName`) rejects the names and every DB-backed
  // mt-idle read/write throws "unknown tenant collection" (the M8-class blocker — codex).
  'idle_policy', 'idle_state', 'idle_signals',
  // LIFE-1 (2026-10-07): the journal of a box delete — one doc per operation, kept after the box row is removed
  // (design/BOX-LIFECYCLE-PLAN.md Part 2 A1).
  'vm_operations',
  // M13 saved SSH keys (owner GATE-B 2026-07-10): the ORG-SHARED key list (scope 'org'). Personal keys live in the
  // GLOBAL `user_ssh_keys` registry (userId-keyed, spans a user's orgs) — NOT here. Non-secret public keys only.
  'ssh_keys',
  // M14 observe-existing-for-cost (owner GATE-A 2026-07-10): the org's READ-ONLY observed VMs (managementMode
  // 'observed'). NEVER powered/tagged/mutated — cost tracking only. Physically org-isolated like every tenant coll.
  'observed_vms',
  // M7 express-connect handoff links (2026-07-27). The two-administrator wait needs a resumable link, and the link
  // is a BEARER credential sent to someone who may not be a user of our product yet — so only its SHA-256 is
  // stored, per-org like every other tenant collection.
  'express_handoffs',
  // The inbound-webhook DELIVERY log (2026-08-08). One row per inbound HTTP delivery — including the ones REJECTED
  // before any event record could exist (bad signature, unknown endpoint, rate limit, oversized body), which
  // previously vanished leaving only an opaque `log.warn`. Per-org because a delivery that RESOLVED belongs to
  // exactly one tenant and carries that tenant's resource ids; deliveries that never resolved have no tenant and go
  // to the PLATFORM-level `ingest_deliveries_unmatched` registry collection instead, never into someone's org.
  // Header/body content is redacted before it ever reaches here (see ingest-delivery-log.ts).
  'ingest_deliveries',
  // M7 express-connect attempts (2026-08-09). One row per attempt at the OAuth admin-consent onboarding flow. It
  // retains encrypted short-lived authorization material and the recovery journal; terminal cleanup clears tokens.
  'express_attempts',
  // Secretless logical interactive connection attempts, retained90days independently of token/session expiry.
  'azure_interactive_attempts',
  'azure_directory_history',
  // One row per workspace attachment to a SHARED Azure grant (owner: PAYLAŞIMLI, 2026-09-08). Per-org because
  // the ATTACHMENT is one workspace's; the grant it points at is platform-level, because it belongs to nobody.
  'grant_connections',
  // M7 — which DIRECTORIES this org has already had admin consent granted in (2026-08-09). Consent is per
  // directory and permanent until revoked; the role assignment is per scope. Without this the product asks a
  // customer to sign in and approve again for every extra subscription, repeating two steps they already answered.
  // Holds no credential: a directory id and when it was approved.
  'express_consents',
  // GRANT-1 W2 (2026-10-08): one lease per express TARGET (tenant + subscription + machine scope, canonical lower
  // case), so two setups for the same target rarely overlap and a superseded owner cannot complete. Ids only.
  'express_target_leases',
  // LIVE-F2 (owner decision LIVE-F2-1 = A1 + SUB, 2026-10-23): Azure's latest recorded answer to a live create per
  // subscription × region — the dated, advisory "Azure did not accept new resources here" mark. Ids, an outcome and a
  // time only: no Azure text (region-refusals.repo.ts).
  'region_refusals',
  // REQ-BOX-TEMPLATE (design/BOX-TEMPLATES-DESIGN.md §3.2): saved box templates (one immutable version each, with the
  // single-use kept-disk reference), the per-disk-instance HOLDS that make one writer own a kept disk, and the create
  // TOMBSTONES that remember why a create attempt's row is gone. App data only — nothing here is Azure state.
  'box_templates', 'kept_disk_holds', 'create_tombstones',
  // Read-only notification invalidation journal; source checkpoints never leave the tenant boundary.
  'notification_stream_state', 'notification_stream_events',
  // Durable cause-evidence capture; runtime publication remains a separate integration gate.
  'stop_history', 'stop_resource_heads', 'stop_evidence', 'stop_groups', 'stop_jobs', 'stop_input_pages',
  'stop_structure_jobs', 'stop_structure_items', 'stop_partitions', 'stop_members',
  'stop_lineage_jobs', 'stop_key_records', 'stop_predecessors', 'stop_absorbers', 'stop_revisions',
  'stop_replay_heads',
  'stop_effect_manifests', 'stop_effects', 'stop_publications',
  'stop_observations', 'stop_assignments', 'stop_transfers', 'stop_rebind_jobs',
  'stop_transfer_batches', 'stop_transfer_candidates',
  'stop_timeline',
  'stop_revision_heads', 'stop_revision_identities',
  'stop_runtime_cursors', 'stop_policy_changes', 'stop_policy_versions', 'stop_retention_checkpoints',
  'stop_capture_receipts',
  // UI-P1-003 wave 8 — the read-only Assistant: chats (private to their owner), their messages, the monthly question count.
  'assistant_threads', 'assistant_messages', 'assistant_usage',
] as const;
export type TenantCollection = (typeof TENANT_COLLECTIONS)[number];

/** LIVE-F2: a `region_refusals` record expires this long after its last recorded answer (plan v7 §5.2). */
export const REGION_REFUSAL_RETENTION_SECONDS = 180 * 24 * 60 * 60;

// Org ids are cuids (alphanumeric). Validate HARD before it ever reaches a collection name — a bad id must
// never inject path-like names (`o_../x_accounts`) or address another org's namespace.
const SAFE_ORG_ID = /^[a-z0-9]+$/i;

/** The physical collection name for an org's tenant data. Throws on an unsafe id (no injection into namespaces). */
export function tenantCollectionName(orgId: string, coll: TenantCollection): string {
  if (!orgId || !SAFE_ORG_ID.test(orgId)) {
    throw new Error(`refusing to build a tenant collection name from an unsafe org id`);
  }
  // Runtime whitelist — a JS/`any` caller can't bypass the TS union to open an arbitrary same-org collection (codex).
  if (!TENANT_COLLECTIONS.includes(coll)) {
    throw new Error(`unknown tenant collection`);
  }
  const name = `o_${orgId}_${coll}`;
  // Mongo unsharded namespace name limit is 255 bytes; a cuid keeps us far under it (design §4b).
  if (name.length > 200) throw new Error('tenant collection name too long');
  return name;
}

/**
 * A repository bound to EXACTLY ONE org's tenant collections. The ONLY way to reach `o_<orgId>_*`. Every doc is
 * stamped with `orgId` (defense-in-depth, §4.5) so a misrouted write is detectable even though the collection
 * boundary already prevents cross-org reads.
 */
export class TenantRepo {
  constructor(
    private readonly db: Db,
    public readonly orgId: string,
  ) {}

  collection<T extends Document = Document>(coll: TenantCollection): Collection<T> {
    return this.db.collection<T>(tenantCollectionName(this.orgId, coll));
  }

  /** Stamp the owning org on a doc before insert (the integrity job asserts doc.orgId === the collection's org). */
  stamp<T extends Document>(doc: T): T & { orgId: string } {
    return { ...doc, orgId: this.orgId };
  }
}

/** What OrgStore needs to reach the raw tenant-capable Db — resolved LAZILY so OrgStore exists even when Mongo
 *  is off during coexistence (it throws only when actually used while disconnected). MongoService implements it. */
export interface TenantDbProvider {
  tenantDbForOrgStore(): Db;
}

/**
 * G2 (from the X0b audit): the narrow provider for the GLOBAL (non-tenant) registries. `registryCollection` REFUSES
 * an `o_*` namespace, so a global registry can no longer reach tenant data even by mistake. Before this, the two
 * uniqueness registries took `TenantDbProvider` and used the raw handle — contradicting that handle's own documented
 * contract ("for OrgStore ONLY; no other consumer") and giving them more reach than their job needs.
 */
export interface GlobalRegistryProvider {
  registryCollection<T extends Document = Document>(name: string): Collection<T>;
}

/**
 * The PRIMARY structural choke point (design §4.1). Most tenant-data access goes through here; the X0b audit found
 * TWO parallel per-org stores that namespace their own collections the same way (`mt-activator/wake-store.ts`,
 * `mt-events/event-store.ts`), so "ALL tenant access goes through OrgStore" was inaccurate (codex G1-R2-5). A collection handle is
 * reachable only via a resolved active-org id (from the request membership, §7) — fail-closed otherwise. App
 * code MUST NOT call `db.collection()` on a tenant namespace directly (a lint/grep gate is the backstop).
 */
export class OrgStore {
  // per-process memo of orgs whose tenant indexes are ensured — so the self-healing first-write check is cheap.
  private readonly provisioned = new Set<string>();

  constructor(private readonly mongo: TenantDbProvider) {}

  /** Tenant repositories can coordinate their existing collection writes without exposing a raw Db. */
  async withTransaction<T>(fn: (session: ClientSession) => Promise<T>, options?: TransactionOptions & { timeoutMS?: number }): Promise<T> {
    const session = this.mongo.tenantDbForOrgStore().client.startSession();
    try { return await session.withTransaction(() => fn(session), options); }
    finally { await session.endSession(); }
  }


  /** Bind to one org's collections (writes + that org's own reads). Throws if no active org context (fail closed). */
  for(orgId: string | null | undefined): TenantRepo {
    if (!orgId) throw new ForbiddenException('no active org context — tenant data access refused');
    return new TenantRepo(this.mongo.tenantDbForOrgStore(), orgId);
  }

  /**
   * The set of org ids in `activeOrgId`'s subtree (ancestor-or-self), from the closure — for a parent reading
   * across its sub-orgs (the caller then reads/merges each TenantRepo, capped per design §4b). Fail-closed.
   */
  subtreeIds(activeOrgId: string | null | undefined, closure: ClosureRow[]): string[] {
    if (!activeOrgId) throw new ForbiddenException('no active org context — subtree resolution refused');
    return subtreeOf(activeOrgId, closure);
  }

  /** One TenantRepo per org in the active org's subtree (capped by the caller for live fan-out, §4b). */
  forSubtree(activeOrgId: string | null | undefined, closure: ClosureRow[]): TenantRepo[] {
    const db = this.mongo.tenantDbForOrgStore();
    return this.subtreeIds(activeOrgId, closure).map((id) => new TenantRepo(db, id));
  }

  /**
   * Provision an org's tenant collections + their indexes (codex: replace the SQL constraints we lost). The
   * unique indexes are scoped to the org's OWN collection (the collection IS the org), so no cross-org clause:
   * one account name per org, ONE default account per org, one cache row per Azure VM per org (codex B2).
   * Idempotent; index creation can't run inside a transaction so it's called AFTER createOrg's txn.
   */
  async provision(orgId: string): Promise<void> {
    const db = this.mongo.tenantDbForOrgStore();
    const accounts = db.collection(tenantCollectionName(orgId, 'accounts'));
    await accounts.createIndex({ name: 1 }, { unique: true });
    // at most ONE default account per org (partial unique — only rows with isDefault:true are constrained)
    await accounts.createIndex({ isDefault: 1 }, { unique: true, partialFilterExpression: { isDefault: true } });
    await db.collection(tenantCollectionName(orgId, 'vms')).createIndex({ azureId: 1 }, { unique: true }); // codex B2
    // Create-box duplicate-NAME gate, ATOMIC (create-box codex R3-B2): only wizard-created rows carry
    // createNameLock, so two CONCURRENT creates of the same name collide HERE inside the reservation txn
    // (→ 409), while MIRRORED rows (which may legitimately share a name across accounts/RGs) are untouched.
    await db.collection(tenantCollectionName(orgId, 'vms')).createIndex(
      { name: 1 },
      { unique: true, partialFilterExpression: { createNameLock: true } },
    );
    await db.collection(tenantCollectionName(orgId, 'cost')).createIndex({ monthKey: 1 });
    // At most ONE closed-month FINALIZER row per month (partial unique — only finalized account-rollups constrained),
    // so a concurrent/second-replica finalize can't write a duplicate (or a DIFFERENT settling total) for a month —
    // the loser catches the duplicate-key error and treats the month as already finalized (MtCostFinalizerService).
    await db.collection(tenantCollectionName(orgId, 'cost')).createIndex(
      { monthKey: 1, scope: 1, azureId: 1 },
      { unique: true, partialFilterExpression: { finalized: true } },
    );
    // M13 org-shared SSH keys (owner GATE-B 2026-07-10): dedupe by fingerprint within the org's OWN collection
    // (scope is always 'org' here) — unique so a concurrent double-save can't duplicate (codex).
    await db.collection(tenantCollectionName(orgId, 'ssh_keys')).createIndex({ fingerprint: 1 }, { unique: true });
    // BEYOND-SPOT C2 observe-for-cost: the immutable Azure vmId UUID is the identity — a unique index makes the
    // dedupe/idempotency atomic so two concurrent observe requests can NEVER create two rows for one VM (codex C2).
    await db.collection(tenantCollectionName(orgId, 'observed_vms')).createIndex({ vmInstanceId: 1 }, { unique: true });
    // M8 per-org invariants (design §2): one canonical domain per org; the in-flight-cert open-order index =
    // one open ACME order per cert (NOT `installed`, so a renewal can still start — design §2 codex-r2).
    // One LIVE document per domain — tombstones excluded (2026-09-19). The index used to cover `released` tombstones
    // too, so the same org could never register a domain it had released: a duplicate-key 500. The replacement is
    // created BEFORE the old one is dropped, so there is no moment without the rule (measured on 7.0: a partial index
    // on the same key pattern can sit beside the full one). Only "no such index" is ignored on the drop.
    const domainsColl = db.collection(tenantCollectionName(orgId, 'domains'));
    await domainsColl.createIndex(
      { domain: 1 },
      { unique: true, name: 'domain_live_unique', partialFilterExpression: { ownership: { $in: [...LIVE_DOMAIN_OWNERSHIP] } } },
    );
    await domainsColl.dropIndex('domain_1').catch((err: unknown) => {
      const code = (err as { code?: unknown })?.code;
      if (code === 27 || code === 26) return; // IndexNotFound / NamespaceNotFound
      throw err;
    });
    await db.collection(tenantCollectionName(orgId, 'cert_orders')).createIndex(
      { domainId: 1, accountId: 1, certName: 1 },
      { unique: true, partialFilterExpression: { state: { $in: ['requested', 'dns01_pending', 'ready', 'installing'] } } },
    );
    // M11 observability per-org invariants (design §2): SLO target/state rows are keyed by their _id (kind / subject),
    // so MongoDB's IMPLICIT unique _id index already enforces one row per kind/subject — declaring a unique _id index is
    // redundant AND rejected by Mongo ("the field 'unique' is not valid for an _id index specification"), which would
    // break startup index-reconciliation for every org. The `slo_state` TTL on `lastSeenAt` is the per-box drift
    // bounded-growth backstop (the evaluator also prunes rows for boxes gone from the mirror — §3.1).
    await db.collection(tenantCollectionName(orgId, 'slo_state')).createIndex({ lastSeenAt: 1 }, { expireAfterSeconds: 90 * 86_400 });
    await db.collection(tenantCollectionName(orgId, 'export_audit')).createIndex({ at: 1 });
    // M9 idle per-org invariants (m9-idle-autostop-DESIGN §1.1): `idle_state` is one doc per VM (`_id == vmId`) and
    // `idle_policy` is keyed by `_id` ('org-default' | vmId) — Mongo's IMPLICIT unique `_id` index already enforces
    // one row per VM/scope, so NO unique `_id` index is declared (declaring `{_id:1}{unique:true}` is rejected by
    // Mongo and breaks startup index-reconciliation — the M11 regression). `idle_signals` is the append-only ring
    // read back as the per-VM timeline (`find({vmId}).sort({seq})` — idle-store.ts), so it gets a `{ vmId: 1, seq: -1 }`
    // lookup index. (No TTL here: `receivedAtMs` is an epoch-MS NUMBER, not a BSON Date — a TTL index on a numeric
    // field is silently ignored by Mongo, so retention/bounded-growth is the service's ring concern, not a no-op TTL.)
    await db.collection(tenantCollectionName(orgId, 'idle_signals')).createIndex({ vmId: 1, seq: -1 });
    // M8 outbox scan index (U6/codex-r2, 2026-07-27). Rows are written `pending` and stay pending until a relay has
    // had the event ACCEPTED by a broker — there is no relay yet, so today this collection only grows. Two reasons
    // the index goes in NOW rather than with the relay: the relay's only query is "oldest pending first", which is a
    // collection scan without it (and by then the collection is large); and the BACKLOG PROBE that makes the growth
    // visible (`MtDomainsService.outboxBacklog`) runs the same query today. Deliberately NOT a TTL: expiring an
    // unsent row would convert bounded storage into silent event loss (§1.1) — only an ACKNOWLEDGED row may be aged out.
    await db.collection(tenantCollectionName(orgId, 'outbox')).createIndex({ state: 1, createdAt: 1 });
    await db.collection(tenantCollectionName(orgId, 'outbox')).createIndex({ state: 1, 'relay.nextAttemptAt': 1, createdAt: 1 });
    // LIFE-1: at most ONE open delete per box (the acceptance transaction relies on this partial unique index), and the
    // reads the "Box operations" card, account removal and the automatic retry make.
    const boxOps = db.collection(tenantCollectionName(orgId, 'vm_operations'));
    await boxOps.createIndex({ boxId: 1 }, { unique: true, partialFilterExpression: { open: true }, name: 'one_open_operation_per_box' });
    await boxOps.createIndex({ accountId: 1, open: 1 });
    await boxOps.createIndex({ open: 1, updatedAt: -1 });
    await boxOps.createIndex({ vmId: 1 }); // the discovery tombstone (vmWasDeletedByApp)
    // `audit` indexes (2026-09-19, findings `audit-collection-has-no-index` + L02). The collection had NONE, so every
    // read below was a scan that grows with the tenant's whole history. Each index is one of the repo's actual query
    // shapes (audit.repo.ts), not a guess: newest-first feeds · one VM's timeline and the cost reconstruction's
    // power events · by-action feeds · and the replay lookup that makes an event-derived append find a row written
    // by the pre-2026-09-10 code under a random id. That last one is PARTIAL on `providerEventId`, because only a
    // cloud-reported fact can be replayed — a user's action has no such id and must never be deduplicated.
    const audit = db.collection(tenantCollectionName(orgId, 'audit'));
    await audit.createIndex({ createdAt: -1 });
    await audit.createIndex({ vmAzureId: 1, createdAt: -1 });
    await audit.createIndex({ action: 1, createdAt: -1 });
    await audit.createIndex(
      { providerEventId: 1, action: 1, vmAzureId: 1 },
      { partialFilterExpression: { providerEventId: { $exists: true } } },
    );
    // UI-P1-003 wave 8: a person's own chats newest first; messages in order; retention by TTL (`expiresAt` is set from the
    // org's retention setting at every write, so a chat lives that long after its LAST message).
    const assistantThreads = db.collection(tenantCollectionName(orgId, 'assistant_threads'));
    await assistantThreads.createIndex({ ownerUserId: 1, updatedAt: -1 });
    await assistantThreads.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    const assistantMessages = db.collection(tenantCollectionName(orgId, 'assistant_messages'));
    await assistantMessages.createIndex({ threadId: 1, seq: 1 }, { unique: true });
    await assistantMessages.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    const directoryHistory = db.collection(tenantCollectionName(orgId, 'azure_directory_history'));
    await directoryHistory.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await directoryHistory.createIndex({ userId: 1, expiresAt: 1 });
    const interactiveMetrics = db.collection(tenantCollectionName(orgId, 'azure_interactive_attempts'));
    await interactiveMetrics.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await interactiveMetrics.createIndex({ metricVersion: 1, startedAt: 1, _id: 1 });
    await db.collection(tenantCollectionName(orgId, 'express_attempts')).createIndex({ metricVersion: 1, startedAt: 1, _id: 1 });
    // LIVE-F2: the key is the _id (subscription|region), so one record per pair is the _id's own uniqueness. The
    // create screen reads the refused ones of a set of subscriptions; a record expires 180 days after its last answer
    // (`lastOutcomeAt` is a BSON Date stamped by the database, so the TTL index is real, unlike a numeric field).
    const regionRefusals = db.collection(tenantCollectionName(orgId, 'region_refusals'));
    await regionRefusals.createIndex({ subscriptionId: 1, lastOutcome: 1 });
    await regionRefusals.createIndex({ lastOutcomeAt: 1 }, { expireAfterSeconds: REGION_REFUSAL_RETENTION_SECONDS });
    // REQ-BOX-TEMPLATE: one template per name (compared lower-cased) and one per journaled save id; one hold per kept-disk
    // INSTANCE (ids lower-cased); one tombstone per create request id. The account/expiry lookups are the sweeper's and
    // the account-removal refusal's.
    const boxTemplates = db.collection(tenantCollectionName(orgId, 'box_templates'));
    await boxTemplates.createIndex({ nameLower: 1 }, { unique: true });
    await boxTemplates.createIndex({ requestId: 1 }, { unique: true });
    const keptDiskHolds = db.collection(tenantCollectionName(orgId, 'kept_disk_holds'));
    await keptDiskHolds.createIndex({ diskIdLower: 1, instanceId: 1 }, { unique: true });
    await keptDiskHolds.createIndex({ accountId: 1 });
    await keptDiskHolds.createIndex({ expiresAt: 1 });
    // the attempt row IS the attempt record: at most one row per journaled create id (partial — id-less creates and
    // every mirrored row carry no `createRequestId` and are not constrained)
    await db.collection(tenantCollectionName(orgId, 'vms')).createIndex(
      { createRequestId: 1 },
      { unique: true, partialFilterExpression: { createRequestId: { $type: 'string' } }, name: 'one_row_per_create_request_id' },
    );
    const createTombstones = db.collection(tenantCollectionName(orgId, 'create_tombstones'));
    await createTombstones.createIndex({ requestId: 1 }, { unique: true });
    await createTombstones.createIndex({ accountId: 1, state: 1 });
    const notificationEvents = db.collection(tenantCollectionName(orgId, 'notification_stream_events'));
    await notificationEvents.createIndex({ epoch: 1, seq: 1 }, { unique: true });
    await notificationEvents.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    // One index-build command per collection preserves all constraints while avoiding
    // a separate replicated round trip for every index during first-write provisioning.
    const stopIndexes: Partial<Record<TenantCollection, IndexDescription[]>> = {
      stop_resource_heads: [
        { key: { policyPending: 1, _id: 1 }, name: 'policyPending_1__id_1' },
        { key: { retentionPending: 1, _id: 1 }, name: 'retentionPending_1__id_1' },
        { key: { rebindPending: 1, _id: 1 }, name: 'rebindPending_1__id_1' },
      ],
      stop_history: [
        { key: { accountId: 1, resourceId: 1, from: 1, until: 1 }, name: 'accountId_1_resourceId_1_from_1_until_1' },
      ],
      stop_evidence: [
        { key: { groupId: 1, ingestSeq: 1 }, name: 'groupId_1_ingestSeq_1', unique: true },
        { key: { receivedAt: 1 }, name: 'receivedAt_1' },
        { key: { accountId: 1, resourceId: 1, _id: 1 }, name: 'accountId_1_resourceId_1__id_1' },
      ],
      stop_assignments: [
        { key: { groupId: 1, _id: 1 }, name: 'groupId_1__id_1' },
        { key: { groupId: 1, arrivalAt: 1, arrivalGroup: 1, arrivalSeq: 1, _id: 1 }, name: 'groupId_1_arrivalAt_1_arrivalGroup_1_arrivalSeq_1__id_1' },
      ],
      stop_transfers: [
        { key: { evidenceId: 1, assignmentVersion: 1 }, name: 'evidenceId_1_assignmentVersion_1', unique: true },
        { key: { state: 1, 'from.groupId': 1, _id: 1 }, name: 'state_1_from.groupId_1__id_1' },
        { key: { state: 1, 'to.groupId': 1, _id: 1 }, name: 'state_1_to.groupId_1__id_1' },
        { key: { accountId: 1, resourceId: 1, state: 1, historyVersion: 1 }, name: 'accountId_1_resourceId_1_state_1_historyVersion_1' },
      ],
      stop_groups: [
        { key: { accountId: 1, resourceId: 1, transferPending: 1, _id: 1 }, name: 'accountId_1_resourceId_1_transferPending_1__id_1' },
        { key: { pending: 1, dueAt: 1 }, name: 'pending_1_dueAt_1' },
        { key: { pending: 1, transferPending: 1, _id: 1 }, name: 'pending_1_transferPending_1__id_1' },
      ],
      stop_transfer_candidates: [
        { key: { batchId: 1, groupId: 1 }, name: 'batchId_1_groupId_1', unique: true },
      ],
      stop_timeline: [
        { key: { groupId: 1, generation: 1 }, name: 'groupId_1_generation_1', unique: true },
      ],
      stop_revision_identities: [
        { key: { groupId: 1, episodeKey: 1, revision: 1 }, name: 'groupId_1_episodeKey_1_revision_1', unique: true },
      ],
      stop_transfer_batches: [
        { key: { phase: 1, _id: 1 }, name: 'phase_1__id_1' },
      ],
      stop_jobs: [
        { key: { groupId: 1, generation: 1 }, name: 'groupId_1_generation_1', unique: true },
      ],
      stop_input_pages: [
        { key: { jobId: 1, page: 1 }, name: 'jobId_1_page_1', unique: true },
      ],
      stop_structure_items: [
        { key: { jobId: 1, evidenceKey: 1 }, name: 'jobId_1_evidenceKey_1', unique: true },
        { key: { jobId: 1, occurredMs: 1, rank: 1, evidenceKey: 1 }, name: 'jobId_1_occurredMs_1_rank_1_evidenceKey_1' },
      ],
      stop_partitions: [
        { key: { jobId: 1, firstMs: 1, firstRank: 1, firstKey: 1 }, name: 'jobId_1_firstMs_1_firstRank_1_firstKey_1' },
        { key: { jobId: 1, key: 1 }, name: 'jobId_1_key_1', unique: true },
      ],
      stop_members: [
        { key: { jobId: 1, evidenceKey: 1 }, name: 'jobId_1_evidenceKey_1', unique: true },
        { key: { jobId: 1, partitionId: 1, occurredMs: 1, rank: 1, evidenceKey: 1 }, name: 'jobId_1_partitionId_1_occurredMs_1_rank_1_evidenceKey_1' },
      ],
      stop_key_records: [
        { key: { epoch: 1, key: 1 }, name: 'epoch_1_key_1', unique: true },
        { key: { epoch: 1, live: 1, state: 1, timerMs: 1, key: 1 }, name: 'epoch_1_live_1_state_1_timerMs_1_key_1' },
      ],
      stop_predecessors: [
        { key: { jobId: 1, key: 1, predKey: 1 }, name: 'jobId_1_key_1_predKey_1', unique: true },
        { key: { jobId: 1, predKey: 1 }, name: 'jobId_1_predKey_1' },
      ],
      stop_absorbers: [
        { key: { jobId: 1, parent: 1, keySeq: 1 }, name: 'jobId_1_parent_1_keySeq_1' },
      ],
      stop_revisions: [
        { key: { epoch: 1, key: 1, seq: 1 }, name: 'epoch_1_key_1_seq_1', unique: true },
      ],
      stop_effects: [
        { key: { sourceId: 1, ordinal: 1 }, name: 'sourceId_1_ordinal_1', unique: true },
        { key: { groupId: 1, state: 1 }, name: 'groupId_1_state_1' },
      ],
      stop_retention_checkpoints: [
        { key: { groupId: 1, checkedAt: 1 }, name: 'groupId_1_checkedAt_1' },
      ],
      stop_publications: [
        { key: { groupId: 1, sequenceStart: 1 }, name: 'groupId_1_sequenceStart_1' },
      ],
    };
    for (const [name, indexes] of Object.entries(stopIndexes)) {
      await db.collection(tenantCollectionName(orgId, name as TenantCollection)).createIndexes(indexes);
    }
    this.provisioned.add(orgId);
  }

  /**
   * SELF-HEALING provisioning (codex): ensure an org's tenant indexes before its FIRST write through ANY path —
   * not just POST /orgs. Memoized per process (idempotent createIndex, but skip the round-trip once ensured), so
   * a bootstrap/sub-org/worker write, or a recovery after a post-createOrg provision failure, can never write
   * into an unindexed (constraint-less) collection. Every repo write calls this.
   */
  async ensureProvisioned(orgId: string): Promise<void> {
    if (this.provisioned.has(orgId)) return;
    await this.provision(orgId);
  }

  /**
   * THE AMBIGUITY SCAN (design §13.9, OP-10/OP-20): does ANY organization other than `exceptOrgId` record this machine in
   * its mirror — a row for this resource id (case-insensitive) or for this instance id? One internal answer, never an
   * identity: `'none'` (every organization was read), `'found'`, or `'unknown'` (the scan could not finish). Callers
   * treat `found` and `unknown` the same way, so the answer discloses at most one existence bit.
   *
   * Limits: organizations are read `pageSize` (50) at a time through `pager` (every organization INCLUDING suspended
   * ones — the caller passes `OrgService.listOrgIdsPage`, not `listActiveOrgIds`), under one `deadlineMs` (10 s) for the
   * whole scan; above `maxOrgs` (2 000) organizations, or past the deadline, or on any read error, it FAILS CLOSED
   * (`unknown`). With no instance id on either side the match is on the resource id only and `instanceIdKnown` is false,
   * which the caller states. Each organization is read by its own physical collection; the filters name the two keys
   * only, so nothing else about a foreign row is read.
   */
  async scanMirrorsFor(
    azureId: string, instanceId: string | null | undefined, exceptOrgId: string,
    pager: (afterId: string | undefined, limit: number, maxTimeMS: number) => Promise<string[]>,
    opts: { pageSize?: number; deadlineMs?: number; maxOrgs?: number; now?: () => number } = {},
  ): Promise<{ result: 'none' | 'found' | 'unknown'; instanceIdKnown: boolean; orgsScanned: number; failure?: string }> {
    const pageSize = opts.pageSize ?? 50;
    const deadline = (opts.now ?? Date.now)() + (opts.deadlineMs ?? 10_000);
    const maxOrgs = opts.maxOrgs ?? 2_000;
    const now = opts.now ?? Date.now;
    const instanceIdKnown = typeof instanceId === 'string' && instanceId.length > 0;
    const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const byResource = { azureId: { $regex: `^${escape(azureId)}$`, $options: 'i' } };
    const filter = instanceIdKnown ? { $or: [byResource, { vmId: { $regex: `^${escape(instanceId as string)}$`, $options: 'i' } }] } : byResource;
    let scanned = 0;
    try {
      let after: string | undefined;
      for (;;) {
        if (now() >= deadline) return { result: 'unknown', instanceIdKnown, orgsScanned: scanned };
        const page = await pager(after, pageSize, Math.max(1, Math.floor(deadline - now())));
        if (now() >= deadline) return { result: 'unknown', instanceIdKnown, orgsScanned: scanned };
        if (page.length === 0) return { result: 'none', instanceIdKnown, orgsScanned: scanned };
        for (const orgId of page) {
          scanned++;
          if (scanned > maxOrgs) return { result: 'unknown', instanceIdKnown, orgsScanned: scanned };
          if (now() >= deadline) return { result: 'unknown', instanceIdKnown, orgsScanned: scanned };
          if (orgId === exceptOrgId) continue;
          const hit = await this.for(orgId).collection('vms').countDocuments(filter as never, { limit: 1, maxTimeMS: Math.max(1, Math.floor(deadline - now())) });
          if (now() >= deadline) return { result: 'unknown', instanceIdKnown, orgsScanned: scanned };
          if (hit > 0) return { result: 'found', instanceIdKnown, orgsScanned: scanned };
        }
        after = page[page.length - 1];
        if (page.length < pageSize) return { result: 'none', instanceIdKnown, orgsScanned: scanned };
      }
    } catch (e) {
      // fail closed, and say why: the caller logs `failure` (it never reaches the requester)
      return { result: 'unknown', instanceIdKnown, orgsScanned: scanned, failure: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Integrity check (design §4.5, codex integrity job): assert NO doc in an org's tenant collections carries a
   * different `orgId` than the collection it lives in. The collection boundary already prevents cross-org
   * READS; this catches a coding MISROUTE (a write that built the wrong collection name) — a loud signal, run
   * periodically / in tests. Returns the violating collections (empty = clean).
   */
  async checkIntegrity(orgId: string): Promise<Array<{ collection: string; misplaced: number }>> {
    const db = this.mongo.tenantDbForOrgStore();
    const violations: Array<{ collection: string; misplaced: number }> = [];
    for (const coll of TENANT_COLLECTIONS) {
      const name = tenantCollectionName(orgId, coll);
      const misplaced = await db.collection(name).countDocuments({ orgId: { $ne: orgId } });
      if (misplaced > 0) violations.push({ collection: name, misplaced });
    }
    return violations;
  }
}
