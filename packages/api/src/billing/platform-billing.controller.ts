import { stripeCurrencyInfo } from '../../../contracts/src/stripe-currency';
import { BadRequestException, Body, ConflictException, Controller, Get, Logger, NotFoundException, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import type { RefundLocalDecisionV1, RefundDecisionPreviewV1, RefundOutsideAttestationV1, RefundHoldReviewV1 } from '@idlezero/contracts';
import { currentRequestId } from '../common/request-context';
import { IsBoolean, IsOptional, IsString, Length, IsArray, IsInt, Min, Max, Matches, Allow } from 'class-validator';
import { Transform } from 'class-transformer';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { MongoService } from '../mongo/mongo.service';
import { OrgStore } from '../org/org-store';
import type { OrgDoc } from '../org/org.service';
import { BillingService, type SubscriptionDoc } from './billing.service';
import { RefundPlanDriftError, StripeService, type RefundExecution } from './stripe.service';
import { settlementVerdict, atCheckpointRev, aggregateRefundOutcomes } from './refund-settlement';
import { refundStatusForPlan, sameRefundInputs, type RefundHold, type RefundPlan } from './stripe-mapping';
import { PlatformReconcileJobService } from './platform-reconcile-job.service';
import { EntitlementService } from './entitlement.service';
import { periodStartFrom, refundEligibility } from './refund-eligibility';
import { PLAN_CATALOG, type PlanTier } from './plans';

/**
 * The period end the REFUND WINDOW may derive a start from — which is not always the one the record holds.
 *
 * `needsReconcile` means the record knows it is incomplete: an ambiguous webhook burst, or an upgrade that changed
 * the period before Stripe's event arrived. Its `currentPeriodEnd` may then belong to the PREVIOUS interval, and
 * deriving a start from it produces a confident wrong number — a monthly end read as a yearly period puts the start
 * a year back and "340 days elapsed" refuses a customer who is thirteen days in.
 *
 * Withholding it here makes `periodStartFrom` return null and `refundEligibility` give its documented fail-closed
 * answer — resolve it by hand — which is honest. The field itself stays intact for everyone else: entitlement reads
 * a missing end as "no grace window" and as "already ended", and the screen shows the renewal date from it.
 */
function refundPeriodEnd(sub: { currentPeriodEnd?: Date | null; needsReconcile?: boolean }): Date | null {
  return sub.needsReconcile ? null : (sub.currentPeriodEnd ?? null);
}

export interface PlatformRefundDoc {
  _id: string; // the Stripe subscription id — one refund plan per canceled subscription
  rootOrgId: string;
  plan: RefundPlan; // FROZEN at cancel time — retries execute these exact amounts, never a recompute
  /** State machine (codex R2): planned → (cancel landed) pending → executing → submitted → succeeded|failed.
   *  planned = the cancel has NOT landed yet — NEVER executable (an active subscription must not be refunded);
   *  aborted = the cancel failed after planning (re-running Cancel replans); none = nothing refundable;
   *  submitted = refunds live at Stripe but not all settled — the refund webhook promotes/demotes it;
   *  held = an earlier refund on the customer's payment has no service/goodwill label, so NOTHING is refunded until a
   *  person decides (owner decision D1 = BYTYPE-HOLD, 2026-09-19). Never terminal, never "nothing refundable".
   *  resolved_outside = a person stated they settled a hold that has no in-system answer (an unreadable invoice, or
   *  a history that changed mid-refund) in Stripe themselves. TERMINAL, and deliberately NOT `none`: "nothing was
   *  owed" and "something was owed and a person settled it elsewhere" must never be counted as the same thing.
   *  terminated_no_refund = an abuse/fraud termination CLAIMED this subscription (D18, 2026-09-25). TERMINAL and
   *  deliberately its own value: `none` says nothing was owed, `aborted` invites a replan, and this says money was
   *  DELIBERATELY not returned. Claimed BEFORE the cancel, because the cancel is what makes the self-heal's
   *  precondition ("Stripe says canceled") true — see terminate(). */
  status: 'planned' | 'pending' | 'executing' | 'submitted' | 'succeeded' | 'failed' | 'none' | 'aborted' | 'held' | 'resolved_outside' | 'terminated_no_refund';
  /** Dead checkpoints of a plan that was re-based after the customer's history changed (archived, never re-matched). */
  supersededCheckpoints?: RefundExecution[];
  /** Who stated a hold was settled outside this system, when, and the hold they closed — written in the SAME update as the status. */
  resolvedOutside?: { by: string | null; at: Date; hold: RefundHold | null; attestation?: RefundOutsideAttestationV1 };
  heldSince?: Date | null;
  reviewRevision?: number;
  /** Who terminated for abuse, when, and the reason they gave — written in the SAME update as the status (D18). */
  terminatedNoRefund?: { by: string | null; at: Date; reason: string };
  /** Who decided a HELD refund, how, and when (D1). The decision re-plans the refund; it is also in the platform audit. */
  holdDecision?: { treatAs?: 'service' | 'goodwill'; decisions?: RefundLocalDecisionV1[]; snapshotDigest?: string; previewDigest?: string; amount?: number; currency?: string | null; revision?: number; by: string | null; at: Date };
  holdDecisionHistory?: Array<NonNullable<PlatformRefundDoc['holdDecision']>>;
  /** When Retry last ATTEMPTED this record. Drives fair scheduling so a stuck record cannot starve the queue. */
  lastRetryAt?: Date;
  executed: RefundExecution[] | null; // new writes are arrays; legacy null/missing is normalized when leased
  lease: { runId: string; at: Date } | null; // execution lease — concurrent cancel/retry cannot double-run
  error: string | null;
  /**
   * WHICH cancel attempt produced this plan (R1-02/R1-03, 2026-09-08).
   *
   * The record used to persist WHAT we owe and never WHAT it was owed for. When a customer asks why the refund
   * was this amount, or an operator finds two cancels in the audit log and one refund record, there was nothing
   * in the row to answer with. The SAME id is stamped on the audit row's detail, so the two are joinable — and
   * it is the request id where one exists, so the server log line joins too (§3.7).
   */
  attemptId?: string;
  /** Whether `attemptId` is the request's own id or a minted one, so a reader knows if it joins to the log. */
  attemptIdSource?: 'request-id' | 'minted';
  /**
   * The instant the plan's amounts were computed AGAINST — deliberately NOT `createdAt`.
   *
   * `refundPlanFromInvoices` prices the USED fraction of every positive service line, so the total is a function
   * of a clock. That clock defaulted inside `computeRefundPlan` and was never recorded, while `createdAt` was a
   * SECOND `new Date()` taken after the Stripe round trip — so the row carried an instant that was not the one
   * the money was derived from. These are different facts and both are now kept: `basisAt` is what the amounts
   * mean, `createdAt` is when the row was written.
   */
  basisAt?: Date;
  /** The cancel mode the plan was computed for. Only `immediate` produces a plan today; recorded, not implied. */
  mode?: 'immediate';
  /**
   * A COUNTER that changes whenever `executed` changes — the version every verdict is computed against.
   *
   * Two writers judge this record: the executor, after its Stripe calls, and the settlement webhook. Both read
   * the checkpoints, decide, and write — and neither used to check that the checkpoints were still the ones it
   * had judged. The executor's lease answers "am I still the executor?"; it says nothing about whether a webhook
   * changed a checkpoint in between, and the answer was a failed refund recorded as complete (B03).
   *
   * `updatedAt` was tried first and is NOT a version: two writes inside one millisecond carry the same Date, and
   * a controlled same-millisecond test walked straight through the guard (B08). A counter cannot collide.
   *
   * Absent on rows written before this field, which is why every read normalises it to 0 and the filter for 0
   * also matches a missing field.
   */
  checkpointsRev?: number;
  /**
   * Set when the self-heal RE-BASED this plan onto the instant the subscription actually ended (B01, 2026-09-10).
   * Present means the frozen amounts answered a different cancellation than the one that happened, and were
   * replaced; `rebasedFrom` keeps what they were so the correction is auditable rather than a silent overwrite.
   */
  rebasedAt?: Date;
  rebasedFrom?: { basisAt: Date | null; total: number };
  /**
   * OPTIONAL ON PURPOSE, and the reason is about stored data rather than about the writers.
   *
   * Both write paths always set all four fields — a new row cannot lack them. But rows written BEFORE
   * 2026-09-08 exist and do not have them, and typing them as required would be the type asserting something
   * about the collection that is not true. The same honesty `executed` already carries beside it ("legacy
   * null/missing is normalized when leased"). Nothing READS them yet, so a legacy row is harmless; when
   * something does, absent must mean "this row predates the causality record", never "no attempt".
   */
  createdAt: Date;
  updatedAt: Date;
}

const LEASE_STALE_MS = 120_000; // an executor heartbeat is per-allocation; 2min of silence = the process died

/**
 * How many refund records ONE press of Retry will execute. These are money-moving Stripe calls made inside a
 * single HTTP request, so the loop cannot be unbounded: an organisation holding many stale records would run
 * past the request timeout and leave a partial result the caller never sees (independent review, 2026-09-10).
 * The bound is what makes the operation finish and be reported; the remainder is DISCLOSED, never dropped, and
 * the next press continues from where this one stopped.
 */
const MAX_RETRY_BATCH = 10;




/**
 * The statuses a Retry can still DO something about. planned/aborted are included because executeRefundRecord
 * self-heals them from Stripe truth (codex R5 #2), so a stuck record must still run even when a terminal
 * (succeeded/none) record sits in front of it.
 *
 * ONE list, read by BOTH the retry itself and the per-row count the operator's screen derives its Retry control
 * from. Two copies of this would drift, and the direction that drift takes is a screen that offers no way to
 * finish a refund the server still considers unfinished.
 */
const ACTIONABLE_REFUND_STATUSES = ['pending', 'failed', 'submitted', 'executing', 'planned', 'aborted'];

/** What the refunds a record already made add up to, by their LIVE state at Stripe (as the webhook keeps it). */
export interface LiveRefundState { settled: number; pending: number; failed: number }
export function liveRefundState(executed: readonly RefundExecution[]): LiveRefundState {
  const out: LiveRefundState = { settled: 0, pending: 0, failed: 0 };
  for (const e of executed) {
    if (e.status === 'succeeded') out.settled += e.amount;
    else if (e.status === 'failed' || e.status === 'canceled') out.failed += e.amount;
    else out.pending += e.amount;
  }
  return out;
}

/** Validate persisted checkpoints before letting them suppress an allocation's Stripe call. */
function assertRefundCheckpoints(plan: RefundPlan, value: unknown): asserts value is RefundExecution[] {
  const invalid = (reason: string): never => { throw new Error(`invalid refund checkpoints: ${reason}; stored data preserved`); };
  if (!Array.isArray(value)) return invalid('expected an array');
  const allocations = new Map(plan.allocations.map((a) => [a.paymentIntent, a.amount]));
  const refundIds = new Set<string>();
  const activePayments = new Set<string>();
  const statuses = new Set(['pending', 'requires_action', 'succeeded', 'failed', 'canceled']);
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalid(`checkpoint ${index} is not an object`);
    const e = entry as Record<string, unknown>;
    if (typeof e.paymentIntent !== 'string' || !e.paymentIntent.trim()
      || typeof e.refundId !== 'string' || !e.refundId.trim()
      || typeof e.status !== 'string' || !statuses.has(e.status)
      || typeof e.amount !== 'number' || !Number.isSafeInteger(e.amount) || e.amount <= 0) {
      invalid(`checkpoint ${index} has invalid fields`);
    }
    const checkpoint = entry as RefundExecution;
    if (allocations.get(checkpoint.paymentIntent) !== checkpoint.amount) invalid(`checkpoint ${index} does not match a plan allocation`);
    if (refundIds.has(checkpoint.refundId)) invalid(`checkpoint ${index} repeats a refund id`);
    refundIds.add(checkpoint.refundId);
    // A failed attempt and its replacement may coexist while settlement converges (F14).
    // Only live checkpoints can suppress execution; never discard failed-attempt evidence here.
    if (checkpoint.status !== 'failed' && checkpoint.status !== 'canceled') {
      if (activePayments.has(checkpoint.paymentIntent)) invalid(`checkpoint ${index} repeats an active allocation`);
      activePayments.add(checkpoint.paymentIntent);
    }
  }
}

export interface RefundOutcome {
  amount: number;
  currency: string | null;
  refunds: RefundExecution[];
  /** true only when EVERY refund has settled 'succeeded' at Stripe — 'pending' is reported as in-flight, never as done. */
  settled: boolean;
  reason?: string;
  /**
   * How many records this attempt did NOT take — the count omitted from the batch it selected. Its own field on
   * purpose: an unfinished run is not a failed one, and saying so through `error` corrupted both the audit
   * outcome and the operator's message.
   *
   * Honest about its precision (review, 2026-09-10): it is a batch-omission count read from ONE snapshot, not a
   * live backlog. A concurrent operator may finish some of them before this response is rendered (overstating),
   * and a cancellation landing meanwhile may add one (understating). It is exact for what it claims — how much
   * this press left behind — and is used to say "press again", never as a balance.
   */
  deferred?: number;
  /** Present when the refund is HELD for a person — the D1 two-amount choice, or a line nobody could classify (F02). */
  held?: RefundHold;
  /** How many records in an aggregated outcome are held — `held` carries only the first. */
  heldCount?: number;
  error: string | null;
}

class RefundHoldRefreshDto { @IsString() subscriptionId!: string; }
class RefundHoldDecisionDto extends RefundHoldRefreshDto {
  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) revision!: number;
  @IsString() @Matches(/^[a-f0-9]{64}$/) snapshotDigest!: string;
  @IsArray() decisions!: RefundLocalDecisionV1[];
  @IsOptional() @IsString() @Matches(/^[a-f0-9]{64}$/) previewDigest?: string;
}
class RefundResolvedOutsideDto extends RefundHoldRefreshDto {
  @IsOptional() @Allow() amountMinor?: number;
  @IsOptional() @Allow() currency?: string;
  @IsOptional() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) revision?: number;
  @IsOptional() @IsString() @Matches(/^[a-f0-9]{64}$/) snapshotDigest?: string;
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function reviewPlan(plan: RefundPlan): RefundPlan {
  if (plan.hold) return plan;
  // A read/refresh never pays. Even a fully labelled history requires an explicit amount preview and confirmation.
  return { ...plan, total: 0, allocations: [], hold: { reason: 'unlabelled-prior-refund', unlabelledAmount: 0, unlabelledCount: 0, ifService: plan.total, ifGoodwill: plan.total } };
}
function holdSnapshot(rec: PlatformRefundDoc): string {
  const p = rec.plan;
  return digest({ checkpointsRev: rec.checkpointsRev ?? 0, executed: rec.executed ?? null, basisAt: rec.basisAt ? new Date(rec.basisAt).toISOString() : null, inputs: p.inputs ?? null,
    total: p.total, currency: p.currency, allocations: p.allocations, hold: p.hold ?? null, sources: p.refundSources ?? null });
}
function atReviewRevision(revision: number) { return { reviewRevision: revision === 0 ? { $in: [0, null] } : revision }; }
export function refundHoldReview(rec: PlatformRefundDoc): RefundHoldReviewV1 {
  const complete = rec.plan.inputs?.version === 2 && typeof rec.plan.inputs.refundSourcesDigest === 'string' && Array.isArray(rec.plan.refundSources);
  return { revision: rec.reviewRevision ?? 0, snapshotDigest: holdSnapshot(rec),
    heldSince: rec.heldSince ? new Date(rec.heldSince).toISOString() : null, snapshotAt: rec.plan.sourcesObservedAt ?? null,
    sources: rec.plan.refundSources ?? [], detailsComplete: complete };
}

class PlatformCancelDto {
  /** true = the subscription ends NOW (entitlement → Free immediately); false/absent = at period end. */
  @IsOptional() @IsBoolean() immediate?: boolean;
  /**
   * The subscription the OPERATOR was looking at when they pressed Cancel.
   *
   * The request used to name only the organisation, and the server cancelled whatever that org's CURRENT
   * subscription happened to be. Between the screen being drawn and the button being pressed those can differ:
   * the displayed subscription ends and the org takes out a new one, and the press then cancels — and refunds —
   * a subscription the operator never saw (independent review, 2026-09-10). A screen that failed to refresh
   * makes the window arbitrarily wide.
   *
   * Optional so existing callers keep working; when present it is CHECKED, and a mismatch is refused rather
   * than resolved in either direction. Refusing is the only safe answer: the operator's intent was about the
   * subscription in front of them, and no server-side guess recovers it.
   */
  @IsOptional() @IsString() expectedSubscriptionId?: string;
}

/**
 * ENDING A SUBSCRIPTION FOR ABUSE OR FRAUD (owner decision D18, 2026-09-24: *"kötüye kullanım ve dolandırıcılık
 * konusunda haklısın bu özellik olmalı. anında iptal olmalı"*).
 *
 * A SEPARATE ROUTE, not a flag on Cancel, and the separation is the point: this act refunds nothing and ends a
 * paying customer's service immediately. A boolean on the existing body would sit one keystroke away from the
 * refunding path in every caller and every console; a differently-named endpoint cannot be reached by accident.
 * It also keeps the refund machinery — plans, leases, checkpoints — entirely out of a path that must not touch it.
 *
 * The REASON is mandatory because this is the only record of why someone's service was cut off, and a blank one
 * makes the audit row unanswerable six months later.
 */
export class PlatformTerminateDto {
  /**
   * Why this account is being cut off. Durably audited; there is no other record of the decision.
   *
   * TRIMMED BEFORE it is measured: `@Length` counts characters, so ten spaces would otherwise be a valid reason —
   * a length check is not a validity check. The pipe runs with `transform: true` (app.setup.ts), which is what
   * makes this fire on a real request and not only in a test.
   */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @Length(10, 500) reason!: string;
  /** The subscription the operator was looking at — same identity guard the refunding cancel carries. */
  @IsOptional() @IsString() expectedSubscriptionId?: string;
}

/**
 * PLATFORM billing oversight (global `admin` role — the operator, §5.2 re-checked server-side, §10 console):
 * every root org's subscription + its Stripe invoices, tier×interval breakdown, force-cancel, and a
 * reconcile sweep that re-syncs the mirror from Stripe truth (the lost-webhook self-repair).
 * READ surfaces expose oversight data; MUTATIONS are audited via structured logs (target org + action).
 */
@Controller('platform/billing')
@UseGuards(RolesGuard)
@Roles('admin')
export class PlatformBillingController {
  /**
   * Per organisation, the QUEUE POSITION the last press finished at — as the sort key of the last record it
   * took, not as an index and not as an id.
   *
   * Three shapes were tried and the first two are defects worth naming, because each looks right until the
   * backlog moves underneath it. An INDEX is meaningless once a record settles or arrives: every position behind
   * it shifts, and a reviewer turned that into a record never attempted across 400 presses. An ID is better but
   * breaks in the ordinary case — the record it names is usually the one that just SETTLED, so the cursor is
   * gone and the press restarts at the head, re-reading the same first records forever while the tail waits.
   *
   * A sort KEY survives both: it describes a place in the ordering rather than a row, so it stays meaningful
   * when the row it came from is gone. Per org, so two organisations cannot move each other's place. Bounded by
   * tenant count.
   */
  private readonly retryCursor = new Map<string, { attemptedAt: number; createdAt: number; id: string }>();
  private readonly log = new Logger(PlatformBillingController.name);
  constructor(
    private readonly mongo: MongoService,
    private readonly billing: BillingService,
    private readonly stripe: StripeService,
    private readonly reconcileJob: PlatformReconcileJobService,
    private readonly entitlement: EntitlementService,
  ) {}

  private subs() {
    return this.mongo.registryCollection<SubscriptionDoc>('subscriptions');
  }
  private orgs() {
    return this.mongo.registryCollection<OrgDoc>('orgs');
  }
  private refunds() {
    return this.mongo.registryCollection<PlatformRefundDoc>('platform_refunds');
  }

  /** All root-org subscriptions + a tier×interval summary — the platform "who pays what, how" view. */
  @Get('subscriptions')
  async subscriptions() {
    const docs = await this.subs().find({}).toArray();
    const orgNames = new Map<string, string>();
    for (const o of await this.orgs().find({ parentId: null } as never).toArray()) orgNames.set(o._id, o.name ?? o._id);
    /**
     * U03 — how many refunds each org still needs a Retry for, read from the SERVER rather than remembered by
     * the screen. The Retry control used to exist only in transient component state, so it vanished on a
     * remount, on opening another panel, or when a second org's flow overwrote the single slot holding it — and
     * with it went the only way to finish a refund that was genuinely still owed. Money outstanding must not
     * depend on a component staying mounted.
     */
    const needing = new Map<string, number>();
    /**
     * ...and a count of the ones NO ROW CAN SHOW. A refund record with no `rootOrgId`, or one naming an org that
     * has no subscription row, has no line on this screen to carry its Retry control — so it would be money
     * outstanding that the operator has no way to see, which is the failure this whole area exists to prevent.
     * Today's cancellation paths cannot produce either shape; that is a reason to keep the number at zero, not a
     * reason to leave the case unreportable if it ever stops being true.
     */
    const knownOrgs = new Set(docs.map((d) => d._id));
    let orphanedRefunds = 0;
    for (const r of await this.refunds().find({ status: { $in: ACTIONABLE_REFUND_STATUSES } } as never).toArray()) {
      if (!r.rootOrgId || !knownOrgs.has(r.rootOrgId)) { orphanedRefunds += 1; continue; }
      needing.set(r.rootOrgId, (needing.get(r.rootOrgId) ?? 0) + 1);
    }
    /**
     * HELD refunds (D1) are not "Retry" work — retrying cannot move them, a DECISION does — so they are listed apart,
     * each with the two amounts the decision chooses between. Server-derived for the same reason as the Retry count:
     * money waiting on a person must not depend on a component staying mounted.
     */
    const held = new Map<string, Array<RefundHold & { subscriptionId: string; currency: string | null; live?: LiveRefundState; review: RefundHoldReviewV1 }>>();
    for (const r of await this.refunds().find({ status: 'held' } as never).toArray()) {
      // A stored row is a document, not an instance of its type: one missing its amounts cannot be decided on screen,
      // so it is counted where the operator is told about refunds no row can carry, never dropped.
      if (!r.rootOrgId || !knownOrgs.has(r.rootOrgId) || !r.plan?.hold) { orphanedRefunds += 1; continue; }
      const list = held.get(r.rootOrgId) ?? [];
      // A hold that already moved money is shown from its checkpoints' LIVE states, not the snapshot taken when it was
      // held: a refund that fails AFTER the hold must not read as refunded (same-model falsification R4).
      const live = r.plan.hold.reason === 'changed-during-refund' ? liveRefundState(r.executed ?? []) : undefined;
      list.push({ subscriptionId: r._id, currency: r.plan.currency, ...r.plan.hold, review: refundHoldReview(r), ...(live ? { live } : {}) });
      held.set(r.rootOrgId, list);
    }
    const rows = docs.map((d) => ({
      rootOrgId: d._id,
      orgName: orgNames.get(d._id) ?? d._id,
      planTier: d.planTier,
      planLabel: PLAN_CATALOG[d.planTier as PlanTier]?.label ?? d.planTier,
      status: d.status,
      billingInterval: d.billingInterval ?? null,
      currentPeriodEnd: d.currentPeriodEnd ? new Date(d.currentPeriodEnd).toISOString() : null,
      pendingDowngradeTier: d.pendingDowngradeTier ?? null,
      stripeSubscriptionId: d.stripeSubscriptionId ?? null,
      lastStripeEventAt: d.lastStripeEventTs ? new Date(d.lastStripeEventTs).toISOString() : null,
      needsReconcile: d.needsReconcile ?? false,
      updatedAt: new Date(d.updatedAt).toISOString(),
      refundsNeedingAction: needing.get(d._id) ?? 0,
      refundHolds: held.get(d._id) ?? [],
    }));
    // tier×interval breakdown of LIVE (active/trialing) subscriptions — the "monthly & yearly records" ask
    const summary: Record<string, { month: number; year: number; unknown: number }> = {};
    for (const r of rows) {
      if (r.status !== 'active' && r.status !== 'trialing') continue;
      const bucket = (summary[r.planTier] ??= { month: 0, year: 0, unknown: 0 });
      bucket[(r.billingInterval as 'month' | 'year') ?? 'unknown'] += 1;
    }
    return { subscriptions: rows, summary, orphanedRefunds };
  }

  /** A root org's Stripe invoices (Stripe is the ledger; links open Stripe-hosted invoice/PDF). */
  @Get('invoices/:rootOrgId')
  async invoices(@Param('rootOrgId') rootOrgId: string) {
    const sub = await this.billing.getSubscription(rootOrgId);
    if (!sub) throw new NotFoundException('no subscription record for this org');
    if (!sub.stripeCustomerId) return { invoices: [] }; // never-subscribed/free — nothing at Stripe
    return { invoices: await this.stripe.listInvoices(sub.stripeCustomerId) };
  }

  private audits() {
    return this.mongo.registryCollection<{ _id: string; action: string; actor: string | null; target: string; detail: Record<string, unknown>; outcome: string; at: Date }>('platform_audit');
  }
  private async audit(action: string, req: Request, target: string, detail: Record<string, unknown>, outcome: string) {
    const r = req as Request & { gatewayPrincipal?: boolean; gatewayContext?: { userId?: string } };
    const actor = r.gatewayPrincipal ? (r.gatewayContext?.userId ?? null) : (req.session?.userId ?? null);
    try {
      await this.audits().insertOne({ _id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, action, actor, target, detail, outcome, at: new Date() });
    } catch (err) {
      this.log.error(`platform audit write failed (${action} ${target} ${outcome}): ${(err as Error).message}`); // loud, never silent
    }
  }

  /** Force-cancel an org's subscription (oversight break-glass — durably audited; immediate or at period end). */
  @Post('subscriptions/:rootOrgId/cancel')
  async cancel(@Param('rootOrgId') rootOrgId: string, @Body() dto: PlatformCancelDto, @Req() req: Request) {
    const sub = await this.billing.getSubscription(rootOrgId);
    if (!sub?.stripeSubscriptionId) throw new BadRequestException('this org has no Stripe subscription to cancel');
    if (dto.expectedSubscriptionId && dto.expectedSubscriptionId !== sub.stripeSubscriptionId) {
      throw new ConflictException(
        'this org\'s subscription changed since the screen was drawn — nothing was canceled; refresh and check before retrying',
      );
    }
    const immediate = dto.immediate === true;
    /**
     * ONE instant and ONE id for this attempt, taken BEFORE the Stripe round trip (R1-02/R1-03).
     *
     * `basisAt` is passed to the planner AND recorded, so the amounts and the instant they were derived from can
     * never disagree — previously the planner defaulted its own clock and nothing wrote it down. `attemptId` is
     * the request id when the ALS scope has one, so the refund record, the audit row and the server log line all
     * join on the same value; a minted fallback is labelled as such rather than pretending to that join.
     */
    const basisAt = new Date();
    const requestId = currentRequestId();
    const attemptId = requestId ?? `cancel-${basisAt.getTime().toString(36)}-${randomBytes(6).toString('hex')}`;
    const attemptIdSource: 'request-id' | 'minted' = requestId ? 'request-id' : 'minted';
    const detail: Record<string, unknown> = { stripeSubscriptionId: sub.stripeSubscriptionId, immediate, attemptId, attemptIdSource };
    let cancellationAlreadyOwed = false;
    if (immediate) {
      // A LIVE record is REUSED, never overwritten (codex R3 #4): a repeated Cancel would otherwise replace a
      // pending/submitted plan with re-prorated amounts, orphan its checkpoints, and open a double-refund path.
      // Replanning is allowed only when no record exists or the previous cancel was aborted.
      const prior = await this.refunds().findOne({ _id: sub.stripeSubscriptionId } as never);
      if (!prior || prior.status === 'aborted') {
        /**
         * THE OWNER'S REFUND RULE (D17, 2026-09-24): money comes back only for a workspace that never used the
         * service, and only inside the window from this period's start. Otherwise the plan runs to the end of the
         * period it was paid for — so the IMMEDIATE cancel is refused and the operator is pointed at the
         * period-end cancel, which is the shape of "paketi korunmalı".
         *
         * Checked HERE, not at the top: a retry over a prior, still-live plan is continuing a cancel that was
         * already authorised. Re-judging it would strand a half-executed refund. Nothing has been cancelled yet
         * at this point, so a refusal leaves the subscription exactly as it was.
         */
        const everUsed = await this.entitlement.hasEverUsedService(rootOrgId);
        const eligibility = refundEligibility({
          everUsed,
          periodStartedAt: periodStartFrom(refundPeriodEnd(sub), sub.billingInterval ?? null, sub.currentPeriodStart ?? null),
          now: basisAt,
        });
        if (!eligibility.ok) {
          await this.audit('subscription.cancel', req, rootOrgId, { ...detail, everUsed, refusedBy: 'refund-policy' }, 'refused-refund-policy');
          throw new ConflictException(`${eligibility.reason} Nothing was canceled.`);
        }
        // Refund plan is computed and PERSISTED **before** the cancel: if Stripe is unreachable the cancel
        // aborts (still retryable as a whole), and once canceled the frozen amounts can never drift on retry.
        let plan: RefundPlan;
        try {
          plan = await this.stripe.computeRefundPlan(sub.stripeSubscriptionId, basisAt);
        } catch (err) {
          await this.audit('subscription.cancel', req, rootOrgId, detail, 'aborted-refund-plan-failed');
          throw new ConflictException(`refund plan could not be computed — the subscription was NOT canceled; retry (${(err as Error).message})`);
        }
        // The WRITE instant, deliberately distinct from `basisAt`: when the row was stored, not what the money means.
        const now = new Date();
        /**
         * 'planned' is NOT executable (codex R2 #1): until the cancel lands, a retry/concurrent call must
         * never refund a still-active subscription. The cancel's success promotes it below.
         *
         * A ZERO-TOTAL PLAN IS BORN 'planned' TOO, and that is the B06 fix (2026-09-10). It used to be written
         * straight to 'none' — a TERMINAL SUCCESS state, recorded BEFORE anyone knew the cancel had happened.
         * The same sentence above already says why that is wrong for a non-zero plan; nothing about it was
         * special-cased by the amount. What made it worse than a mislabel: the proved-failed branch only aborts
         * a 'planned' record, and replanning only happens when the prior record is absent or 'aborted' — so a
         * failed zero-amount cancel left a permanent 'none'. The customer then paid for a real period, cancelled
         * again, and the stale zero plan answered for it: 500 owed, 0 returned, with no way to replan.
         */
        const fresh: PlatformRefundDoc = {
          _id: sub.stripeSubscriptionId, rootOrgId, plan, status: 'planned',
          executed: [], lease: null, error: null,
          attemptId, attemptIdSource, basisAt, mode: 'immediate',
          createdAt: now, updatedAt: now,
        };
        if (!prior) {
          // atomic create-if-absent: a concurrent Cancel's record is preserved, never clobbered
          await this.refunds().updateOne({ _id: sub.stripeSubscriptionId } as never, { $setOnInsert: fresh } as never, { upsert: true });
        } else {
          // CAS: replan only over the aborted record — if another executor already moved it on, keep theirs
          // The REPLAN carries the NEW attempt's causality — the amounts are this attempt's, so the answer to
          // "computed for what, and when" must be too. Leaving the previous attempt's stamps beside fresh
          // amounts would be worse than having none: a plausible answer that is wrong.
          await this.refunds().updateOne({ _id: sub.stripeSubscriptionId, status: 'aborted' } as never, { $set: { rootOrgId, plan, status: fresh.status, executed: [], lease: null, error: null, attemptId, attemptIdSource, basisAt, mode: 'immediate' as const, updatedAt: now } });
        }
        detail.refundPlan = { total: plan.total, currency: plan.currency, allocations: plan.allocations.length };
        // Re-read after planning for a prompt policy refusal. The durable claim immediately before the
        // Stripe cancel is the concurrency guarantee; all managed admissions write the same billing root.
        const everUsedAfterPlan = await this.entitlement.hasEverUsedService(rootOrgId);
        if (everUsedAfterPlan) {
          await this.refunds().updateOne(
            { _id: sub.stripeSubscriptionId, status: 'planned' } as never,
            { $set: { status: 'aborted', error: 'the workspace used the service while the plan was being computed', updatedAt: new Date() } } as never,
          ).catch(() => {});
          await this.audit('subscription.cancel', req, rootOrgId, { ...detail, everUsed: true, refusedBy: 'refund-policy-after-plan' }, 'refused-refund-policy');
          throw new ConflictException(
            'this workspace used the service while the refund was being calculated — the plan runs to the end of the period it was paid for '
            + 'and nothing is refunded. Nothing was canceled. Cancel at period end instead.',
          );
        }
      } else {
        /**
         * A REUSED plan is re-judged HERE, and only where a refusal is still free (cross-model review,
         * 2026-09-25, findings 3 and 5 — one defect shape, so one fix).
         *
         * Eligibility used to be decided once, when the plan was first written, and a retry over a live plan
         * skipped it entirely. The reasoning was sound for its own case — re-judging a HALF-EXECUTED refund
         * would strand it — but it also covered a case where nothing had happened yet: an ambiguous Stripe
         * failure leaves the plan `planned` with the subscription still ACTIVE. The customer then keeps using
         * the product, or day 14 passes, and a retry refunds them anyway. Finding 5 is the same shape on a
         * shorter clock: the first box can be created between the usage check and the cancel.
         *
         * The condition is what makes this safe: re-judge ONLY while nothing has executed AND the plan is still
         * `planned` — the exact state in which, as the branch above already says, "nothing has been cancelled at
         * this point, so a refusal leaves the subscription exactly as it was". A `pending`/`executing`/
         * `submitted` record is money already in motion and is never re-judged.
         */
        if (prior.status === 'planned' && (prior.executed ?? []).length === 0) {
          /**
           * AND ONLY WHILE STRIPE PROVES THE SUBSCRIPTION IS STILL ACTIVE.
           *
           * This condition is the difference between a safe re-judge and a new defect, and the test that used to
           * assert the old behaviour is what made it visible. A `planned` record also survives an INDETERMINATE
           * cancel — Stripe unreachable, the cancel may or may not have committed. Refusing there is NOT free: if
           * the cancel did land, the customer has already lost the service, and the refund for that instant is
           * genuinely owed (B01). So an unprovable state keeps the old behaviour and continues, exactly as the
           * rest of this controller does — it never aborts on a guess.
           */
          /**
           * THREE OUTCOMES, NOT TWO — and collapsing the third into "continue" was my own defect (round-2 review).
           *
           * The first version asked "is it still active?" and treated an UNREACHABLE Stripe as not-active, so it
           * skipped the eligibility check and fell through to `platformCancelSubscription` — issuing a BRAND NEW
           * cancellation with the eligibility question unanswered. The reviewer reproduced it: a transient lookup
           * failure, then a cancel that succeeded, then a refund of 4,200 minor units with zero usage checks. The
           * intent was "do not refuse on a guess"; what it did was "cancel on a guess", which is worse.
           *
           *   active    → re-judge. A refusal here is genuinely free: nothing has been cancelled.
           *   canceled  → continue. The earlier cancel landed, the customer has already lost the service, and the
           *               refund for that instant is owed (B01). Re-judging would take both.
           *   unknown   → do NEITHER. The plan is preserved exactly as the indeterminate path below preserves it,
           *               and no new cancellation is issued. The operator retries when Stripe answers.
           */
          const truth = await this.stripe.retrieveSubscription(sub.stripeSubscriptionId)
            .then((t) => ((t as { status?: string } | null)?.status === 'canceled' ? 'canceled' as const : 'active' as const))
            .catch(() => 'unknown' as const);
          if (truth === 'unknown') {
            await this.audit('subscription.cancel', req, rootOrgId, { ...detail, refusedBy: 'eligibility-unprovable' }, 'indeterminate-retry');
            throw new ConflictException(
              'the subscription\'s state could not be read from Stripe, so whether this refund is still allowed cannot be established — '
              + 'the refund plan is preserved and NOTHING was canceled; retry once Stripe answers',
            );
          }
          if (truth === 'canceled') {
            cancellationAlreadyOwed = true;
            detail.retryNotRejudged = 'Stripe reports the subscription already canceled — the refund for that instant is owed, so refusing would not be free';
          } else {
            const everUsedNow = await this.entitlement.hasEverUsedService(rootOrgId);
            const stillEligible = refundEligibility({
              everUsed: everUsedNow,
              periodStartedAt: periodStartFrom(refundPeriodEnd(sub), sub.billingInterval ?? null, sub.currentPeriodStart ?? null),
              now: basisAt,
            });
            if (!stillEligible.ok) {
              await this.refunds().updateOne(
                { _id: sub.stripeSubscriptionId, status: 'planned' } as never,
                { $set: { status: 'aborted', error: 'no longer eligible when the cancel was retried', updatedAt: new Date() } } as never,
              ).catch(() => {});
              await this.audit('subscription.cancel', req, rootOrgId, { ...detail, everUsed: everUsedNow, refusedBy: 'refund-policy-on-retry' }, 'refused-refund-policy');
              throw new ConflictException(`${stillEligible.reason} Nothing was canceled.`);
            }
          }
        }
        detail.refundPlan = { total: prior.plan.total, currency: prior.plan.currency, allocations: prior.plan.allocations.length, reused: true };
        if (prior.status !== 'planned' || (prior.executed ?? []).length > 0) cancellationAlreadyOwed = true;
      }
    }
    // This transaction shares its root write with every managed-resource admission. Request IDs are not unique
    // ownership proofs: mint a server nonce even when the caller supplies x-request-id.
    const admissionOperationId = `${attemptId}:${randomBytes(12).toString('hex')}`;
    if (immediate && !cancellationAlreadyOwed) {
      await this.entitlement.claimUnusedCancellation(rootOrgId, sub.stripeSubscriptionId, admissionOperationId);
    }
    try {
      await this.stripe.platformCancelSubscription(sub.stripeSubscriptionId, immediate);
    } catch (err) {
      // AMBIGUOUS-ERROR recovery (codex R4): a timeout can throw AFTER Stripe committed the cancel — aborting
      // the plan then would cancel the customer WITHOUT their refund. Ask Stripe for the truth first; only a
      // PROVEN not-canceled subscription aborts the plan.
      if (immediate) {
        await this.entitlement.cancellationOutcome(rootOrgId, sub.stripeSubscriptionId, 'indeterminate', admissionOperationId);
        let truth: { status?: string } | undefined;
        try {
          truth = (await this.stripe.retrieveSubscription(sub.stripeSubscriptionId)) as { status?: string };
        } catch {
          truth = undefined; // INDETERMINATE — retrieval itself failed, proves nothing either way
        }
        if (truth?.status === 'canceled') {
          this.log.warn(`cancel for ${sub.stripeSubscriptionId} threw but Stripe shows canceled — proceeding with the refund (${(err as Error).message})`);
          detail.cancelErrorRecovered = (err as Error).message;
        } else if (truth === undefined) {
          // INDETERMINATE outcome (codex R5 #1): Stripe may or may not have committed the cancel. The plan
          // stays 'planned' (never aborted on a guess) — refund-retry self-heals it once Stripe answers.
          await this.audit('subscription.cancel', req, rootOrgId, detail, 'indeterminate-retry');
          throw new ConflictException(`cancel outcome is INDETERMINATE (Stripe unreachable) — the refund plan is preserved; retry Cancel or Retry refund once Stripe answers (${(err as Error).message})`);
        } else {
          // Stripe PROVED the subscription is not canceled — the planned refund must never become executable
          await this.refunds().updateOne({ _id: sub.stripeSubscriptionId, status: 'planned' } as never, { $set: { status: 'aborted', updatedAt: new Date() } }).catch(() => {});
          await this.failCancel(err, req, rootOrgId, detail);
        }
      } else {
        await this.failCancel(err, req, rootOrgId, detail);
      }
    }
    // IMMEDIATE admin cancel → refund starts RIGHT AWAY (owner rule 2026-07-19). The plan was computed
    // and PERSISTED before the cancel, so the amounts never drift; a failure here leaves a durable
    // 'failed' record the refund-retry endpoint replays (codex: retry must survive the cancel being terminal).
    let refund: RefundOutcome | null = null;
    if (immediate) {
      /**
       * The cancel LANDED, so the plan may become executable — but for THIS cancellation, not for the attempt
       * that happened to compute it. A record reused from an earlier ambiguous attempt still carries that
       * attempt's frozen amounts, and promoting it unchanged refunded a stale figure for a period the customer
       * had since consumed. One helper answers that for both paths.
       */
      const settled = await this.settleOntoActualCancellation(sub.stripeSubscriptionId);
      if (!settled.ok) {
        // The cancel happened; the refund did not, and is NOT reported as done. The record stays `planned`, which
        // is exactly the state the retry path knows how to finish.
        refund = { amount: 0, currency: null, refunds: [], settled: false, error: settled.error };
      } else {
        refund = await this.executeRefundRecord(sub.stripeSubscriptionId);
      }
      detail.refund = refund;
    }
    await this.audit('subscription.cancel', req, rootOrgId, detail, refund?.error ? 'canceled-refund-failed' : 'ok');
    await this.reconcileOne(rootOrgId).catch(() => {}); // reflect Stripe truth promptly (the webhook will confirm again)
    return { canceled: true, immediate, refund };
  }

  /**
   * TERMINATE FOR ABUSE OR FRAUD — immediate, and NOTHING is refunded (owner decision D18, 2026-09-24).
   *
   * D17 says a customer who used the service keeps the plan to the end of the period they paid for. That rule is
   * about REFUNDS and about ordinary cancellation; it was never meant to make an abusive account unstoppable, and
   * the owner carved this out explicitly. Here the money simply stays: no plan is computed and the D17 guard is
   * irrelevant, because nothing is being refunded.
   *
   * REFUSES while an ordinary cancel's refund is still in flight. Terminating underneath a `planned` or `failed`
   * record would leave money owed against a subscription nobody is going to revisit — the operator resolves that
   * first, and the refusal says so.
   *
   * A REFUND RECORD *IS* WRITTEN, and this paragraph replaces an earlier one that said the opposite (2026-09-25).
   * The old text — "no refund record is written, and the D17 guard is irrelevant because nothing is being
   * refunded" — described the intent and not the behaviour: leaving no record is exactly what let the self-heal
   * revive an `aborted` plan once this termination made Stripe report the subscription canceled. A terminal
   * `terminated_no_refund` record is now claimed BEFORE the cancel, and that claim is what actually makes
   * "nothing is refunded" true. Nothing is computed and nothing is paid; the record exists to say so permanently.
   */
  @Post('subscriptions/:rootOrgId/terminate')
  async terminate(@Param('rootOrgId') rootOrgId: string, @Body() dto: PlatformTerminateDto, @Req() req: Request) {
    const sub = await this.billing.getSubscription(rootOrgId);
    if (!sub?.stripeSubscriptionId) throw new BadRequestException('this org has no Stripe subscription to terminate');
    if (dto.expectedSubscriptionId && dto.expectedSubscriptionId !== sub.stripeSubscriptionId) {
      throw new ConflictException(
        'this org\'s subscription changed since the screen was drawn — nothing was terminated; refresh and check before retrying',
      );
    }
    const detail: Record<string, unknown> = { stripeSubscriptionId: sub.stripeSubscriptionId, reason: dto.reason, refunded: false };
    /**
     * CLAIM the refund record — do not merely READ it (cross-model review, 2026-09-25, findings 2 and 4).
     *
     * The previous guard read the record and then acted, which was two defects wearing one shape:
     *
     * (a) IT LET `aborted` THROUGH, AND THE CANCEL BELOW IS WHAT REVIVES IT. `executeRefundRecord` self-heals a
     *     `planned` or `aborted` plan the moment Stripe reports the subscription canceled, re-basing it onto the
     *     actual `ended_at` (B01). A termination CANCELS the subscription — so it manufactured that precondition
     *     itself, and the next Retry paid a refund computed for the termination instant. A termination whose
     *     whole point is "anında iptal, hiçbir iade yok" (D18) returned money. `none` was let through for the
     *     same reason and is claimed too: B06 already showed a stale zero-total plan answering for a later period.
     *
     * (b) A READ IS NOT A RESERVATION. A concurrent Cancel could insert `planned` between the check and the
     *     cancel, leaving a live refund workflow attached to a terminated subscription.
     *
     * One atomic claim closes both: afterwards no state exists that the self-heal will revive, and a concurrent
     * Cancel's create-if-absent cannot make one because the document is already there. It runs BEFORE the Stripe
     * call, so a refusal leaves the subscription exactly as it was.
     *
     * `succeeded` and `resolved_outside` pass through WITHOUT being claimed: money has already moved or a person
     * has already settled it, neither can be revived, and overwriting either would erase the record of a real
     * payment.
     */
    const r = req as Request & { gatewayPrincipal?: boolean; gatewayContext?: { userId?: string } };
    const claimedBy = r.gatewayPrincipal ? (r.gatewayContext?.userId ?? null) : (req.session?.userId ?? null);
    const claimAt = new Date();
    let after: PlatformRefundDoc | null = null;
    try {
      const res = await this.refunds().findOneAndUpdate(
        { _id: sub.stripeSubscriptionId, status: { $in: ['aborted', 'none'] } } as never,
        {
          $set: {
            rootOrgId, status: 'terminated_no_refund' as const, error: null, lease: null, updatedAt: claimAt,
            terminatedNoRefund: { by: claimedBy, at: claimAt, reason: dto.reason },
          },
          $setOnInsert: {
            plan: { total: 0, currency: 'usd', allocations: [], reason: 'terminated for abuse — nothing is refunded (D18)' },
            executed: [], attemptId: `terminate-${claimAt.getTime().toString(36)}`, attemptIdSource: 'minted' as const,
            basisAt: claimAt, mode: 'immediate' as const, createdAt: claimAt,
          },
        } as never,
        { upsert: true, returnDocument: 'after' },
      );
      after = ((res as { value?: PlatformRefundDoc } | null)?.value ?? (res as PlatformRefundDoc | null)) ?? null;
    } catch {
      // A duplicate key means a concurrent writer created the record between the filter and the upsert — exactly
      // the race this claim exists to LOSE safely. Fall through to the re-read, which names the real state.
      after = null;
    }
    if (!after || after.status !== 'terminated_no_refund') {
      // The claim did not take. Re-read so the refusal names the state that actually exists rather than the one
      // we assumed, and so an already-settled refund is still allowed to be terminated over.
      const live = await this.refunds().findOne({ _id: sub.stripeSubscriptionId } as never);
      const settled = live?.status === 'succeeded' || live?.status === 'resolved_outside' || live?.status === 'terminated_no_refund';
      if (!settled) {
        await this.audit('subscription.terminate', req, rootOrgId, detail, 'refused-refund-in-flight');
        throw new ConflictException(
          `a refund for this subscription is still ${live?.status ?? 'in an unknown state'} — resolve or retry it first; nothing was terminated`,
        );
      }
      after = live ?? null;
    }
    detail.refundClaim = after?.status ?? 'none';
    try {
      await this.stripe.platformCancelSubscription(sub.stripeSubscriptionId, true);
    } catch (err) {
      await this.audit('subscription.terminate', req, rootOrgId, detail, 'failed');
      await this.reconcileOne(rootOrgId).catch(() => {}); // a schedule may have been released before the failure
      throw err;
    }
    await this.audit('subscription.terminate', req, rootOrgId, detail, 'ok');
    await this.reconcileOne(rootOrgId).catch(() => {}); // entitlement drops to Free once the mirror catches up
    return { terminated: true, refunded: false, reason: dto.reason };
  }

  /** Shared cancel-failure path: audit + surface (a schedule-release partial failure stays loud). */
  private async failCancel(err: unknown, req: Request, rootOrgId: string, detail: Record<string, unknown>): Promise<never> {
    const destroyed = (err as { pendingChangeDestroyed?: boolean }).pendingChangeDestroyed === true;
    await this.audit('subscription.cancel', req, rootOrgId, detail, destroyed ? 'failed-after-schedule-release' : 'failed');
    if (destroyed) {
      // the customer's scheduled change is gone but the cancel did NOT land — sync the mirror to Stripe
      // truth and tell the operator remediation is needed (codex: never a silent partial failure)
      await this.reconcileOne(rootOrgId).catch(() => {});
      throw new ConflictException(`cancel failed AFTER releasing the customer's scheduled change — re-run or remediate manually (${(err as Error).message})`);
    }
    throw err;
  }

  /**
   * Replay EVERY refund this organisation still owes, each from its own persisted plan (the durable retry codex
   * demanded — the cancel is terminal, so "re-run Cancel" can never be the retry path). Amounts come from the
   * RECORDS, never recomputed.
   *
   * B05 — WHY IT ACTS ON ALL OF THEM RATHER THAN SELECTING ONE. The previous version took the NEWEST record that
   * still needed action. That closed one shadowing case — a newer SETTLED record hiding an older failed one —
   * and left the identical shape facing the other way. An organisation can hold several actionable records at
   * once, one per subscription it has cancelled, so a newer `aborted` record whose plan heals to zero would
   * answer the whole request: the operator reads "Nothing refundable", the UI CLEARS the retry affordance
   * (SaasPlatform.tsx:141), and an older `failed` record owing real money is never executed again by anyone.
   * Selecting ONE record WAS the defect, so selection is gone. Every actionable record runs, OLDEST FIRST — the
   * money owed longest is the most overdue, and a fixed order is what makes a partial failure readable
   * ("everything before the first error ran") instead of arbitrary.
   *
   * Pressing it again is safe: each record executes under its own lease with per-allocation checkpoints, so a
   * record that already paid answers as a no-op report rather than refunding twice.
   */
  /**
   * A person decides a HELD refund (owner decision D1 = BYTYPE-HOLD, 2026-09-19): an earlier refund on the customer's
   * payment carried no service/goodwill label, so the automatic refund waited. `treatAs` says what it was.
   *
   * The plan is RECOMPUTED from Stripe at the instant the subscription actually ended (the record's `basisAt`, already
   * re-based onto `ended_at`), with the decision applied to every unlabelled earlier refund found now — so a refund
   * someone labelled in the dashboard meanwhile is read as labelled, not overridden. The swap is a CAS on `held`: two
   * operators deciding at once cannot both re-plan, and nothing has executed in this state, so no checkpoint is lost.
   * Then it executes like any other refund.
   */
  private async heldRecord(rootOrgId: string, subscriptionId: string): Promise<PlatformRefundDoc> {
    const rec = await this.refunds().findOne({ _id: subscriptionId, rootOrgId } as never);
    if (!rec) throw new NotFoundException('no refund record for this subscription in this organisation');
    if (rec.status !== 'held' || !rec.plan.hold) throw new ConflictException('this refund is not waiting for a decision — refresh');
    return rec;
  }

  @Post('subscriptions/:rootOrgId/refund-hold-refresh')
  async refreshRefundHold(@Param('rootOrgId') rootOrgId: string, @Body() dto: RefundHoldRefreshDto) {
    const rec = await this.heldRecord(rootOrgId, dto.subscriptionId);
    if ((rec.executed ?? []).some(e => !['failed', 'canceled'].includes(e.status))) throw new ConflictException('this refund already moved money; settle the hold in Stripe');
    if (rec.plan.hold?.reason !== 'unlabelled-prior-refund') throw new ConflictException('settle this hold in Stripe; it has no service/goodwill question');
    const basis = rec.basisAt ? new Date(rec.basisAt) : null;
    if (!basis || !Number.isFinite(basis.getTime())) throw new ConflictException('the cancellation instant is unavailable; this refund remains held');
    let plan: RefundPlan;
    try { plan = reviewPlan(await this.stripe.refreshHeldRefundPlan(dto.subscriptionId, basis, rec.plan.metadataGeneration)); }
    catch { throw new ConflictException('Stripe refund details could not be read completely; still held, nothing refunded'); }
    const changed = await this.refunds().updateOne(
      { _id: rec._id, rootOrgId, status: 'held', ...atReviewRevision(rec.reviewRevision ?? 0), ...atCheckpointRev(rec.checkpointsRev ?? 0) } as never,
      { $set: { plan, updatedAt: new Date() }, $inc: { reviewRevision: 1 } } as never);
    if (!changed.matchedCount) throw new ConflictException('the hold changed while it was refreshed — refresh again');
    return { review: refundHoldReview({ ...rec, plan, reviewRevision: (rec.reviewRevision ?? 0) + 1 }) };
  }

  private async prepareHeldDecision(rootOrgId: string, dto: RefundHoldDecisionDto) {
    const rec = await this.heldRecord(rootOrgId, dto.subscriptionId);
    if (rec.plan.hold?.reason !== 'unlabelled-prior-refund') throw new ConflictException('this hold has no service/goodwill answer — settle it in Stripe');
    if ((rec.executed ?? []).some(e => !['failed', 'canceled'].includes(e.status))) throw new ConflictException('this refund already moved money; settle the hold in Stripe');
    const meta = refundHoldReview(rec);
    if (!meta.detailsComplete || dto.revision !== meta.revision || dto.snapshotDigest !== meta.snapshotDigest) throw new ConflictException('the refund details changed or are unavailable — refresh the hold before deciding');
    if (!Array.isArray(dto.decisions) || dto.decisions.length > 1000 || dto.decisions.some(d => !d || typeof d !== 'object' || !/^re_[A-Za-z0-9]+$/.test(d.refundId) || !['service', 'goodwill'].includes(d.treatAs) || Object.keys(d).some(k => !['refundId', 'treatAs'].includes(k)))) throw new BadRequestException('invalid per-refund choices');
    const unknown = meta.sources.filter(r => r.observedKind === 'unlabelled' && !['failed', 'canceled'].includes(r.status));
    const chosen = new Set(dto.decisions.map(d => d.refundId));
    if (chosen.size !== dto.decisions.length || chosen.size !== unknown.length || unknown.some(r => !chosen.has(r.refundId))) throw new BadRequestException('choose exactly once for each displayed unlabelled refund');
    const basis = rec.basisAt ? new Date(rec.basisAt) : null;
    if (!basis || !Number.isFinite(basis.getTime())) throw new ConflictException('the cancellation instant is unavailable; still held');
    let current: RefundPlan; let decided: RefundPlan;
    try { ({ current, decided } = await this.stripe.previewRefundDecision(dto.subscriptionId, basis, dto.decisions, rec.plan.metadataGeneration)); }
    catch { throw new ConflictException('Stripe refund facts or choices could not be verified; still held, nothing refunded'); }
    const fresh = reviewPlan(current);
    if (holdSnapshot({ ...rec, plan: fresh }) !== dto.snapshotDigest || decided.hold || !current.inputs || !decided.inputs || !sameRefundInputs(current.inputs, decided.inputs)) {
      throw new ConflictException('the refund changed since it was shown — nothing refunded; refresh the hold and review again');
    }
    const decisions = [...dto.decisions].sort((a, b) => a.refundId < b.refundId ? -1 : a.refundId > b.refundId ? 1 : 0);
    const preview: RefundDecisionPreviewV1 = { subscriptionId: rec._id, revision: meta.revision, snapshotDigest: dto.snapshotDigest,
      previewDigest: digest({ snapshot: dto.snapshotDigest, decisions, plan: { total: decided.total, currency: decided.currency, allocations: decided.allocations, inputs: decided.inputs } }), amount: decided.total, currency: decided.currency };
    return { rec, plan: decided, decisions, preview };
  }

  @Post('subscriptions/:rootOrgId/refund-hold-preview')
  async previewRefundHold(@Param('rootOrgId') rootOrgId: string, @Body() dto: RefundHoldDecisionDto) {
    const { preview } = await this.prepareHeldDecision(rootOrgId, dto);
    return { preview };
  }

  @Post('subscriptions/:rootOrgId/refund-hold')
  async decideRefundHold(@Param('rootOrgId') rootOrgId: string, @Body() dto: RefundHoldDecisionDto, @Req() req: Request) {
    const { rec, plan, decisions, preview } = await this.prepareHeldDecision(rootOrgId, dto);
    if (dto.previewDigest !== preview.previewDigest) throw new ConflictException('review the current refund amount before confirming');
    const r = req as Request & { gatewayPrincipal?: boolean; gatewayContext?: { userId?: string } };
    const by = r.gatewayPrincipal ? (r.gatewayContext?.userId ?? null) : (req.session?.userId ?? null);
    const decisionHistory = [...(rec.holdDecisionHistory ?? []), ...(rec.holdDecision ? [rec.holdDecision] : [])];
    if (decisionHistory.length > 128) throw new ConflictException('this refund reached its review-history limit; retain the record and contact platform support');
    const dead = (rec.executed ?? []).filter(e => ['failed', 'canceled'].includes(e.status));
    let swapped;
    try {
      swapped = await this.refunds().updateOne(
        { _id: rec._id, rootOrgId, status: 'held', ...atReviewRevision(rec.reviewRevision ?? 0), ...atCheckpointRev(rec.checkpointsRev ?? 0) } as never,
        { $set: { plan, status: refundStatusForPlan(plan), holdDecision: { decisions, snapshotDigest: dto.snapshotDigest, previewDigest: preview.previewDigest, amount: preview.amount, currency: preview.currency, revision: preview.revision, by, at: new Date() }, holdDecisionHistory: decisionHistory, executed: [], supersededCheckpoints: [...(rec.supersededCheckpoints ?? []), ...dead], updatedAt: new Date() }, $inc: { reviewRevision: 1, checkpointsRev: 1 } } as never);
    } catch { throw new ConflictException('the decision result is unknown; refresh before retrying, no further payment was attempted by this request'); }
    if (!swapped.matchedCount) throw new ConflictException('another change on this refund landed first — refresh');
    const refund = await this.executeRefundRecord(rec._id);
    await this.audit('refund.hold-decided', req, rootOrgId, { subscriptionId: rec._id, decisions, snapshotDigest: dto.snapshotDigest, total: plan.total, currency: plan.currency, refund }, refund.error ? 'decided-refund-failed' : 'ok');
    return { refund };
  }

  /**
   * Close a hold that has NO in-system answer, on a person's statement that they settled it in Stripe (refund review
   * 2026-09-22, M7).
   *
   * Two holds are like that: an invoice this system cannot read at face value, and a customer history that changed
   * after part of the refund was paid. Neither can be re-planned into a correct figure — a paid invoice's lines do
   * not change, and a re-plan after money moved would misread this cancellation's own refunds — so the only honest
   * resolution is a person's. Before this route the screen told them to "re-run Cancel", which could not re-plan a
   * held record, so the refund sat held forever.
   *
   * The attestation is written in the SAME update as the status, CAS on the record still holding THAT hold, so two
   * people cannot both close it and the record always says who closed what. A D1 hold is refused: it has a real
   * question, answered through `refund-hold`.
   */
  @Post('subscriptions/:rootOrgId/refund-resolved-outside')
  async resolveRefundOutside(@Param('rootOrgId') rootOrgId: string, @Body() dto: RefundResolvedOutsideDto, @Req() req: Request) {
    const rec = await this.refunds().findOne({ _id: dto.subscriptionId, rootOrgId } as never);
    if (!rec) throw new NotFoundException('no refund record for this subscription in this organisation');
    if (rec.status !== 'held' || !rec.plan.hold) throw new ConflictException(`this refund is not held (it is ${rec.status}) — refresh`);
    if (rec.plan.hold.reason === 'unlabelled-prior-refund') {
      throw new ConflictException('this refund is waiting for a service/goodwill answer — answer it instead; that decides the amount');
    }
    // A refund made before the hold that has not SETTLED yet could still fail — and the person would then have settled
    // a remainder that is short by it. Closing waits until Stripe has answered for every one (falsification R4).
    const hasAmount = dto.amountMinor !== undefined;
    const hasCurrency = dto.currency !== undefined;
    if (hasAmount !== hasCurrency || (hasAmount && (!Number.isSafeInteger(dto.amountMinor) || dto.amountMinor! < 0 || typeof dto.currency !== 'string' || !/^[a-z]{3}$/.test(dto.currency) || !stripeCurrencyInfo(dto.currency) || (['isk', 'ugx'].includes(dto.currency) && dto.amountMinor! % 100 !== 0) || dto.currency !== rec.plan.currency))) throw new BadRequestException('outside amount must be a non-negative integer in this refund currency');
    if (dto.revision !== (rec.reviewRevision ?? 0)) throw new ConflictException('the held record changed — refresh');
    if (dto.snapshotDigest !== holdSnapshot(rec)) throw new ConflictException('the held record changed — refresh');
    const attestation = hasAmount ? { amountMinor: dto.amountMinor!, currency: dto.currency! } : undefined;
    const unsettled = liveRefundState(rec.executed ?? []).pending;
    if (unsettled > 0) {
      throw new ConflictException('a refund made before this was held is still settling at Stripe — wait until it succeeds or fails, then settle the rest');
    }
    const r = req as Request & { gatewayPrincipal?: boolean; gatewayContext?: { userId?: string } };
    const by = r.gatewayPrincipal ? (r.gatewayContext?.userId ?? null) : (req.session?.userId ?? null);
    const at = new Date();
    const closed = await this.refunds().updateOne(
      { _id: dto.subscriptionId, rootOrgId, status: 'held', 'plan.hold.reason': rec.plan.hold.reason, ...atReviewRevision(rec.reviewRevision ?? 0), ...atCheckpointRev(rec.checkpointsRev ?? 0) } as never,
      { $set: { status: 'resolved_outside', resolvedOutside: { by, at, hold: rec.plan.hold, ...(attestation ? { attestation } : {}) }, error: null, updatedAt: at }, $inc: { reviewRevision: 1 } } as never,
    );
    if (closed.matchedCount === 0) throw new ConflictException('the refund changed while this was being closed — refresh');
    await this.audit('refund.resolved-outside', req, rootOrgId, { subscriptionId: dto.subscriptionId, hold: rec.plan.hold, currency: rec.plan.currency, ...(attestation ? { attestation } : {}) }, 'ok');
    return { refund: { amount: 0, currency: rec.plan.currency, refunds: rec.executed ?? [], settled: true, reason: 'settled outside this system by a person', error: null } };
  }

  @Post('subscriptions/:rootOrgId/refund-retry')
  async refundRetry(@Param('rootOrgId') rootOrgId: string, @Req() req: Request) {
    const all = (await this.refunds().find({ rootOrgId } as never).sort({ createdAt: -1 }).toArray()) as PlatformRefundDoc[];
    /**
     * LEAST-RECENTLY-ATTEMPTED FIRST, and this is the whole of why the cap is safe (independent review,
     * 2026-09-10). Taking the OLDEST ten every time looked fair and was not: ten records that fail persistently
     * are the ten oldest forever, so an eleventh, perfectly executable record is never reached no matter how
     * many times the operator presses Retry. That is B05's own shadow rebuilt inside the fix for B05 — the
     * reviewer reproduced it at three presses, thirty calls, and the eleventh record still untouched.
     *
     * Ordering by the last ATTEMPT instead of by age makes progress structural: whatever ran this press carries
     * a fresh stamp and goes to the back, so the next press necessarily reaches records this one could not.
     * A record never attempted sorts first (epoch 0), so nothing new waits behind an old failure either. Age
     * remains the tie-break, which keeps the money owed longest ahead among equals.
     */
    const attemptedAt = (r: PlatformRefundDoc) => r.lastRetryAt?.getTime() ?? 0;
    const actionable = all
      .filter((r) => ACTIONABLE_REFUND_STATUSES.includes(r.status))
      .sort((a, b) => attemptedAt(a) - attemptedAt(b)
        || a.createdAt.getTime() - b.createdAt.getTime()
        // The id breaks the remaining tie. It must be here because the CURSOR compares on it too, and two
        // comparisons claiming to describe one order is how a record gets stepped over forever: with equal
        // timestamps the sort left ids unordered while the cursor demanded a strictly greater one, so the same
        // ten were selected on every press and the eleventh was never attempted (400 presses, zero).
        || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
    /**
     * BUILD THE BATCH AND ROTATE IT IN ONE WALK, preferring records this press can actually rotate.
     *
     * Two defects were fixed here together because they share a cause (independent review, 2026-09-10):
     *
     *  1. STARVATION VIA UNROTATABLE RECORDS. Stamping was isolated per record so one bad write could not abort
     *     the batch — but a record whose stamp keeps rejecting also never moves down the queue, so ten of them
     *     hold the cap forever and an eleventh healthy record is never attempted, however often Retry is pressed.
     *     Isolating the failure was not enough; the SELECTION had to stop rewarding it. So the walk fills the
     *     batch from records it managed to stamp, steps PAST the ones it could not, and only then spends any
     *     slots left over on those — they are still attempted, they simply cannot monopolise the batch.
     *
     *  2. A NO-OP RETRY MUST TOUCH NOTHING. The fallback record — reported when the org owes nothing at all —
     *     was being stamped too, which changed a settled document on a request that did no work. A kept e2e
     *     asserts that document is byte-identical afterwards, and it was right to.
     */
    const targets: PlatformRefundDoc[] = [];
    let deferred = 0;
    if (actionable.length) {
      const attemptStamp = new Date();
      /**
       * A SWEEPING WINDOW OVER THE QUEUE — which is what finally removed this problem rather than moving it.
       *
       * Four earlier versions all tried to fix the ORDER while relying on a durable stamp to rotate records to
       * the back, and each starved whichever group could not be stamped: a reserved share starved the reserve,
       * leftover slots starved the leftovers, and a remembered skip-list starved anything beyond its cap (the
       * reviewer showed 510 unstampable records ahead of a healthy one defeats ANY finite memory). Every one was
       * the same mistake — making progress depend on a WRITE that, by hypothesis, is failing.
       *
       * So progress no longer depends on a write at all. When the backlog fits in one batch, every record is
       * attempted, full stop. When it does not, the window advances by a batch each press, so any record is
       * reached within ceil(total / batch) presses whatever the database does. The cursor is one integer held in
       * memory: losing it on a restart re-reads from the head, which costs a repeated batch, never a record.
       *
       * `lastRetryAt` still matters — it is the DURABLE half, ordering the queue so what was attempted longest
       * ago comes first, across restarts and across instances. The sweep is the part that must keep working when
       * that write does not.
       */
      /**
       * RESUME AFTER THE RECORD THIS ORG LAST TOOK, by identity.
       *
       * `lastRetryAt` is the durable half and does the work whenever the database is writable: a record that was
       * attempted sorts to the back, so the head of the queue is what has waited longest. The cursor is the half
       * that keeps working when that write does NOT — it marches the window through the list by identity, so a
       * record cannot be pinned behind others that can never rotate.
       *
       * Resuming by identity rather than by index is the whole point: a record settling or a cancellation
       * arriving between presses re-numbers everything behind it, and a positional cursor then walks over the
       * same records forever while one of them is never reached.
       *
       * Honest about the limit rather than implying more: a record whose row cannot be WRITTEN at all cannot be
       * refunded either — the executor's lease writes to that same row — so what this guarantees is that such a
       * record cannot stop the OTHERS being reached. Its own failure is reported, not hidden.
       */
      const keyOf = (r: PlatformRefundDoc) => ({ attemptedAt: attemptedAt(r), createdAt: r.createdAt.getTime(), id: r._id });
      const after = (a: { attemptedAt: number; createdAt: number; id: string }, b: typeof a) =>
        a.attemptedAt !== b.attemptedAt ? a.attemptedAt > b.attemptedAt
          : a.createdAt !== b.createdAt ? a.createdAt > b.createdAt
            : a.id > b.id;
      const last = this.retryCursor.get(rootOrgId);
      // The first record PAST where the previous press stopped. Not found — we ran off the end — wraps to the
      // head, which is the only place the queue can continue from.
      const resumeAt = last ? actionable.findIndex((r) => after(keyOf(r), last)) : 0;
      const from = resumeAt > 0 ? resumeAt : 0;
      const window = actionable.length <= MAX_RETRY_BATCH
        ? actionable
        : Array.from({ length: MAX_RETRY_BATCH }, (_, i) => actionable[(from + i) % actionable.length]);
      // Deliberately set AFTER the stamps below, from the last record that could NOT be rotated. See there.

      let lastUnrotated: PlatformRefundDoc | null = null;
      for (const rec of window) {
        targets.push(rec);
        // $max, not $set: two presses race, and an unconditional write lets the SLOWER one push a newer stamp
        // backwards, handing the same batch to the next press. A failure here costs ORDERING, never progress —
        // the sweep above reaches the record regardless.
        const rotated = await this.refunds()
          .updateOne({ _id: rec._id } as never, { $max: { lastRetryAt: attemptStamp } } as never)
          .then(() => true, () => false);
        if (!rotated) lastUnrotated = rec;
      }
      /**
       * THE CURSOR ONLY SURVIVES A PRESS THAT LEFT SOMETHING UNROTATED — and getting this wrong cost a record
       * everything (400 presses, 4,000 attempts, zero for a newcomer).
       *
       * The durable stamp is the primary mechanism: when it works, the records just attempted sort to the back
       * on their own and the head of the queue is genuinely what has waited longest. Keeping a cursor past that
       * point actively fights it — the key was taken BEFORE stamping, so the stamped records moved beyond it
       * while a newly arrived record, carrying no timestamp at all, sorted BEFORE it and was therefore stepped
       * over on every press for as long as the backlog kept churning.
       *
       * So the cursor is set only from the last record this press could NOT rotate, which is exactly the case it
       * exists for: step past the block that cannot move itself. When everything rotated there is nothing to
       * step over, and the cursor is cleared so the next press reads the queue's real head.
       */
      if (lastUnrotated) this.retryCursor.set(rootOrgId, keyOf(lastUnrotated));
      else this.retryCursor.delete(rootOrgId);
      deferred = actionable.length - targets.length;
    } else if (all.length) {
      // Nothing actionable: report honestly rather than 404-ing an org that simply owes nothing — and a HELD record,
      // when there is one, before any settled one, so "nothing refundable" is never the answer while money waits on a
      // person (same-model falsification R6: the newest record could be `none` beside an older hold).
      targets.push(all.find((r) => r.status === 'held') ?? all[0]);
    }
    if (!targets.length) throw new NotFoundException('no refund record for this org — nothing to retry');
    const results: Array<{ subscriptionId: string; outcome: RefundOutcome }> = [];
    // SEQUENTIAL on purpose: these are money-moving Stripe calls, and a deterministic order is what lets the
    // audit row be read as a sequence rather than a set of races.
    for (const rec of targets) {
      /**
       * FAULT-ISOLATED PER RECORD, and this is not defensive noise — it is the difference between a delay and a
       * starvation (independent review, 2026-09-10). `executeRefundRecord` returns most failures as values, but
       * not all of them: a rejected re-base write throws, and an uncaught throw here abandoned the whole batch
       * BEFORE the audit row was written. One poisoned record then took every healthy record with it on every
       * press — the reviewer reproduced five presses with eight healthy records never executed and no audit at
       * all. Catching per record turns that record into one failed row among many, which is what it actually is.
       *
       * The error is not swallowed (§1.1): it becomes this record's outcome, reaches the audit row, and reaches
       * the operator through the aggregate's first-error rule.
       */
      const outcome = await this.executeRefundRecord(rec._id).catch((err: unknown) => ({
        amount: rec.plan.total, currency: rec.plan.currency, refunds: [], settled: false,
        error: err instanceof Error ? err.message : String(err),
      } as RefundOutcome));
      results.push({ subscriptionId: rec._id, outcome });
    }
    const summary = aggregateRefundOutcomes(results.map((r) => r.outcome)) as RefundOutcome;
    /**
     * A BOUNDED batch must SAY it was bounded — and say it in a field of its own.
     *
     * The first version of this put the remainder in `error`, reasoning that `error` is what the web branches on
     * to keep the Retry control on screen. The reviewer showed that costs more than it buys, twice over: ten
     * successful refunds plus one deferred record were written to the audit row as `outcome: 'failed'` and shown
     * to the operator as "Refund retry failed again", and `summary.error ?? …` meant that whenever something
     * genuinely DID fail the deferred count was suppressed entirely — the one number that says work remains,
     * dropped in exactly the case where work most obviously remains.
     *
     * `deferred` is therefore its own field, always present when non-zero, orthogonal to `error`. Incomplete and
     * failed are different states and are now reported as different states.
     */
    const refund: RefundOutcome = deferred > 0 ? { ...summary, deferred } : summary;
    // The audit row keeps every record's own outcome; the response carries the one summary the caller can act on.
    await this.audit('refund.retry', req, rootOrgId, { subscriptionIds: targets.map((t) => t._id), results, refund, deferred },
      refund.error ? 'failed' : deferred > 0 ? 'incomplete' : 'ok');
    return { refund };
  }

  /** Execute the persisted refund plan under a LEASE; the record's status tracks the truthful outcome. */
  /**
   * `depth` bounds the self-heal re-read. The heal is a CAS, so a re-read normally lands on a DIFFERENT status
   * and settles at once; a concurrent writer putting the record back would otherwise let this call itself without
   * end, on a money path. One re-read is all the protocol needs, so a second is refused loudly rather than looped.
   */
  /**
   * Put the stored plan on the instant the subscription ACTUALLY ended, and settle where it lands — in ONE write.
   *
   * This is the whole of the causality rule, in one place, because having it in only one of the two paths is how
   * it was still wrong after the first attempt at it. A refund plan is computed for a particular cancel attempt;
   * "the subscription is canceled" cannot say WHICH cancellation, and the two ways a frozen plan becomes
   * executable both had to ask.
   *
   * WHAT THE SINGLE WRITE BUYS, beyond tidiness. The plan and the status it implies are written from the SAME
   * recomputation, so they cannot disagree. The previous version derived the status from a LOCAL total and wrote
   * it beside a plan the document might not hold: with two concurrent cancels, `$setOnInsert` preserves the
   * FIRST document while the second caller keeps its own total, and a caller that computed zero then promoted
   * somebody else's 500 plan to `none` — a genuinely owed refund silently settled at zero. A local total and a
   * stored plan are two answers to one question.
   *
   * The CAS is `planned|aborted` on purpose: those are exactly the states in which nothing has executed, so
   * replacing the amounts orphans no checkpoint and contradicts no lease.
   *
   * Failure is fail-closed and says which kind. A cancellation Stripe cannot date, or a plan that cannot be
   * recomputed, leaves the record `planned` — executable later by the retry path, never executed on a guess.
   */
  private async settleOntoActualCancellation(
    subscriptionId: string,
  ): Promise<{ ok: true; total: number; currency: string | null } | { ok: false; error: string }> {
    /**
     * NOTHING TO RE-BASE unless the record is still in a state where a re-base is legitimate. Checked BEFORE any
     * Stripe call, not just relied on in the CAS below: a repeated cancel on a live record would otherwise list
     * the customer's invoices again on every attempt and throw the answer away, and "the write refuses it" is a
     * correctness argument, not a reason to do the work.
     */
    const current = await this.refunds().findOne({ _id: subscriptionId } as never);
    if (!current || (current.status !== 'planned' && current.status !== 'aborted')) {
      return { ok: true, total: current?.plan.total ?? 0, currency: current?.plan.currency ?? null };
    }
    const truth = await this.stripe.retrieveSubscription(subscriptionId).catch(() => null);
    /**
     * `ended_at`, NOT `canceled_at` — and this project's own type already said so.
     *
     * `canceled_at` is when the cancellation was REQUESTED. For a period-end cancel those are different instants:
     * the request lands weeks before the service actually stops, and re-basing onto it charges a refund for time
     * the customer went on to use. An independent re-review measured exactly that — nothing owed, 321 refunded.
     * `stripe-mapping.ts:43` documents the distinction in one line ("set when the subscription ACTUALLY ended"),
     * so this was not a subtlety I had to discover; it was one I did not look up.
     *
     * An immediate cancel sets both to the same moment, so this is strictly more correct, never less.
     */
    const endedAtUnix = (truth as { ended_at?: number | null } | null)?.ended_at ?? null;
    if (typeof endedAtUnix !== 'number' || !Number.isFinite(endedAtUnix)) {
      return { ok: false, error: 'the subscription is canceled but Stripe did not report when it ended — the refund plan cannot be shown to answer this cancellation; retry once Stripe reports it' };
    }
    const endedAt = new Date(endedAtUnix * 1000);
    let rebased: RefundPlan;
    try {
      rebased = await this.stripe.computeRefundPlan(subscriptionId, endedAt, { metadataGeneration: current.plan.metadataGeneration ?? 1 });
    } catch (err) {
      return { ok: false, error: `the refund could not be re-computed for the actual cancellation instant — not executed; retry (${(err as Error).message})` };
    }
    const priorBasis = current.basisAt ? new Date(current.basisAt).getTime() : null;
    const changed = rebased.total !== current.plan.total || priorBasis !== endedAt.getTime();
    await this.refunds().updateOne(
      { _id: subscriptionId, status: { $in: ['planned', 'aborted'] } } as never,
      { $set: {
        plan: rebased,
        basisAt: endedAt,
        // `held` first: a held plan has total 0 by construction, and reading that as `none` would record "nothing
        // refundable" — a terminal success — for money that is owed pending a person's decision (D1).
        status: refundStatusForPlan(rebased),
        heldSince: rebased.hold ? new Date() : null,
        reviewRevision: (current.reviewRevision ?? 0) + 1,
        updatedAt: new Date(),
        ...(changed ? { rebasedAt: new Date(), rebasedFrom: { basisAt: current.basisAt ?? null, total: current.plan.total } } : {}),
      } } as never,
    );
    return { ok: true, total: rebased.total, currency: rebased.currency };
  }

  /**
   * The customer's history changed after this plan was computed (refund review 2026-09-22, M1).
   *
   * BEFORE any of its refunds landed, the plan is simply stale: it goes back to `planned` under our lease and is
   * re-based from Stripe, where D1 and D7 then read the new refund or credit note like any other. AFTER one landed, a
   * re-plan would count this cancellation's own refunds as refunds of something else, so the record is HELD for a
   * person with what was already paid and what changed — and nothing further is refunded.
   */
  private async onRefundPlanDrift(subscriptionId: string, runId: string, plan: RefundPlan, err: RefundPlanDriftError, depth: number): Promise<RefundOutcome> {
    if (!err.moneyMoved) {
      /**
       * Nothing of this plan is live — no live checkpoint and no live refund of this cancellation at Stripe — so any
       * checkpoints left are DEAD ones (failed / canceled). They are archived, not carried into the re-plan
       * (falsification R3): kept, they no longer matched the new plan's allocations and `assertRefundCheckpoints`
       * refused every Retry forever — measured, 0 refunds and a record stuck `failed`. Archived rather than deleted,
       * because they are the history of what was tried.
       */
      const before = await this.refunds().findOne({ _id: subscriptionId, 'lease.runId': runId } as never);
      if (before?.holdDecision?.decisions) {
        // A confirmed amount cannot authorize a different automatic re-plan after the confirming CAS.
        let review = reviewPlan(plan);
        try { if (before.basisAt) review = reviewPlan(await this.stripe.refreshHeldRefundPlan(subscriptionId, new Date(before.basisAt), before.plan.metadataGeneration)); }
        catch { /* Old facts remain stale until an explicit complete refresh succeeds. */ }
        const dead = (before.executed ?? []).filter(e => ['failed', 'canceled'].includes(e.status));
        const held = await this.refunds().updateOne(
          { _id: subscriptionId, 'lease.runId': runId, ...atReviewRevision(before.reviewRevision ?? 0), ...atCheckpointRev(before.checkpointsRev ?? 0) } as never,
          { $set: { plan: review, status: 'held', lease: null, error: null, executed: [], supersededCheckpoints: [...(before.supersededCheckpoints ?? []), ...dead], heldSince: new Date(), updatedAt: new Date() }, $inc: { reviewRevision: 1, checkpointsRev: 1 } } as never);
        if (!held.matchedCount) return { amount: 0, currency: plan.currency, refunds: [], settled: false, error: 'the refund changed again; refresh before deciding' };
        return { amount: 0, currency: review.currency, refunds: [], settled: false, held: review.hold, reason: 'the confirmed refund facts changed; review and confirm the current amount', error: null };
      }
      const dead = (before?.executed ?? []).filter((e) => e.status === 'failed' || e.status === 'canceled');
      const back = await this.refunds().updateOne(
        { _id: subscriptionId, 'lease.runId': runId } as never,
        { $set: {
          status: 'planned', lease: null, error: null, executed: [], updatedAt: new Date(),
          supersededCheckpoints: [...(before?.supersededCheckpoints ?? []), ...dead],
        }, $inc: { checkpointsRev: 1 } } as never,
      );
      if (back.matchedCount === 0) {
        return { amount: plan.total, currency: plan.currency, refunds: [], settled: false, error: 'lost the refund execution lease while re-planning — retry' };
      }
      const healed = await this.settleOntoActualCancellation(subscriptionId);
      if (!healed.ok) return { amount: plan.total, currency: plan.currency, refunds: [], settled: false, error: healed.error };
      return this.executeRefundRecord(subscriptionId, depth + 1);
    }
    const current = await this.refunds().findOne({ _id: subscriptionId } as never);
    const refundedSoFar = (current?.executed ?? [])
      .filter((e) => e.status !== 'failed' && e.status !== 'canceled')
      .reduce((sum, e) => sum + e.amount, 0);
    const hold: RefundHold = { reason: 'changed-during-refund', refundedSoFar, plannedTotal: plan.total, what: err.what, ...err.changes };
    const held = await this.refunds().updateOne(
      { _id: subscriptionId, 'lease.runId': runId } as never,
      { $set: { status: 'held', lease: null, error: null, 'plan.hold': hold, heldSince: new Date(), reviewRevision: (current?.reviewRevision ?? 0) + 1, updatedAt: new Date() } } as never,
    );
    if (held.matchedCount === 0) {
      return { amount: plan.total, currency: plan.currency, refunds: current?.executed ?? [], settled: false, error: 'lost the refund execution lease while holding it — retry' };
    }
    return { amount: refundedSoFar, currency: plan.currency, refunds: current?.executed ?? [], settled: false, reason: `held — ${err.message}`, held: hold, error: null };
  }

  private async executeRefundRecord(subscriptionId: string, depth = 0): Promise<RefundOutcome> {
    if (depth > 1) {
      return { amount: 0, currency: null, refunds: [], settled: false,
        error: 'the refund record kept changing underneath this request — not executed; retry' };
    }
    const rec = await this.refunds().findOne({ _id: subscriptionId } as never);
    if (!rec) return { amount: 0, currency: null, refunds: [], settled: false, reason: 'no refund record', error: null };
    if (rec.status === 'none') return { amount: 0, currency: rec.plan.currency, refunds: [], settled: true, reason: rec.plan.reason ?? 'nothing refundable', error: null };
    if (rec.status === 'held') {
      // NOT settled and NOT an error: nothing failed — a person has to decide. A hold that already moved money reports
      // the refunds it made and their live total, not "0 and no refunds" (falsification R8).
      const moved = rec.plan.hold?.reason === 'changed-during-refund';
      const live = liveRefundState(rec.executed ?? []);
      return {
        amount: moved ? live.settled + live.pending : 0, currency: rec.plan.currency, refunds: moved ? rec.executed ?? [] : [], settled: false,
        reason: moved ? 'held — the payment history changed while the refund was being paid; a person settles the rest' : rec.plan.reason ?? 'held for a decision',
        ...(rec.plan.hold ? { held: rec.plan.hold } : {}), error: null,
      };
    }
    if (rec.status === 'succeeded') return { amount: rec.plan.total, currency: rec.plan.currency, refunds: rec.executed ?? [], settled: true, reason: 'already refunded', error: null };
    if (rec.status === 'resolved_outside') return { amount: 0, currency: rec.plan.currency, refunds: rec.executed ?? [], settled: true, reason: 'settled outside this system by a person', error: null };
    // TERMINAL, and it answers BEFORE the planned/aborted self-heal below — that branch is what an abuse
    // termination used to revive (D18, 2026-09-25). Nothing is owed and nothing may be replanned.
    if (rec.status === 'terminated_no_refund') return { amount: 0, currency: rec.plan.currency, refunds: rec.executed ?? [], settled: true, reason: 'terminated for abuse — nothing is refunded', error: null };
    if (rec.status === 'planned' || rec.status === 'aborted') {
      // SELF-HEAL from Stripe truth (codex R4): a crash between the cancel and the promotion — or an
      // ambiguous cancel marked aborted by a losing concurrent request — leaves a canceled customer with a
      // frozen plan stuck in a non-executable state. If Stripe PROVES the subscription is canceled, the plan
      // promotes and executes; only a genuinely un-canceled subscription keeps the refusal.
      const truth = await this.stripe.retrieveSubscription(subscriptionId).catch(() => null);
      // The `&& rec.plan.total > 0` that used to guard this is gone (B06, 2026-09-10). A zero-total plan whose
      // cancel DID land is finished, not stuck: leaving it 'planned' made this path answer "the cancel has not
      // landed" about a subscription Stripe had just confirmed canceled.
      if ((truth as { status?: string } | null)?.status === 'canceled') {
        /**
         * B01 — "the subscription is canceled" was never enough. It does not say WHICH cancellation, and this
         * plan was computed for one particular attempt.
         *
         * The failure it produced: attempt #1 computes 500 for the unused remainder and its cancel comes back
         * AMBIGUOUS, so the plan is preserved rather than aborted (never aborted on a guess). The customer keeps
         * the service and consumes the whole period. Something else cancels the subscription later. This branch
         * then saw `status === 'canceled'`, promoted the frozen 500, and refunded money that was no longer owed.
         *
         * WHY NOT RECOMPUTE "NOW", which is the obvious repair and is WRONG. If attempt #1's cancel really did
         * land, the service stopped then and 500 really is owed; recomputing at the present instant would answer
         * 0 and underpay a customer whose subscription ended weeks ago. The independent review derived exactly
         * that counterexample, and a fix that traded over-refunding for under-refunding would not be a fix.
         *
         * WHY NOT A TOLERANCE WINDOW either — "is the cancellation instant close enough to `basisAt` to be the same event?"
         * That buys a magic number whose edges fail silently: a slow request, clock skew, or a retry lands on the
         * wrong side and nothing says so.
         *
         * THE RULE, and it needs neither: a refund plan must be computed for THE INSTANT THE SUBSCRIPTION
         * ACTUALLY ENDED. Stripe reports that instant as `ended_at`, so the plan is re-based onto it. Where
         * attempt #1 did land, that instant IS this plan's basis and the numbers come back the same — the freeze
         * becomes a check rather than a guess. Where a later cancellation ended it, the numbers become the ones
         * that cancellation owes. One rule answers both, and the frozen-amount guarantee is untouched where it
         * matters: nothing has executed in this state, so there are no checkpoints for a re-base to orphan.
         */
        const healed = await this.settleOntoActualCancellation(subscriptionId);
        if (!healed.ok) {
          return { amount: rec.plan.total, currency: rec.plan.currency, refunds: [], settled: false, error: healed.error };
        }
        /**
         * ALWAYS re-read. `rec` is stale BY CONSTRUCTION now — its plan is the one just replaced — and the
         * executor below must work from what is persisted, never from the snapshot that motivated the change.
         * This also covers a concurrent writer having moved the record out from under the CAS, and a zero total
         * that has just become terminal `none` (whose answer is phrased once, at the top of this method).
         */
        return this.executeRefundRecord(subscriptionId, depth + 1);
      } else if (rec.status === 'planned') {
        return { amount: rec.plan.total, currency: rec.plan.currency, refunds: [], settled: false, error: 'the cancel has not landed for this plan — refunds start only after cancellation' };
      } else {
        return { amount: 0, currency: rec.plan.currency, refunds: [], settled: false, reason: 'the cancel was aborted — re-run Cancel to replan', error: null };
      }
    }
    // LEASE (codex R2 #7): CAS pending|failed|submitted → executing; a fresh concurrent lease is refused,
    // a stale one (dead process) is taken over. Only the lease-holder may write the final status.
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const now = new Date();
    const leased = await this.refunds().findOneAndUpdate(
      {
        _id: subscriptionId,
        $or: [
          { status: { $in: ['pending', 'failed', 'submitted'] } },
          { status: 'executing', 'lease.at': { $lt: new Date(now.getTime() - LEASE_STALE_MS) } },
        ],
      } as never,
      // The lease and legacy conversion share one atomic update. $ifNull preserves existing arrays,
      // including concurrent webhook statuses, and leaves malformed non-null data for explicit refusal.
      [{ $set: { status: 'executing', lease: { runId, at: now }, executed: { $ifNull: ['$executed', []] }, updatedAt: now } }],
      { returnDocument: 'after' },
    );
    if (!leased) return { amount: rec.plan.total, currency: rec.plan.currency, refunds: [], settled: false, error: 'a refund execution is already in progress — retry shortly' };
    const plan = leased.plan; // F13: plan and checkpoints must come from the SAME acquired lease snapshot
    try {
      const checkpoints = leased.executed;
      assertRefundCheckpoints(plan, checkpoints);
      await this.stripe.executeRefundPlan(subscriptionId, plan, checkpoints, async (result) => {
        // CHECKPOINT each allocation the moment its Stripe call lands (fenced on OUR lease) — a crash
        // between allocations resumes from here, independent of Stripe listing windows (codex R2 #5)
        const cp = await this.refunds().updateOne(
          { _id: subscriptionId, 'lease.runId': runId } as never,
          { $push: { executed: result } as never, $set: { 'lease.at': new Date(), updatedAt: new Date() }, $inc: { checkpointsRev: 1 } as never },
        );
        if (cp.matchedCount === 0) throw new Error('lost the refund execution lease — another executor took over; no further Stripe calls');
      });
      // TERMINAL state from the DB record, NOT in-memory results (codex R3 #2): a settlement webhook may have
      // updated a checkpoint's status while we executed — re-read and never $set `executed` here, so a
      // webhook-written failed/succeeded is preserved. 'pending' stays submitted; only settled money is done.
      const freshRec = await this.refunds().findOne({ _id: subscriptionId } as never);
      const entries = freshRec?.executed ?? [];
      // The version these entries came from. The terminal write below is only valid against it.
      const judgedRev = freshRec?.checkpointsRev ?? 0;
      /**
       * ONE verdict, shared with the webhook (F14). This used to take the FIRST dead checkpoint, pull only that
       * one, and then judge completion with `every()` over a list that still held the others — so two failure
       * webhooks during one execution left a survivor that voted against completion forever. The pull stays: it
       * is what lets the resume rule re-attempt exactly the dead allocation, and deleting it would move money.
       * What changed is that ALL the dead ids are pulled, so the next read has no dead entry left to vote against
       * completion.
       */
      const verdict = settlementVerdict(entries, plan.allocations.length);
      const finalStatus = verdict.status;
      const terminal = await this.refunds().updateOne(
        // Fenced on the lease AND on the checkpoints this verdict was computed from. The lease alone answers
        // "am I still the executor?" — a settlement webhook can change a checkpoint without taking it (B03).
        { _id: subscriptionId, 'lease.runId': runId, ...atCheckpointRev(judgedRev) } as never,
        {
          $set: { status: finalStatus, lease: null, error: verdict.error, updatedAt: new Date() },
          ...(verdict.dead.length
            ? { $pull: { executed: { refundId: { $in: verdict.dead } } } as never, $inc: { checkpointsRev: 1 } as never }
            : {}),
        } as never,
      );
      /**
       * The write is FENCED on the lease, and now it is also OBSERVED.
       *
       * The fence was already here; what was missing is that nothing read its answer. A zero match means another
       * executor took the lease while this one was finishing, so this record's terminal state belongs to them —
       * and returning our verdict anyway would report an outcome we did not write. Same defect as the webhook's
       * unchecked success log, on the other writer (F14).
       */
      if (terminal.matchedCount === 0) {
        this.log.warn(
          `refund ${subscriptionId}: the execution lease moved before the terminal write landed — reporting the record as it stands, not the verdict this run computed`,
        );
        const owned = await this.refunds().findOne({ _id: subscriptionId } as never);
        const asStored = settlementVerdict(owned?.executed ?? [], plan.allocations.length);
        return {
          amount: plan.total,
          currency: plan.currency,
          refunds: owned?.executed ?? entries,
          settled: asStored.settled,
          error: asStored.error,
        };
      }
      let reportedSettled = verdict.settled;
      let reportedEntries = entries;
      if (finalStatus === 'submitted') {
        // close the webhook-during-terminal-write window (codex R4 NON-BLOCKING): if every checkpoint settled
        // while we were writing, promote now — otherwise the settlement that already arrived would be lost.
        const after = await this.refunds().findOne({ _id: subscriptionId } as never);
        // Same verdict function, so the recheck cannot disagree with the write it is rechecking.
        const done = settlementVerdict(after?.executed ?? [], plan.allocations.length).settled;
        if (done) {
          await this.refunds().updateOne({ _id: subscriptionId, status: 'submitted' } as never, { $set: { status: 'succeeded', error: null, updatedAt: new Date() } });
          reportedSettled = true; // the response reflects the promotion, not the stale pre-recheck view
          reportedEntries = after?.executed ?? entries;
        }
      }
      // The RESPONSE says exactly what the record says — one verdict, one error, no second phrasing that could
      // drift from it. Naming only the first dead refund here was how a second failure stayed invisible.
      return { amount: plan.total, currency: plan.currency, refunds: reportedEntries, settled: reportedSettled, error: verdict.error };
    } catch (err) {
      if (err instanceof RefundPlanDriftError) return this.onRefundPlanDrift(subscriptionId, runId, plan, err, depth);
      const message = (err as Error).message;
      await this.refunds().updateOne(
        { _id: subscriptionId, 'lease.runId': runId } as never, // fenced: never clobber another executor's outcome
        { $set: { status: 'failed', lease: null, error: message, updatedAt: new Date() } },
      ).catch(() => {});
      return { amount: plan.total, currency: plan.currency, refunds: [], settled: false, error: message };
    }
  }

  /**
   * Reconcile sweep — ASYNC (owner ask): starts a single-flight background job and returns immediately;
   * the UI polls /reconcile/status for live progress. The self-repair for lost webhooks, safe any time.
   */
  @Post('reconcile')
  async reconcile() {
    return this.reconcileJob.start();
  }

  /** The running/last sweep's live progress (cheap read — the UI polls this while a job runs). */
  @Get('reconcile/status')
  async reconcileStatus() {
    return { job: await this.reconcileJob.status() };
  }

  private reconcileOne(rootOrgId: string) {
    return this.reconcileJob.reconcileOne(rootOrgId); // shared engine (the cancel's prompt mirror refresh)
  }
}

/**
 * Cross-org overview for the platform console (global `admin`): every ROOT org with its managed-box count and
 * suspension state. Spend is intentionally null until platform-level cost aggregation is wired — the UI renders
 * "—" (an unknown is NEVER a fabricated $0, DOMAIN honesty).
 */
@Controller('mt/platform')
@UseGuards(RolesGuard)
@Roles('admin')
export class PlatformOrgsController {
  constructor(
    private readonly mongo: MongoService,
    private readonly orgStore: OrgStore,
  ) {}

  @Get('orgs')
  async orgs() {
    const roots = await this.mongo.registryCollection<OrgDoc>('orgs').find({ parentId: null } as never).toArray();
    return Promise.all(
      roots.map(async (o) => ({
        id: o._id,
        name: o.name ?? o._id,
        // tenant data is reachable ONLY via the OrgStore choke point — registryCollection structurally
        // refuses o_* namespaces (the isolation barrier this endpoint 500'd on before, §4.1)
        boxes: await this.orgStore.for(o._id).collection('vms').countDocuments({}),
        spend: null, // platform-level cost aggregation not wired yet — disclosed, not fabricated
        currency: 'USD',
        state: o.suspendedAt ? ('suspended' as const) : ('active' as const),
      })),
    );
  }
}
