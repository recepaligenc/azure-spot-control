import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from './org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';

/** Per-org cost snapshots (o_<orgId>_cost). The live estimate + billed actual cache, scoped to the org. */
export interface CostDoc extends Document {
  _id: string;
  orgId: string;
  azureId: string | null; // null => account/org rollup
  scope: string; // "vm" | "account"
  monthKey: string; // "2026-06"
  liveEstimate: number;
  /**
   * ADDITIVE 2026-08-30. `true` when the estimate stored above could not price every component, so a trend point
   * built from it is approximate — possibly high or low — rather than the figure.
   *
   * The snapshot recorded the number and dropped its partiality, so trend and history later presented it as a
   * plain value. That is the defect this whole line of work exists to end: the honesty marker was computed and
   * then lost at a boundary. Absent on rows written before this date, which is why it is optional and why a
   * consumer must read `undefined` as "not recorded", never as "complete".
   */
  liveEstimatePartial?: boolean;
  /**
   * SUPERSEDED 2026-08-30 by the per-MONTH settlement document — see `settleMonth`. Still READ for months settled
   * before that existed, so a legacy row is not reported as `unknown`; nothing writes it any more.
   *
   * THE CANONICAL SETTLEMENT VERDICT for a CLOSED month, written by the finalizer IN THE SAME record as the row
   * (2026-08-30). `settled` = the true total was obtained; `unsettled` = it could not be, and `incompleteReason`
   * says why.
   *
   * WHY THIS EXISTS RATHER THAN DERIVING IT. The first version inferred the verdict from `finalized` plus the
   * presence of `incompleteReason`, and a reviewer showed that pair is AMBIGUOUS: the reason is stamped by a
   * separate best-effort `updateMany` over every rollup of the month, so a concurrently-inserted finalized row can
   * legitimately end up carrying a reason from a different attempt. Two loosely-coupled fields cannot express one
   * state. This is written atomically with the row it describes.
   *
   * ABSENT on rows written before this date, and that is NOT "settled" — see `completeness: 'unknown'`.
   */
  settlement?: 'settled' | 'unsettled';
  billedActual: number | null;
  /** ADDITIVE 2026-08-30: the billed sum above omitted an account that could not be read. `undefined` = not recorded. */
  billedActualPartial?: boolean;
  currency: string;
  asOf: Date;
  // true => a closed-month FINALIZER row: the TRUE final billed for a complete, closed month, read via a Custom-
  // timeframe Cost Management query AFTER the ~8–48h lag settled (so it corrects the mid-month snapshot's
  // under-reported last 1–2 days). Absent/false on the ordinary 6h snapshots. history() drops the under-report
  // disclosure for a month once a finalized row exists (§DOMAIN cost-honesty).
  finalized?: boolean;
  // The SORTED account ids that produced this account-rollup — the finalizer's membership witness. A closed month is
  // finalized ONLY when EVERY 6h rollup recorded the SAME set AND it still matches the current accounts, so a mid-
  // month add/delete/replace VISIBLE ACROSS SNAPSHOTS is detected and the month is left disclosed-but-unfinalized
  // (never a partial "final"). Limit (documented, accepted): a churn entirely BETWEEN two 6h snapshots is not
  // observable at this granularity. Absent on pre-2026-07 rows → those months are NOT finalized (kept mid-month).
  accountIds?: string[];
}

@Injectable()
export class MongoCostRepo extends OrgScopedRepo<CostDoc> {
  private readonly log = new Logger(MongoCostRepo.name);
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'cost';

  async record(ctx: OrgContext, snap: Omit<CostDoc, '_id' | 'orgId' | 'asOf'>): Promise<CostDoc> {
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id: 'c' + randomBytes(12).toString('hex'), asOf: new Date(), ...snap }) as CostDoc;
    return this.insert(ctx, doc);
  }

  async forMonth(ctx: OrgContext, monthKey: string): Promise<CostDoc[]> {
    return this.coll(ctx).find({ monthKey } as never).toArray() as Promise<CostDoc[]>;
  }

  /** True when a closed-month FINALIZER row already exists for this month (the finalizer's idempotency gate — a
   *  month is finalized at most once; a re-run skips it). Org-scoped (account rollup, azureId null). */
  async hasFinalizedForMonth(ctx: OrgContext, monthKey: string): Promise<boolean> {
    const row = await this.coll(ctx).findOne({ monthKey, scope: 'account', azureId: null, finalized: true } as never);
    return row != null;
  }

  /**
   * Record WHY a closed month could not be finalized, on the month's own rollup rows.
   *
   * The finalizer already computed this and its caller threw it away, so an unsettled closed month rendered
   * exactly like a settled one — the failure was invisible precisely where the number looked most authoritative
   * (design §6b.2). Stamping the month rather than returning it is what makes the reason readable by anything that
   * later displays the figure.
   *
   * Best-effort: failing to record the reason must not abort the finalize pass for the org's other months.
   */
  async markMonthIncomplete(ctx: OrgContext, monthKey: string, reason: string): Promise<void> {
    // The MONTH's verdict first, through the atomic guard — it is the authority, and it refuses a month that has
    // already settled without needing to read first.
    await this.markMonthUnsettled(ctx, monthKey, reason);
    try {
      /**
       * A MONTH THAT ALREADY SETTLED TAKES NO FAILURE STAMP (review, 2026-08-30).
       *
       * The per-row exclusion protects the settled row itself, but a delayed stamp from another replica could still
       * mark the month's OTHER rollups `unsettled` after a success — leaving storage holding both verdicts. No
       * consumer reads them, because finalized rows win selection, so the DISPLAYED answer stays correct; this is
       * residue rather than a wrong answer, and the check narrows the window that creates it.
       *
       * HONEST LIMIT: read-then-write is not atomic, so a stamp that begins before the insert lands can still get
       * through. Closing that completely needs one settlement state per MONTH rather than per row, which is a model
       * change recorded as follow-up — not something to bolt on beside the row-level verdict it would replace.
       */
      if (await this.hasFinalizedForMonth(ctx, monthKey)) return;
      await this.coll(ctx).updateMany(
        /**
         * NEVER OVERWRITE A ROW THAT ALREADY SETTLED (review, 2026-08-30). This updated EVERY rollup of the month,
         * so when one replica inserted a `settled` finalized row while another was stamping a failure, the failure
         * landed on top of the success — and because a later pass sees `finalized: true` and returns "already",
         * nothing ever healed it. Excluding settled rows is what makes the atomic write actually hold.
         */
        { monthKey, scope: 'account', azureId: null, settlement: { $ne: 'settled' }, finalized: { $ne: true } } as never,
        // The verdict and its reason are set TOGETHER, so a row can never carry one without the other.
        { $set: { incompleteReason: reason, incompleteAt: new Date(), settlement: 'unsettled' } } as never,
      );
    } catch (err) {
      /**
       * Best-effort, but NOT silent (review, 2026-08-30). A swallowed failure here leaves a month whose outcome we
       * KNEW reading back as `unknown` — we are not merely ignorant, we failed to record what we learned, and the
       * two are different things an operator would want told apart. The pass still continues for the org's other
       * months, which is why the swallow exists at all.
       */
      this.log.warn(`could not stamp ${monthKey} incomplete (${reason}); the month will read as unknown: ${String(err)}`);
    }
  }

  /**
   * THE MONTH'S SETTLEMENT, as ONE document — and `settled` is terminal IN THE DATABASE.
   *
   * The per-row verdict was correct per row and still lost the month: `markMonthIncomplete` had to READ whether the
   * month had finalized and then WRITE, and a stamp that began before the settled row landed could still mark the
   * month's other rollups. No consumer read the residue — finalized rows win selection — so the displayed answer
   * stayed right, and that is exactly why it was worth closing properly rather than patching the read.
   *
   * One document per (org, month) removes the read: both transitions are a SINGLE conditional update, so the
   * database decides the race rather than the interval between our two calls.
   */
  private settlementId(monthKey: string): string {
    return `settlement:${monthKey}`;
  }

  /**
   * A month settled. Unconditional and idempotent: a second success is the same success.
   *
   * IT THROWS, deliberately (review, 2026-08-30). Swallowing a failure here is not a small loss: a month that had
   * previously been marked `unsettled` keeps that document, `history` lets it override the settled row, and the
   * next finalize pass SKIPS the month because a finalized row now exists — so the month reads `incomplete`
   * permanently, from one silently dropped write. The caller decides what to do; it may not not-know.
   */
  async settleMonth(ctx: OrgContext, monthKey: string): Promise<void> {
    await this.coll(ctx).updateOne(
      { _id: this.settlementId(monthKey) } as never,
      { $set: { scope: 'settlement', monthKey, state: 'settled', at: new Date() }, $unset: { reason: '' } } as never,
      { upsert: true } as never,
    );
  }

  /**
   * A month could NOT be settled. Refused outright if it already settled — by the FILTER, in one operation.
   *
   * With `upsert` and a filter that excludes the settled state, an already-settled month makes the filter miss and
   * the upsert collide on `_id`. That duplicate-key error IS the refusal, and it is the point: the guard cannot be
   * raced, because there is no window between deciding and writing.
   */
  async markMonthUnsettled(ctx: OrgContext, monthKey: string, reason: string): Promise<void> {
    try {
      await this.coll(ctx).updateOne(
        { _id: this.settlementId(monthKey), state: { $ne: 'settled' } } as never,
        { $set: { scope: 'settlement', monthKey, state: 'unsettled', reason, at: new Date() } } as never,
        { upsert: true } as never,
      );
    } catch (err) {
      /**
       * ONLY the collision is the intended outcome — and "only" is the correction (review, 2026-08-30). The first
       * version swallowed everything, which hid network, authorization, validation, timeout and write-concern
       * failures behind a guard that was supposed to express one specific, benign race. A duplicate key on THIS id
       * means the month settled first and stays settled; anything else is a real failure and must be seen.
       */
      const code = (err as { code?: unknown })?.code;
      if (code !== 11000) throw err;
    }
  }

  /**
   * The settlement documents for these months.
   *
   * A CONFIRMED ABSENCE AND A FAILED READ ARE DIFFERENT ANSWERS (review, 2026-08-30). The first version returned an
   * empty map for both, so a caller could not tell "this month has no document" from "we could not look" — and the
   * caller's fallback then used a stale ROW verdict in a case where the honest answer is that we do not know. The
   * union makes the two impossible to confuse.
   */
  async settlementsFor(
    ctx: OrgContext,
    monthKeys: string[],
  ): Promise<{ status: 'read'; months: Map<string, { state: string; reason?: string; at?: Date }> } | { status: 'unavailable' }> {
    const months = new Map<string, { state: string; reason?: string; at?: Date }>();
    if (monthKeys.length === 0) return { status: 'read', months };
    try {
      const rows = (await this.coll(ctx)
        .find({ _id: { $in: monthKeys.map((m) => this.settlementId(m)) } } as never)
        .toArray()) as unknown as Array<{ monthKey: string; state: string; reason?: string; at?: Date }>;
      // The TIMESTAMP travels with the verdict it belongs to. Dropping it let a canonical reason be reported
      // beside another attempt's `incompleteAt` from the row (review, 2026-08-30).
      for (const r of rows) if (r?.monthKey && r?.state) months.set(r.monthKey, { state: r.state, reason: r.reason, at: r.at });
      return { status: 'read', months };
    } catch {
      return { status: 'unavailable' };
    }
  }

  /** Clear the incomplete stamp once a month finalizes, so a stale reason cannot outlive the problem it named. */
  async clearMonthIncomplete(ctx: OrgContext, monthKey: string): Promise<void> {
    try {
      await this.coll(ctx).updateMany(
        /**
         * NOT THE ROW THAT JUST SETTLED (review, 2026-08-30) — and this one was MY regression, introduced in the
         * same change that added the verdict.
         *
         * `finalizeMonth` inserts the finalized row with `settlement: 'settled'` and then this runs, and it matched
         * every account row of the month — including the one just written — unsetting the verdict it had only
         * moments earlier established. Every SUCCESSFUL month then read `unknown`.
         *
         * The tests missed it exactly as the reviewer said: the repo test asserted this `$unset` alone and the
         * finalizer test used a mocked repo that never applied it, so both halves passed while their COMPOSITION
         * was broken. There is now a test that runs them in sequence over one store.
         *
         * What this must clear is the STALE failure stamps on the month's OTHER, non-finalized rollups; the settled
         * row is the thing being preserved, not cleaned.
         */
        { monthKey, scope: 'account', azureId: null, settlement: { $ne: 'settled' }, finalized: { $ne: true } } as never,
        /**
         * BOTH HALVES, together. Clearing only the reason left `settlement: 'unsettled'` standing without the
         * reason that justified it — an orphaned verdict, which is the exact state the atomic pairing exists to
         * make impossible. A row with no verdict reads as `unknown`, which is the honest answer for one whose
         * failure was withdrawn but which was never re-settled.
         */
        { $unset: { incompleteReason: '', incompleteAt: '', settlement: '' } } as never,
      );
    } catch (err) {
      // Best-effort, but not unobservable (review, 2026-08-30). This cannot invalidate the canonical verdict, so it
      // does not throw — but a stale reason left standing on the month's other rollups is worth being able to see.
      this.log.warn(`could not clear the incomplete stamp on ${monthKey}: ${String(err)}`);
    }
  }

  /** The DISTINCT months that have an account-rollup snapshot (the finalizer's candidate set — bounded by the
   *  retention window, so a persistently-incomplete month keeps being retried until it finalizes or ages out). */
  async distinctAccountMonths(ctx: OrgContext): Promise<string[]> {
    const months = (await this.coll(ctx).distinct('monthKey', { scope: 'account', azureId: null } as never)) as string[];
    return months.sort();
  }

  /** Account-level (org rollup) snapshots since `since`, ascending — the trend read. Scoped to the org collection. */
  async listAccountSnapshotsSince(ctx: OrgContext, since: Date): Promise<CostDoc[]> {
    return this.coll(ctx)
      .find({ scope: 'account', azureId: null, asOf: { $gte: since } } as never)
      .sort({ asOf: 1 } as never)
      .toArray() as Promise<CostDoc[]>;
  }

  /** Prune snapshots older than `cutoff` (bound the per-org collection — the job writes one row per tick). */
  async pruneOlderThan(ctx: OrgContext, cutoff: Date): Promise<void> {
    await this.coll(ctx).deleteMany({ asOf: { $lt: cutoff } } as never);
  }
}
