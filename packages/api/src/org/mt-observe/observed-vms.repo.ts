import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Document } from 'mongodb';
import type { ObservedVmV1 } from '@idlezero/contracts';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';

/**
 * Per-org observed-VM store (`o_<orgId>_observed_vms`) — read-only COST tracking of an EXISTING VM the org owns in a
 * dedicated (exclusive) scope (BEYOND-SPOT C2). Physical isolation via OrgScopedRepo: a query can only ever name the
 * caller's collection. NON-secret: no tags, no credentials, no power/schedule fields (an observed VM is never
 * powered/tagged — the write capability does not exist in this bounded context; see observe-ports.ts).
 */
export interface ObservedVmDoc extends Document, Omit<ObservedVmV1, 'id'> {
  _id: string;
  orgId: string; // defense-in-depth stamp; the collection name is the real boundary
}

const newId = () => 'obs' + randomBytes(12).toString('hex');

const toV1 = (d: ObservedVmDoc): ObservedVmV1 => ({
  v: 1,
  id: d._id,
  accountId: d.accountId,
  canonicalResourceId: d.canonicalResourceId,
  vmInstanceId: d.vmInstanceId,
  attachedResources: d.attachedResources,
  observeStartAt: d.observeStartAt,
  lastVerifiedMatchAt: d.lastVerifiedMatchAt,
  finalizedAt: d.finalizedAt,
  name: d.name,
  size: d.size,
  region: d.region,
  priorityAsSeen: d.priorityAsSeen,
  state: d.state,
  lastCostAt: d.lastCostAt,
  lastSeenAt: d.lastSeenAt,
});

@Injectable()
export class ObservedVmsRepo extends OrgScopedRepo<ObservedVmDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); }
  protected readonly collectionName: TenantCollection = 'observed_vms';

  async listV1(ctx: OrgContext): Promise<ObservedVmV1[]> {
    return (await this.list(ctx)).map(toV1);
  }

  async getV1(ctx: OrgContext, id: string): Promise<ObservedVmV1 | null> {
    const d = await this.get(ctx, id);
    return d ? toV1(d) : null;
  }

  /** Identity is the IMMUTABLE Azure vmId UUID — a same-path recreate is a DIFFERENT VM (codex R2), so dedupe /
   *  reactivate keys on this, never the resource path. Scoped to the caller's collection (isolation preserved). */
  async findByInstanceId(ctx: OrgContext, vmInstanceId: string): Promise<ObservedVmDoc | null> {
    const d = (await this.coll(ctx).findOne({ vmInstanceId } as never)) as ObservedVmDoc | null;
    return d ? this.assertOrgStamp(ctx, d) : null;
  }

  /** Active (not-finalized) observed rows for ONE account — used to finalize them when the account's exclusive
   *  scope is revoked (codex C2: a shared account may no longer accrue cost). Scoped to the caller's collection. */
  async listActiveByAccount(ctx: OrgContext, accountId: string): Promise<ObservedVmV1[]> {
    const docs = (await this.coll(ctx).find({ accountId, finalizedAt: { $exists: false } } as never).toArray()) as ObservedVmDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d)).map(toV1);
  }

  /** Insert a new observed row (org-stamped; indexes provisioned first). Returns the stored V1 projection. */
  async create(ctx: OrgContext, row: Omit<ObservedVmV1, 'v' | 'id'>): Promise<ObservedVmV1> {
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id: newId(), v: 1, ...row }) as ObservedVmDoc;
    const inserted = await this.insert(ctx, doc);
    return toV1(inserted);
  }

  /** Patch an existing observed row within the caller's collection (release / cost-stamp). */
  async patch(ctx: OrgContext, id: string, set: Partial<Omit<ObservedVmDoc, '_id' | 'orgId'>>): Promise<ObservedVmV1 | null> {
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: set } as never);
    return this.getV1(ctx, id);
  }

  /** Re-activate a previously-released row: clear finalizedAt so cost attribution resumes (codex R5 — the window
   *  re-opens from lastVerifiedMatchAt), refresh the verify anchors. observeStartAt is PRESERVED (the row's identity). */
  async reactivate(ctx: OrgContext, id: string, set: Partial<Omit<ObservedVmDoc, '_id' | 'orgId'>>): Promise<ObservedVmV1 | null> {
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: set, $unset: { finalizedAt: '' } } as never);
    return this.getV1(ctx, id);
  }
}
