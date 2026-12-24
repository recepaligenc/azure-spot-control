import { Injectable } from '@nestjs/common';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from './org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';

/** Per-org budgets (o_<orgId>_budget). `scope` ("all" | "project:<p>" | "tag:<k>:<v>") is unique WITHIN the org's
 *  own collection — no cross-org constraint needed (the collection IS the org). */
export interface BudgetDoc extends Document {
  _id: string; // == scope (one doc per scope)
  orgId: string;
  scope: string;
  target: number;
  thresholdPct: number;
  currency: string;
}

@Injectable()
export class MongoBudgetRepo extends OrgScopedRepo<BudgetDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'budget';

  /** Set (upsert) the budget for a scope within the caller's org. */
  async set(ctx: OrgContext, scope: string, value: Omit<BudgetDoc, '_id' | 'orgId' | 'scope'>): Promise<void> {
    await this.ensureProvisioned(ctx); // self-healing index provisioning before a write (codex)
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id: scope, scope, ...value });
    await this.coll(ctx).updateOne({ _id: scope } as never, { $set: doc } as never, { upsert: true });
  }

  /** The budget doc for one scope (null if unset) — scoped to the caller's org. */
  async getByScope(ctx: OrgContext, scope: string): Promise<BudgetDoc | null> {
    return this.coll(ctx).findOne({ _id: scope } as never) as Promise<BudgetDoc | null>;
  }

  /** All budget docs whose scope starts with `prefix` (e.g. "project:" or "tag:<key>:") — for the scoped overviews. */
  async listByScopePrefix(ctx: OrgContext, prefix: string): Promise<BudgetDoc[]> {
    // anchored, escaped prefix match (prefix is server-built from validated keys, never raw user input in the middle).
    // Query _id (== scope) so the anchored ^prefix regex rides the primary key index instead of a collection scan (codex).
    const safe = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return this.coll(ctx).find({ _id: { $regex: `^${safe}` } } as never).toArray() as Promise<BudgetDoc[]>;
  }
}
