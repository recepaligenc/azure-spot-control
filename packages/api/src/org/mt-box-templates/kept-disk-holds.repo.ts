import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import type { KeptDiskHoldDoc } from './box-template.types';

/**
 * Per-org kept-disk holds (`o_<orgId>_kept_disk_holds`). The unique `{diskIdLower, instanceId}` index is the "one holder
 * per disk instance" rule — a hold exists only while held, so releasing one deletes its document. Every id is stored
 * lower-cased (Azure ids compare case-insensitively).
 */
@Injectable()
export class KeptDiskHoldsRepo extends OrgScopedRepo<KeptDiskHoldDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'kept_disk_holds';

  /** Insert a hold; a second holder of the same disk instance fails with a duplicate-key error. */
  async insertHold(ctx: OrgContext, doc: KeptDiskHoldDoc, session?: ClientSession): Promise<KeptDiskHoldDoc> {
    await this.ensureProvisioned(ctx);
    await this.coll(ctx).insertOne(doc as never, session ? { session } : undefined);
    return doc;
  }

  async getInSession(ctx: OrgContext, holdId: string, session: ClientSession): Promise<KeptDiskHoldDoc | null> {
    const doc = (await this.coll(ctx).findOne({ _id: holdId } as never, { session })) as KeptDiskHoldDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  async findByDisk(ctx: OrgContext, diskId: string, instanceId: string): Promise<KeptDiskHoldDoc | null> {
    const doc = (await this.coll(ctx).findOne({ diskIdLower: diskId.toLowerCase(), instanceId } as never)) as KeptDiskHoldDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  /** Every hold on a disk id, whatever the instance — the Kept disks card's "held by …" line. */
  async listForDisk(ctx: OrgContext, diskId: string): Promise<KeptDiskHoldDoc[]> {
    const docs = (await this.coll(ctx).find({ diskIdLower: diskId.toLowerCase() } as never).toArray()) as KeptDiskHoldDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d));
  }

  async listForAccount(ctx: OrgContext, accountId: string): Promise<KeptDiskHoldDoc[]> {
    const docs = (await this.coll(ctx).find({ accountId } as never).toArray()) as KeptDiskHoldDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d));
  }

  async countForAccount(ctx: OrgContext, accountId: string, session?: ClientSession): Promise<number> {
    return this.coll(ctx).countDocuments({ accountId } as never, session ? { session } : undefined);
  }

  /** Holds past their `expiresAt` — candidates for the sweeper to SETTLE (expiry alone never releases). */
  async listDue(ctx: OrgContext, now: Date, limit = 100): Promise<KeptDiskHoldDoc[]> {
    const docs = (await this.coll(ctx).find({ expiresAt: { $lte: now } } as never).sort({ expiresAt: 1 } as never).limit(limit).toArray()) as KeptDiskHoldDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d));
  }

  async currentGeneration(ctx: OrgContext, holdId: string): Promise<number | null> {
    const doc = (await this.coll(ctx).findOne({ _id: holdId } as never, { projection: { generation: 1 } })) as { generation: number } | null;
    return doc ? doc.generation : null;
  }

  /** Set `submittedAt` durably BEFORE the Azure call — only for the generation the writer holds. */
  async markSubmitted(ctx: OrgContext, holdId: string, generation: number, at: Date): Promise<boolean> {
    const r = await this.coll(ctx).updateOne({ _id: holdId, generation } as never, { $set: { submittedAt: at } } as never);
    return r.matchedCount === 1;
  }

  async setLastRequest(ctx: OrgContext, holdId: string, outcome: 'unsent' | 'possibly-sent'): Promise<void> {
    await this.coll(ctx).updateOne({ _id: holdId } as never, { $set: { lastRequest: outcome } } as never);
  }

  /** ALWAYS permitted, even when the generation has moved: a resumed writer must not be able to hide an in-flight operation. */
  async appendOperation(ctx: OrgContext, holdId: string, url: string, at: Date): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { _id: holdId, 'operations.url': { $ne: url } } as never,
      { $push: { operations: { url, recordedAt: at } } } as never,
    );
    return r.matchedCount === 1;
  }

  /** Take ownership: bump the generation iff it is still `expected`. Returns the new generation, or null when someone else did. */
  async bumpGeneration(ctx: OrgContext, holdId: string, expected: number): Promise<number | null> {
    const r = await this.coll(ctx).updateOne({ _id: holdId, generation: expected } as never, { $inc: { generation: 1 } } as never);
    return r.modifiedCount === 1 ? expected + 1 : null;
  }

  async markDoNotReuse(ctx: OrgContext, holdId: string): Promise<void> {
    await this.coll(ctx).updateOne({ _id: holdId } as never, { $set: { doNotReuse: true } } as never);
  }

  /** Release = delete the hold. `generation` (when given) makes the delete conditional on still owning it. */
  async deleteHold(ctx: OrgContext, holdId: string, opts: { generation?: number; session?: ClientSession } = {}): Promise<boolean> {
    const filter: Record<string, unknown> = { _id: holdId };
    if (opts.generation !== undefined) filter.generation = opts.generation;
    const r = await this.coll(ctx).deleteOne(filter as never, opts.session ? { session: opts.session } : undefined);
    return r.deletedCount === 1;
  }
}
