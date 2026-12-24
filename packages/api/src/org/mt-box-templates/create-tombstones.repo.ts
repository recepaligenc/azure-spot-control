import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import type { CreateTombstoneDoc, TombstoneAppend } from './box-template.types';
import { newTombstoneDoc, type NewTombstone } from './tombstone-doc';

export const isDup = (err: unknown): boolean => (err as { code?: number } | null)?.code === 11000;

export type { NewTombstone };

/**
 * Per-org create tombstones (`o_<orgId>_create_tombstones`, unique `{requestId}`). They never expire (design §5, last row):
 * a tombstone is what lets a replay of a removed attempt say WHY it is gone instead of starting a second machine.
 */
@Injectable()
export class CreateTombstonesRepo extends OrgScopedRepo<CreateTombstoneDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'create_tombstones';

  async findByRequestId(ctx: OrgContext, requestId: string, session?: ClientSession): Promise<CreateTombstoneDoc | null> {
    const doc = (await this.coll(ctx).findOne({ requestId } as never, session ? { session } : undefined)) as CreateTombstoneDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  private build(ctx: OrgContext, t: NewTombstone): CreateTombstoneDoc {
    return newTombstoneDoc(ctx.orgId, t);
  }

  /**
   * Write a tombstone. IDEMPOTENT per request id: an existing tombstone is kept (the first reason is the truth) — except a
   * RESOLVED `reaped-unresolved` record, which a new reap re-opens. Returns the stored document.
   */
  async write(ctx: OrgContext, t: NewTombstone, session?: ClientSession): Promise<CreateTombstoneDoc> {
    await this.ensureProvisioned(ctx);
    const doc = this.build(ctx, t);
    try {
      await this.coll(ctx).insertOne(doc as never, session ? { session } : undefined);
      return doc;
    } catch (err) {
      if (!isDup(err)) throw err;
      if (session) throw err; // inside a transaction a duplicate aborts it; the caller decides
      const existing = await this.findByRequestId(ctx, t.requestId);
      if (!existing) throw err;
      if (existing.state === 'reaped-unresolved' && existing.resolved && t.state === 'reaped-unresolved') {
        await this.coll(ctx).updateOne(
          { _id: existing._id } as never,
          { $set: { resolved: false, createProgress: t.createProgress, payloadHash: t.payloadHash } } as never,
        );
        return (await this.findByRequestId(ctx, t.requestId)) ?? existing;
      }
      return existing;
    }
  }

  /** Several tombstones in the caller's transaction (account removal). Existing ids are left alone. */
  async writeManyInSession(ctx: OrgContext, items: NewTombstone[], session: ClientSession): Promise<number> {
    if (items.length === 0) return 0;
    const coll = this.coll(ctx);
    let written = 0;
    for (const t of items) {
      const exists = await coll.countDocuments({ requestId: t.requestId } as never, { session });
      if (exists > 0) continue;
      await coll.insertOne(this.build(ctx, t) as never, { session });
      written += 1;
    }
    return written;
  }

  /** Append a late fact to a `reaped-unresolved` record (late operation result, a discovery, the operator's check). */
  async append(ctx: OrgContext, requestId: string, entry: TombstoneAppend): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { requestId, state: 'reaped-unresolved' } as never,
      { $push: { appends: entry } } as never,
    );
    return r.matchedCount === 1;
  }

  async markResolved(ctx: OrgContext, requestId: string, entry: TombstoneAppend, snapshot?: CreateTombstoneDoc): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { requestId, state: 'reaped-unresolved', ...(snapshot ? { $expr: { $eq: ['$$ROOT', { $literal: snapshot }] } } : {}) } as never,
      { $set: { resolved: true }, $push: { appends: entry } } as never,
    );
    return r.matchedCount === 1;
  }

  /**
   * Close a still-open `reaped-unresolved` record (compare-and-set): true only for the caller that actually closed it, so of two
   * concurrent operator presses exactly one writes the append (and the audit row that follows it).
   */
  async closeIfOpen(ctx: OrgContext, requestId: string, entry: TombstoneAppend): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { requestId, state: 'reaped-unresolved', resolved: { $ne: true } } as never,
      { $set: { resolved: true }, $push: { appends: entry } } as never,
    );
    return r.modifiedCount === 1;
  }

  /** Unresolved `reaped-unresolved` records of an account — what refuses its removal (F1-04). */
  async countUnresolvedForAccount(ctx: OrgContext, accountId: string, session?: ClientSession): Promise<number> {
    return this.coll(ctx).countDocuments({ accountId, state: 'reaped-unresolved', resolved: { $ne: true } } as never, session ? { session } : undefined);
  }

  async listUnresolved(ctx: OrgContext): Promise<CreateTombstoneDoc[]> {
    const docs = (await this.coll(ctx).find({ state: 'reaped-unresolved', resolved: { $ne: true } } as never).sort({ createdAt: -1 } as never).limit(200).toArray()) as CreateTombstoneDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d));
  }
}
