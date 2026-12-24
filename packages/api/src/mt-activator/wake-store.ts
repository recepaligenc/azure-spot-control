import { ForbiddenException, Injectable } from '@nestjs/common';
import type { Collection, Db, Document } from 'mongodb';
import { type TenantDbProvider } from '../org/org-store';

/**
 * The narrow, named per-org store seam for the Wake (M6) context (§3.6) — the isolation choke point for M6's two
 * NEW collections (`wake_intents`, `host_registry`, design §2). It mirrors `OrgStore.for(orgId)` EXACTLY at
 * runtime (same tenant Db, same `o_<orgId>_*` namespace = the tenant boundary, fail-closed without an org id);
 * the seam exists so M6's logic is unit-testable WITHOUT standing Mongo and WITHOUT editing the shared
 * `org-store.ts` whitelist here — exactly the convention mt-idle established (avoids an integration-stage
 * collision on the shared file; the `TENANT_COLLECTIONS` + provision-index wiring is REPORTED, not applied).
 *
 * Isolation is identical to OrgStore: the collection NAME carries the org id, so a query can only ever name the
 * caller's org's collection; an unsafe org id is REFUSED (no namespace injection); no active org → ForbiddenException.
 */
export const WAKE_COLLECTIONS = ['wake_intents', 'host_registry', 'domain_projection', 'domain_projection_events'] as const;
export type WakeCollection = (typeof WAKE_COLLECTIONS)[number];

// Same shape as org-store's SAFE_ORG_ID — a bad id must never inject a path-like namespace (`o_../x`).
const SAFE_ORG_ID = /^[a-z0-9]+$/i;

/** The physical collection name for an org's wake data. Throws on an unsafe id / unknown collection (no injection). */
export function wakeCollectionName(orgId: string, coll: WakeCollection): string {
  if (!orgId || !SAFE_ORG_ID.test(orgId)) throw new Error('refusing to build a wake collection name from an unsafe org id');
  if (!WAKE_COLLECTIONS.includes(coll)) throw new Error('unknown wake collection');
  const name = `o_${orgId}_${coll}`;
  if (name.length > 200) throw new Error('tenant collection name too long');
  return name;
}

/** One org's wake collections — bound by collection NAME (the tenant boundary). Cannot reach another org. */
export class WakeOrgRepo {
  constructor(
    private readonly db: Db,
    public readonly orgId: string,
  ) {}

  collection<T extends Document = Document>(coll: WakeCollection): Collection<T> {
    return this.db.collection<T>(wakeCollectionName(this.orgId, coll));
  }

  /** Stamp the owning org on a doc before insert (defense-in-depth integrity marker, §4.5). */
  stamp<T extends Document>(doc: T): T & { orgId: string } {
    return { ...doc, orgId: this.orgId };
  }
}

/** The choke point: the ONLY way to reach an org's wake collections. Fail-closed without an org id. */
export interface WakeStore {
  for(orgId: string | null | undefined): WakeOrgRepo;
}
export const WAKE_STORE = Symbol('WAKE_STORE');

/** The default impl — `OrgStore` at runtime (same tenant Db). Provisions the §4.1 indexes on first use per org. */
@Injectable()
export class DefaultWakeStore implements WakeStore {
  private readonly provisioned = new Set<string>();

  constructor(private readonly mongo: TenantDbProvider) {}

  for(orgId: string | null | undefined): WakeOrgRepo {
    if (!orgId) throw new ForbiddenException('no active org context — wake data access refused');
    return new WakeOrgRepo(this.mongo.tenantDbForOrgStore(), orgId);
  }

  /**
   * Provision the wake collections' indexes (design §4.1): the UNIQUE PARTIAL index on `dedupeKey` over the ACTIVE
   * wake states (one open wake per box — terminal states leave the active set), plus the box/account lookups.
   * Idempotent; memoized per process. Called before the first dedupe-insert through any path.
   */
  async ensureProvisioned(orgId: string): Promise<void> {
    if (this.provisioned.has(orgId)) return;
    const db = this.mongo.tenantDbForOrgStore();
    const intents = db.collection(wakeCollectionName(orgId, 'wake_intents'));
    await intents.createIndex(
      { dedupeKey: 1 },
      { unique: true, partialFilterExpression: { state: { $in: ['requested', 'pending_override', 'override_written', 'starting', 'blocked'] } } },
    );
    await intents.createIndex({ boxAzureId: 1 });
    await intents.createIndex({ wakeRequestId: 1 });
    await db.collection(wakeCollectionName(orgId, 'host_registry')).createIndex({ boxAzureId: 1 });
    await db.collection(wakeCollectionName(orgId, 'host_registry')).createIndex({ accountId: 1, registryVersion: -1 });
    await db.collection(wakeCollectionName(orgId, 'domain_projection')).createIndex({ accountId: 1 });
    await db.collection(wakeCollectionName(orgId, 'domain_projection_events')).createIndex({ state: 1, nextAttemptAt: 1 });
    this.provisioned.add(orgId);
  }
}
