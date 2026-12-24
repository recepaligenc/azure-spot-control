import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import type { BoxTemplateDoc } from './box-template.types';

/** Duplicate-key error code of MongoDB. */
const DUPLICATE_KEY = 11000;
export const isDuplicateKey = (err: unknown): boolean => (err as { code?: number } | null)?.code === DUPLICATE_KEY;

/** Which unique key a duplicate-key error on `box_templates` hit. */
export function duplicateOn(err: unknown): 'nameLower' | 'requestId' | 'other' {
  const text = `${(err as { message?: string }).message ?? ''} ${JSON.stringify((err as { keyPattern?: unknown }).keyPattern ?? {})}`;
  if (/nameLower/.test(text)) return 'nameLower';
  if (/requestId/.test(text)) return 'requestId';
  return 'other';
}

/**
 * Per-org template repository (`o_<orgId>_box_templates`). A template version is IMMUTABLE once written: the only
 * mutations are the rename (`name`/`nameLower`, the version stays), the append-only `source.deleteOperationIds`, and the
 * single-use kept-disk `reference` compare-and-set below. Every read is stamp-checked by `OrgScopedRepo`.
 */
@Injectable()
export class BoxTemplatesRepo extends OrgScopedRepo<BoxTemplateDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'box_templates';

  /** Insert a new template. A duplicate `nameLower` / `requestId` surfaces as a Mongo duplicate-key error (see `duplicateOn`). */
  create(ctx: OrgContext, doc: BoxTemplateDoc): Promise<BoxTemplateDoc> {
    return this.insert(ctx, doc);
  }

  /** Newest first; bounded by the caller's own org collection. */
  async listNewestFirst(ctx: OrgContext, limit = 500): Promise<BoxTemplateDoc[]> {
    const docs = (await this.coll(ctx).find({}).sort({ createdAt: -1, _id: -1 }).limit(Math.max(1, limit)).toArray()) as BoxTemplateDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d));
  }

  async getInSession(ctx: OrgContext, id: string, session: ClientSession): Promise<BoxTemplateDoc | null> {
    const doc = (await this.coll(ctx).findOne({ _id: id } as never, { session })) as BoxTemplateDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  async findByRequestId(ctx: OrgContext, requestId: string): Promise<BoxTemplateDoc | null> {
    const doc = (await this.coll(ctx).findOne({ requestId } as never)) as BoxTemplateDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  async findByNameLower(ctx: OrgContext, nameLower: string): Promise<BoxTemplateDoc | null> {
    const doc = (await this.coll(ctx).findOne({ nameLower } as never)) as BoxTemplateDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  /** Rename keeps the version (AC11). A taken name surfaces as a duplicate-key error. Returns false when the id is not in this org. */
  async rename(ctx: OrgContext, id: string, name: string): Promise<boolean> {
    await this.ensureProvisioned(ctx);
    const r = await this.coll(ctx).updateOne({ _id: id } as never, { $set: { name, nameLower: name.toLowerCase() } } as never);
    return r.matchedCount === 1;
  }

  /**
   * APPEND-ONLY (AC1): record the delete operation (or the audit id of a mock delete) that removed the source box.
   * `$addToSet` makes a replay of the same id a no-op; two deletes of a re-created same-name box append two ids.
   */
  async appendDeleteOperationId(ctx: OrgContext, templateId: string, operationId: string, session?: ClientSession): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { _id: templateId } as never,
      { $addToSet: { 'source.deleteOperationIds': operationId } } as never,
      session ? { session } : undefined,
    );
    return r.matchedCount === 1;
  }

  // ── the single-use kept-disk reference (C4): available → reserved{holdId} → consumed, or reserved → available ─────────

  /** `available → reserved {holdId}`: ONE compare-and-set, so two starts can never both pass (R11-01). */
  async reserveReference(ctx: OrgContext, templateId: string, holdId: string, session: ClientSession): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { _id: templateId, 'reference.kind': 'kept', 'reference.state': 'available' } as never,
      { $set: { 'reference.state': 'reserved', 'reference.holdId': holdId } } as never,
      { session },
    );
    return r.modifiedCount === 1;
  }

  /** `reserved → consumed`, only for the hold that reserved it. */
  async consumeReference(ctx: OrgContext, templateId: string, holdId: string, boxId: string, session?: ClientSession): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { _id: templateId, 'reference.state': 'reserved', 'reference.holdId': holdId } as never,
      { $set: { 'reference.state': 'consumed', 'reference.consumedBy': boxId }, $unset: { 'reference.holdId': '' } } as never,
      session ? { session } : undefined,
    );
    return r.modifiedCount === 1;
  }

  /** `reserved → available`, only for the hold that reserved it and only on a PROVEN failure. */
  async releaseReference(ctx: OrgContext, templateId: string, holdId: string, session?: ClientSession): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { _id: templateId, 'reference.state': 'reserved', 'reference.holdId': holdId } as never,
      { $set: { 'reference.state': 'available' }, $unset: { 'reference.holdId': '' } } as never,
      session ? { session } : undefined,
    );
    return r.modifiedCount === 1;
  }

  /** The reference's disk is gone from Azure: it can never be offered again (a state, not a delete). `available → gone`. */
  async markReferenceGone(ctx: OrgContext, templateId: string): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { _id: templateId, 'reference.state': 'available' } as never,
      { $set: { 'reference.state': 'gone' } } as never,
    );
    return r.modifiedCount === 1;
  }

  /**
   * A kept disk INSTANCE is confirmed gone: every template of this org whose still-`available` reference points at exactly that
   * instance (`diskId` lower-cased + `instanceId`, taken from the template's saved data-disk setting) becomes `gone`. A reference
   * to another instance of the same name, and one that is `reserved` or `consumed`, is left alone. Returns how many changed.
   */
  async markReferencesGoneForDisk(ctx: OrgContext, diskIdLower: string, instanceId: string): Promise<number> {
    const r = await this.coll(ctx).updateMany(
      {
        'reference.state': 'available',
        'settings.dataDisk.kind': 'known',
        'settings.dataDisk.value.kind': 'kept',
        'settings.dataDisk.value.diskId': diskIdLower,
        'settings.dataDisk.value.instanceId': instanceId,
      } as never,
      { $set: { 'reference.state': 'gone' } } as never,
    );
    return r.modifiedCount;
  }
}
