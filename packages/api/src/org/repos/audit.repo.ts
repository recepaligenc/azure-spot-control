import { Injectable } from '@nestjs/common';
import { randomBytes, createHash } from 'node:crypto';
import type { ClientSession, Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from './org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';

/** Per-org audit log (o_<orgId>_audit). Actor is the USER ID (codex: not a username), scoped to the org. */
export interface AuditDoc extends Document {
  _id: string;
  orgId: string;
  actorUserId: string;
  action: string;
  detail?: string;
  vmAzureId?: string;
  createdAt: Date;
  // M5 lifecycle-event additions (design §2.2 / codex M13). OPTIONAL so non-M5 callers are unchanged.
  // `occurredAt` = the provider's event time (when the lifecycle fact happened in the cloud). A list that SHOWS
  // `occurredAt ?? createdAt` — the box timeline and the eviction history — also ORDERS and CUTS by it
  // (`newestByFactTime`), so a LATE event lands at its real time, not its ingestion time. The activity and
  // notification feeds show and order by `createdAt` (when we learned of it): one key per list, never two (T9). `providerEventId` makes an M5 fact row idempotent (the (vmAzureId, action, providerEventId)
  // dedupe key — see §6.5). Enforced by the deterministic `_id` for rows written since 2026-09-10, and found for
  // older rows through the partial lookup index org-store.ts declares (2026-09-19). That index is deliberately NOT
  // unique: a tenant may already hold a legacy duplicate, and a unique build would fail on it at provisioning.
  // `confirmedByApi` records that the fact was applied only after the live ARM read + nonce gate agreed (never on
  // the event alone — design §6.3).
  stopRevisionId?: string;
  stopGroupId?: string;
  stopClass?: string;
  stopDigest?: string;
  stopRetired?: boolean;
  stopState?: 'provisional' | 'final';
  stopRecoveredAt?: Date;
  stopCoverage?: { horizon: string; status: 'retained' | 'limited'; reason?: 'retention-horizon' };
  occurredAt?: Date | null;
  providerEventId?: string;
  confirmedByApi?: boolean;
}

@Injectable()
export class MongoAuditRepo extends OrgScopedRepo<AuditDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'audit';

  /**
   * Append an audit row in the caller's org (never carries credential material — sanitized upstream).
   *
   * IDEMPOTENT FOR A REPLAYABLE FACT, and only for one (finding L02, 2026-09-10). A row used to get a random id,
   * so a drain that appended the row and then failed to write its terminal state produced a SECOND identical row
   * when the next worker retried the same event: one eviction, two audit lines, and the counters built on them
   * wrong by exactly that much. Opening a record to replay without making its writes idempotent is half a
   * protocol.
   *
   * THE DISTINCTION THIS TURNS ON, and it is the reason this is not simply "make append idempotent": a row that
   * carries a `providerEventId` describes a fact the CLOUD told us, and the cloud can tell us again — the same
   * eviction redelivered is not a second eviction. A row without one describes an ACTION somebody took, and two
   * identical actions really are two events; collapsing those would erase history rather than deduplicate it. So
   * the deterministic id is derived only where a replay is possible, and everything else keeps a random one.
   *
   * For rows THIS code writes, the `_id` index enforces it — unique by definition, so it cannot disagree with
   * another index. For rows written before it, the lookup below finds the fact under its old random id. A duplicate
   * is treated as what it is: this fact is ALREADY RECORDED, which is a success.
   * Returning it as an error would turn a correct replay into a failed drain, which is the same defect facing
   * the other way.
   */
  async append(ctx: OrgContext, entry: Omit<AuditDoc, '_id' | 'orgId' | 'createdAt'>, session?: ClientSession): Promise<AuditDoc> {
    const _id = entry.providerEventId
      // NUL-separated so no combination of values can spell another: an action containing the separator would
      // otherwise let two different facts hash to one id.
      ? 'e' + createHash('sha256')
        .update([ctx.orgId, entry.providerEventId, entry.action, entry.vmAzureId ?? ''].join('\u0000'))
        .digest('hex').slice(0, 24)
      : 'e' + randomBytes(12).toString('hex');
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id, createdAt: new Date(), ...entry }) as AuditDoc;
    if (session) return this.appendInTransaction(ctx, doc, entry, session);
    if (entry.providerEventId) {
      /**
       * A row written BEFORE the deterministic id (pre-2026-09-10) carries the same fact under a RANDOM id, so the
       * `_id` collision below cannot see it and a replay would write a second row (finding L02, measured 1 → 2).
       * Asking by the fact itself finds it. This was rejected once because `audit` had no index and the lookup
       * would have been a scan forever; it has one now (org-store.ts, partial on `providerEventId`), so it is a
       * seek, and it runs only for cloud-reported facts. An absent, null or empty `vmAzureId` is ONE value to the
       * hash (`?? ''`), so it is one value here too.
       */
      const prior = await this.coll(ctx).findOne({
        providerEventId: entry.providerEventId, action: entry.action,
        vmAzureId: entry.vmAzureId ? entry.vmAzureId : { $in: [null, ''] },
      } as never) as AuditDoc | null;
      if (prior) return this.assertOrgStamp(ctx, prior);
    }
    try {
      return await this.insert(ctx, doc);
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err;
      // Already recorded by an earlier attempt at the same fact. The stored row is the truth — this attempt's
      // `createdAt` is not, and overwriting it would move an audit timestamp to when the RETRY happened.
      const existing = await this.coll(ctx).findOne({ _id } as never) as AuditDoc | null;
      return existing ?? doc;
    }
  }

  /**
   * The same append INSIDE a Mongo transaction (design §13.5, OP-21): an ownership operation writes its audit fact in the
   * fenced step that proves it, so the fact and the phase commit or abort together. A duplicate-key error ABORTS a
   * transaction, so nothing is caught here: the replay is recognised by a read INSIDE the transaction — first by the
   * deterministic `_id`, then (for a row written before it) by the fact itself — and returns the stored row. Only a fact
   * with a `providerEventId` can be a replay; one without it is an action and is inserted as a new row. The tenant
   * collection and its indexes are provisioned BEFORE the transaction opens (`ensureProvisioned`, §13.5: no index work
   * inside a transaction), so a caller using this path calls `prepare` first.
   */
  private async appendInTransaction(ctx: OrgContext, doc: AuditDoc, entry: Omit<AuditDoc, '_id' | 'orgId' | 'createdAt'>, session: ClientSession): Promise<AuditDoc> {
    if (entry.providerEventId) {
      const byId = await this.coll(ctx).findOne({ _id: doc._id } as never, { session }) as AuditDoc | null;
      if (byId) return this.assertOrgStamp(ctx, byId);
      const byFact = await this.coll(ctx).findOne({
        providerEventId: entry.providerEventId, action: entry.action,
        vmAzureId: entry.vmAzureId ? entry.vmAzureId : { $in: [null, ''] },
      } as never, { session }) as AuditDoc | null;
      if (byFact) return this.assertOrgStamp(ctx, byFact);
    }
    await this.coll(ctx).insertOne(doc as never, { session });
    return doc;
  }

  /** EVI correction identity owns dedupe; a shared provider event must never collapse distinct revisions. */
  async appendStopRevision(ctx: OrgContext, input: { factId: string; groupId: string; digest: string;
    resourceId: string; classification: string; state: 'provisional' | 'final'; retired: boolean;
    occurredAt: Date; recoveredAt?: string; receivedAt: Date; coverage?: AuditDoc['stopCoverage'] }, session: ClientSession): Promise<void> {
    if (!session.inTransaction() || ![input.factId, input.groupId, input.digest].every(v => /^[a-f0-9]{64}$/.test(v))) {
      throw new Error('A valid transactional stop revision is required');
    }
    const _id = `stop:${input.groupId}:${input.factId}:revision`;
    const prior = await this.coll(ctx).findOne({ _id } as never, { session });
    if (prior) {
      this.assertOrgStamp(ctx, prior);
      if (prior.stopDigest !== input.digest) throw new Error('Immutable stop audit digest changed');
      return;
    }
    await this.coll(ctx).insertOne(this.orgStore.for(ctx.orgId).stamp({ _id, actorUserId: 'system:stop-cause',
      action: 'stop-cause-corrected', vmAzureId: input.resourceId, stopRevisionId: input.factId,
      stopGroupId: input.groupId, stopClass: input.classification, stopDigest: input.digest,
      stopRetired: input.retired, stopState: input.state,
      ...(input.coverage ? { stopCoverage: input.coverage } : {}),
      ...(input.recoveredAt ? { stopRecoveredAt: new Date(input.recoveredAt) } : {}),
      occurredAt: input.occurredAt, createdAt: input.receivedAt,
      detail: input.coverage?.status === 'limited' ? 'Stop cause unresolved: required evidence passed the retention horizon.' : input.retired ? 'Stop episode retracted.' : input.recoveredAt
        ? `Recovered after ${input.classification}.` : `Stop classification updated: ${input.classification} (${input.state}).`,
    }) as never, { session });
  }

  /** Provision the org's tenant collections and indexes. Call BEFORE opening a transaction that uses `append(…, session)`. */
  prepare(ctx: OrgContext): Promise<void> { return this.ensureProvisioned(ctx); }

  /** Internal access-watch fact, atomically committed with its baseline. No provider-event spoofing or
   * global action dedupe: the opaque claim identifies only this one account observation. The accounts claim
   * provisions the existing tenant collections before opening the transaction (no index work in a transaction).
   */
  async appendAccessWatchChange(ctx: OrgContext, entry: { accountId: string; owner: string; detail: string; at: Date },
    session: ClientSession): Promise<void> {
    const _id = 'aw' + createHash('sha256').update(JSON.stringify([ctx.orgId, entry.accountId, entry.owner])).digest('hex');
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id, actorUserId: ctx.userId,
      action: 'account-access-changed', detail: entry.detail, createdAt: entry.at });
    await this.coll(ctx).insertOne(doc as never, { session });
  }

  /** Power-transition events for ONE VM (the cost running-hours reconstruction): all start/stop/deallocate rows in
   *  the window PLUS the single prior event (so the state at the window start is known). Org-scoped. */
  async powerEventsForVm(ctx: OrgContext, vmAzureId: string, sinceMs: number): Promise<Array<{ action: string; createdAt: Date }>> {
    const since = new Date(sinceMs);
    const filter = { vmAzureId, action: { $in: ['start', 'stop', 'deallocate'] } };
    const inWindow = (await this.coll(ctx).find({ ...filter, createdAt: { $gte: since } } as never).sort({ createdAt: 1 } as never).toArray()) as AuditDoc[];
    const prior = (await this.coll(ctx).find({ ...filter, createdAt: { $lt: since } } as never).sort({ createdAt: -1 } as never).limit(1).toArray()) as AuditDoc[];
    // Prove every row belongs to the caller (the OrgScopedRepo tripwire) BEFORE projecting — a misfiled foreign row
    // is rejected loud, never silently reshaped into this org's power history (codex isolation review).
    return [...prior, ...inWindow].map((e) => this.assertOrgStamp(ctx, e)).map((e) => ({ action: e.action, createdAt: e.createdAt }));
  }

  /** Audit rows for specific actions since `since`, newest-first — for per-VM/per-SKU tallies (eviction) + feeds. */
  async listByActionsSince(ctx: OrgContext, actions: string[], since: Date): Promise<AuditDoc[]> {
    const docs = (await this.coll(ctx)
      .find({ action: { $in: actions }, createdAt: { $gte: since } } as never)
      .sort({ createdAt: -1 } as never)
      .toArray()) as AuditDoc[];
    // Defense-in-depth: physical per-org collection routing already isolates, but every returned row is ALSO proven
    // to carry the caller's orgId (parity with the base `list()`/`get()` tripwire — a budget/eviction notification
    // for org A can never surface a misfiled org-B row). Applies to the notification/eviction feeds (codex review).
    return docs.map((d) => this.assertOrgStamp(ctx, d));
  }

  /** The most recent `limit` audit rows for specific actions, newest-first, with NO time floor — the exact
   *  semantics of the legacy eviction-history feed (`take: 200`, actions evicted/recovered/capacity-blocked).
   *  Distinct from `listByActionsSince` (which needs a window): the history feed shows the last N regardless of
   *  age, so an org with sparse events still gets its full recent trail. Bounded by `limit` (never an unbounded scan). */
  async listRecentByActions(ctx: OrgContext, actions: string[], limit: number): Promise<AuditDoc[]> {
    // Ordered by the FACT time the history displays (T9) — see `newestByFactTime`.
    return this.newestByFactTime(ctx, { action: { $in: actions } }, limit);
  }

  /** The most recent `limit` audit rows (the activity/notification feed), newest-first — scoped to the org. */
  async recent(ctx: OrgContext, limit = 50): Promise<AuditDoc[]> {
    const docs = (await this.coll(ctx).find({} as never).sort({ createdAt: -1 } as never).limit(limit).toArray()) as AuditDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d)); // tripwire on the activity feed too (codex review)
  }

  /**
   * ALL audit rows in the [from, to] window (the M11 audit-export path), oldest-first, capped at `limit` from a
   * numeric `skip` offset cursor — scoped to the org's own collection. Unlike `listByActionsSince([], …)` (which
   * would be an `$in:[]` that matches NOTHING), this returns every action in the window (the export needs all of
   * them), bounded so it is never an unbounded scan (O3).
   */
  async listSince(ctx: OrgContext, from: Date, to: Date, skip: number, limit: number): Promise<AuditDoc[]> {
    const docs = (await this.coll(ctx)
      .find({ createdAt: { $gte: from, $lte: to } } as never)
      .sort({ createdAt: 1 } as never)
      .skip(Math.max(0, skip))
      .limit(Math.max(1, limit))
      .toArray()) as AuditDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d)); // the audit EXPORT path — proven caller-owned (codex review)
  }

  /** The most recent `limit` audit rows for ONE VM (by its Azure id), newest-first — the per-VM activity slice
   *  (the mt twin of the legacy `GET /vms/:id/audit`). Org-scoped: a foreign VM's id is not in this org's
   *  collection, so it returns []. Bounded by `limit` (never an unbounded scan). */
  async listByVmAzureId(ctx: OrgContext, vmAzureId: string, limit = 50): Promise<AuditDoc[]> {
    // Durable stop revisions use canonical ARM IDs; inventory/legacy audit preserves provider casing.
    // Join only the exact Azure VM spelling and its canonical durable revisions. No regex scan or
    // case folding of case-sensitive non-Azure resource identities, and no historical audit rewrite.
    const canonical = vmAzureId.length <= 2048 && /^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.compute\/virtualmachines\/[^/]+$/i.test(vmAzureId)
      ? vmAzureId.toLowerCase() : vmAzureId;
    const match = canonical === vmAzureId ? { vmAzureId } : {
      $or: [{ vmAzureId }, { vmAzureId: canonical, action: 'stop-cause-corrected' }],
    };
    // Ordered by the FACT time the box timeline displays (T9) — see `newestByFactTime`.
    return this.newestByFactTime(ctx, match, limit);
  }

  /**
   * Newest-first by the FACT time, `occurredAt ?? createdAt`, for a list that DISPLAYS that time (same-model
   * falsification T9, 2026-09-22). These lists used to show the fact time but sort — and cut the top N — by ingest
   * time, so an event delivered late appeared out of order, and the newest N was chosen by when we heard, not by
   * when it happened. The order key and the displayed key are now the same key.
   *
   * COST, stated rather than hidden: the `$match` is index-backed, but the sort is over an expression, so every row
   * the match selects is read (the `$sort`+`$limit` pair keeps only `limit` in memory). That is bounded by ONE box's
   * history, or by the eviction-kind rows — not by the org. Follow-up `audit-fact-time-index`: if a box's history
   * grows past ~10^4 rows, store `factAt` on write and index it (a backfill of existing rows, so a migration).
   * Ties break on `_id` so the order is deterministic.
   */
  private async newestByFactTime(ctx: OrgContext, match: Record<string, unknown>, limit: number): Promise<AuditDoc[]> {
    const docs = (await this.coll(ctx)
      .aggregate([
        { $match: match },
        { $addFields: { __factAt: { $ifNull: ['$occurredAt', '$createdAt'] } } },
        { $sort: { __factAt: -1, _id: -1 } },
        { $limit: Math.max(1, limit) },
        { $project: { __factAt: 0 } },
      ])
      .toArray()) as AuditDoc[];
    return docs.map((d) => this.assertOrgStamp(ctx, d)); // every returned row proven to be the caller's (codex review)
  }

  /** The single most recent audit row for ONE VM + action AT OR AFTER `since` (the quota-increase cooldown gate),
   *  or null. Org-scoped, so a same-`vmAzureId` request in another org never throttles this one. NOTE: an
   *  audit-based cooldown is NOT atomic — two concurrent requests can both read null and race (parity with the
   *  legacy Prisma throttle) — bounded acceptable abuse surface for an out-of-band-reviewed quota request. */
  async lastByActionForVm(ctx: OrgContext, vmAzureId: string, action: string, since: Date): Promise<AuditDoc | null> {
    const rows = (await this.coll(ctx)
      .find({ vmAzureId, action, createdAt: { $gte: since } } as never)
      .sort({ createdAt: -1 } as never)
      .limit(1)
      .toArray()) as AuditDoc[];
    return rows[0] ? this.assertOrgStamp(ctx, rows[0]) : null; // cooldown gate — proven caller-owned (codex review)
  }

  /** Count audit rows per action since `since` (the metrics aggregation) — scoped to the org's own collection. */
  async countByActionSince(ctx: OrgContext, since: Date): Promise<Record<string, number>> {
    const rows = (await this.coll(ctx)
      .aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$action', n: { $sum: 1 } } }])
      .toArray()) as Array<{ _id: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r._id] = r.n;
    return out;
  }
}
