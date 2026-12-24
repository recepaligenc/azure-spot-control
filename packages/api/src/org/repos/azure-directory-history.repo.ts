import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Document } from 'mongodb';
import type { AzureDirectoryHistoryV1 } from '../../../../contracts/src/azure-interactive-connect';
import { OrgStore } from '../org-store';

const RETENTION_MS = 90 * 86_400_000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Owner = { orgId: string; userId: string };
interface Directory { tenantId: string; name: string; verifiedAt: Date; expiresAt: Date }
interface DirectoryDoc extends Document {
  _id: string; orgId: string; userId: string; directories: Directory[];
  forgottenBefore?: Date; expiresAt: Date;
}
export const validHistoryTenant = (value: unknown): value is string => typeof value === 'string' && GUID.test(value)
  && value.toLowerCase() !== '9188040d-6c67-4c5b-b112-36a304b66dad';

/** One bounded document per application user/org. No credentials, scopes or Microsoft person identifiers. */
@Injectable()
export class AzureDirectoryHistoryRepo {
  constructor(private readonly store: OrgStore) {}
  private collection(actor: Owner) { return this.store.for(actor.orgId).collection<DirectoryDoc>('azure_directory_history'); }
  private key(actor: Owner) { return createHash('sha256').update(actor.userId).digest('hex'); }

  async list(actor: Owner): Promise<AzureDirectoryHistoryV1> {
    const row = await this.collection(actor).findOne({ _id: this.key(actor), userId: actor.userId },
      { projection: { _id: 0, orgId: 1, userId: 1, directories: 1 }, timeoutMS: 2000 });
    if (!row) return { available: true, directories: [] };
    if (row.orgId === actor.orgId && row.directories === undefined) return { available: true, directories: [] };
    if (row.orgId !== actor.orgId || !Array.isArray(row.directories) || row.directories.length > 100 ||
      row.directories.some(d => !validHistoryTenant(d.tenantId) || !(d.expiresAt instanceof Date))) return { available: false, directories: [] };
    return { available: true, directories: row.directories.filter(d => d.expiresAt.getTime() > Date.now())
      .map(d => ({ id: d.tenantId.toLowerCase(), name: d.name })) };
  }

  async remember(actor: Owner, tenantId: string, name: string, attemptStartedAt: Date): Promise<boolean> {
    if (!validHistoryTenant(tenantId)) return false;
    tenantId = tenantId.toLowerCase();
    await this.store.ensureProvisioned(actor.orgId);
    const now = new Date(), expiresAt = new Date(now.getTime() + RETENTION_MS);
    const directory: Directory = { tenantId, name: [...name].filter(c => c.charCodeAt(0) >= 32 && !(c.charCodeAt(0) >= 127 && c.charCodeAt(0) <= 159)).join('').trim().slice(0, 160) || tenantId, verifiedAt: now, expiresAt };
    const retained = { $filter: { input: { $ifNull: ['$directories', []] }, as: 'd', cond: { $and: [
      { $gt: ['$$d.expiresAt', now] }, { $ne: ['$$d.tenantId', tenantId] },
    ] } } };
    try {
      // Forget fences all older in-flight metadata writes conservatively, without unbounded per-tenant tombstones.
      // Capacity rejects new metadata rather than silently truncating an inventory used for singleton routing.
      try {
        await this.collection(actor).updateOne({ _id: this.key(actor), orgId: actor.orgId, userId: actor.userId },
          { $setOnInsert: { orgId: actor.orgId, userId: actor.userId, directories: [], expiresAt } }, { upsert: true, timeoutMS: 2000 });
      } catch (error) {
        // HIST-RACE-01 sibling (review N8): a concurrent first insert won; the row exists, so the owner-fenced update
        // below decides. A row under this key that is NOT this actor's simply does not match it (returns false).
        if ((error as { code?: number }).code !== 11000) throw error;
      }
      const result = await this.collection(actor).updateOne({ _id: this.key(actor), orgId: actor.orgId, userId: actor.userId,
        $and: [{ $or: [{ forgottenBefore: { $exists: false } }, { forgottenBefore: { $lt: attemptStartedAt } }] },
          { $expr: { $lt: [{ $size: retained }, 100] } }] },
      [{ $set: { orgId: { $literal: actor.orgId }, userId: { $literal: actor.userId }, expiresAt,
        directories: { $concatArrays: [retained, { $literal: [directory] }] } } }], { timeoutMS: 2000 });
      return result.matchedCount === 1;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return false;
      throw error;
    }
  }

  async forget(actor: Owner, tenantId: string): Promise<void> {
    if (!validHistoryTenant(tenantId)) throw new Error('Invalid directory');
    await this.store.ensureProvisioned(actor.orgId);
    const now = new Date();
    const write = () => this.collection(actor).updateOne({ _id: this.key(actor), orgId: actor.orgId, userId: actor.userId },
      [{ $set: { orgId: { $literal: actor.orgId }, userId: { $literal: actor.userId }, expiresAt: new Date(now.getTime() + RETENTION_MS),
        forgottenBefore: { $max: ['$forgottenBefore', now] }, directories: { $filter: { input: { $ifNull: ['$directories', []] }, as: 'd',
          cond: { $ne: ['$$d.tenantId', tenantId.toLowerCase()] } } } } }], { upsert: true, timeoutMS: 2000 });
    try {
      await write();
    } catch (error) {
      /**
       * HIST-RACE-01 (2026-10-04): two FIRST-time upserts can race — both find no row, both insert, one loses with
       * E11000. MongoDB does not retry it for us here, because the filter carries orgId/userId besides the unique
       * `_id`. The row exists now, so the same write matches it on a second try. A second E11000 means a row under
       * this `_id` that is NOT this actor's (a mis-stamped row), which is reported, never retried.
       */
      if ((error as { code?: number }).code !== 11000) throw error;
      await write();
    }
  }
}
