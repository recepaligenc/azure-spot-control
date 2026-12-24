import type { Document } from 'mongodb';
import { OrgStore, type TenantCollection } from '../org-store';
import type { OrgContext } from '../org.service';

/**
 * Base for a PER-ORG tenant-data repository — all CRUD goes through OrgStore, so it can only ever touch the
 * CALLER's `o_<orgId>_<collection>` collection (physical isolation). Subclasses set `collectionName` and add any
 * domain-specific create logic. This is the one place every re-platformed store inherits its isolation from.
 */
export abstract class OrgScopedRepo<T extends Document & { _id: string; orgId: string }> {
  protected abstract readonly collectionName: TenantCollection;

  constructor(protected readonly orgStore: OrgStore) {}

  /** Bound to the caller's org collection only — isolation is by the collection name, resolved from ctx.orgId. */
  protected coll(ctx: OrgContext) {
    return this.orgStore.for(ctx.orgId).collection<T>(this.collectionName);
  }

  /**
   * Defense-in-depth tripwire: a doc living in the caller's `o_<orgId>_<collection>` collection whose OWN `orgId`
   * field disagrees with the caller is a filed-in-the-wrong-collection isolation-invariant violation (a migration /
   * import / restore bug — never reachable through the normal write path, which stamps `orgId` from ctx). It MUST
   * NEVER be returned: a credential-bearing consumer downstream builds an org-scoped path from `doc.orgId` (e.g. the
   * per-account Vault path `orgs/<doc.orgId>/accounts/<id>`), so a misfiled doc would resolve ANOTHER tenant's secret.
   * The collection name is the real boundary; this stamp is the tripwire that fails LOUD when the two disagree (§5.2).
   */
  protected assertOrgStamp(ctx: OrgContext, doc: T): T {
    if (doc.orgId !== ctx.orgId) {
      throw new Error(
        `org-isolation invariant violated: a ${this.collectionName} doc in org ${ctx.orgId}'s collection carries orgId ${doc.orgId}`,
      );
    }
    return doc;
  }

  async list(ctx: OrgContext): Promise<T[]> {
    const docs = (await this.coll(ctx).find({}).toArray()) as T[]; // T extends {_id} → WithId<T> ≡ T at runtime
    return docs.map((d) => this.assertOrgStamp(ctx, d)); // every returned doc is proven to belong to the caller's org
  }

  /** Get by id WITHIN the caller's org — a cross-org id isn't in this collection → null (not a leak). A doc whose
   *  own `orgId` disagrees with the caller (misfiled) is rejected loud, never returned (see `assertOrgStamp`). */
  async get(ctx: OrgContext, id: string): Promise<T | null> {
    const doc = (await this.coll(ctx).findOne({ _id: id } as never)) as T | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  async remove(ctx: OrgContext, id: string): Promise<boolean> {
    return (await this.coll(ctx).deleteOne({ _id: id } as never)).deletedCount === 1;
  }

  /** Ensure the org's tenant indexes exist before a write (self-healing, codex) — call before every write path. */
  protected ensureProvisioned(ctx: OrgContext): Promise<void> {
    return this.orgStore.ensureProvisioned(ctx.orgId);
  }

  /** Insert an already-built, org-stamped doc into the caller's collection (provisions indexes first). */
  protected async insert(ctx: OrgContext, doc: T): Promise<T> {
    await this.ensureProvisioned(ctx);
    await this.coll(ctx).insertOne(doc as never);
    return doc;
  }
}
