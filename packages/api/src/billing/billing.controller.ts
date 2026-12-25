import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers, HttpCode, HttpStatus, Logger, Post, Query, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, Min } from 'class-validator';
import type { Request } from 'express';
import Stripe from 'stripe';
import { OrgContextGuard } from '../org/org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org/org-roles.guard';
import { CurrentOrg } from '../org/current-org.decorator';
import { Public } from '../auth/public.decorator';
import type { OrgContext } from '../org/org.service';
import { BillingService } from './billing.service';
import { MongoService } from '../mongo/mongo.service';
import type { PlatformRefundDoc } from './platform-billing.controller';
import { StripeService } from './stripe.service';
import { settlementVerdict, TERMINAL_REFUND_STATUSES, isTerminalRefundStatus, acceptsRefundStatus, atCheckpointRev } from './refund-settlement';
import { EntitlementService } from './entitlement.service';
import { PLAN_CATALOG, PLAN_TIERS, PlanTier, canDowngradeTo } from './plans';
import type { BillingInterval } from './stripe.service';
// RELATIVE, not '@idlezero/contracts', and deliberately so — the same shape `secrets/vault-secrets.ts` uses for
// `../../../vault-boot/src/index`. The api's build emits the sibling package's sources INTO its own dist, so a
// relative import ships self-contained; a bare `@idlezero/contracts` specifier compiles to `require("@idlezero/contracts")`,
// which in the runtime image resolves through a symlink to `packages/contracts` that the image does not copy.
// Measured the hard way (2026-09-24): every test and the whole build stayed green, the image BUILT fine, and the
// api then crash-looped on boot with MODULE_NOT_FOUND. Ten `.spec.js` files in the dist had required it for months
// without ever being loaded in production — this was the first PRODUCTION value import, so nothing had caught it.
import { resolveBillingInterval } from '../../../contracts/src/billing-interval';
import { decodeStripeLabel, subscriptionUpdateFromStripe, type StripeSubLike } from './stripe-mapping';

class CheckoutDto {
  @IsIn(['standard', 'professional', 'enterprise']) tier!: Exclude<PlanTier, 'free'>;
  @IsOptional() @IsIn(['month', 'year']) interval?: BillingInterval;
}

class UpgradeDto {
  @IsIn(['standard', 'professional', 'enterprise']) tier!: Exclude<PlanTier, 'free'>;
  @IsOptional() @IsIn(['month', 'year']) interval?: BillingInterval;
  /** The preview's proration timestamp (unix s) — binds the charged amount to the amount the user SAW. */
  @IsOptional() @IsInt() @Min(0) prorationDate?: number;
}

class DowngradeDto {
  // any tier can be a downgrade TARGET except the top one; "lower than current" is checked in the handler
  @IsIn(['free', 'standard', 'professional']) tier!: Exclude<PlanTier, 'enterprise'>;
  @IsOptional() @IsIn(['month', 'year']) interval?: BillingInterval;
}

const APP_BASE = () => {
  // REQUIRED for money flows (codex): a localhost fallback would send real Stripe returns into a dead page.
  const base = process.env.APP_BASE_URL;
  if (!base) throw new ServiceUnavailableException('APP_BASE_URL is not configured — set the app public origin before starting checkouts');
  return base.replace(/\/$/, '');
};
const SUB_EVENTS = ['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'];

/** Org-bound billing surface: start a Checkout (org-admin) + read the org's current access (any member). */
/**
 * The current billing period a plan-change decision may rely on — ONE rule, used by every such decision.
 *
 * A record carrying `needsReconcile` is saying it does not know: an ambiguous webhook burst set it, and so does an
 * upgrade that has changed the period but not yet seen Stripe's event. D16 already refuses when the period cannot be
 * confirmed, so believing the record is the whole fix — reading `billingInterval` from it and trusting it anyway is
 * how a monthly webhook created BEFORE an upgrade could restore `month` and let the next change shorten a paid year.
 *
 * It is a helper rather than a line repeated at each call site because the first repair patched only the upgrade and
 * left the downgrade trusting the mirror — the same defect shape, one function away (§1.6: fix the class, and put the
 * rule for a contract in one place so the next correction cannot reach a copy).
 *
 * Asking for `year` explicitly still works from an unknown state, because lengthening can shorten nothing.
 */
function trustedInterval(sub: { billingInterval?: 'month' | 'year' | null; needsReconcile?: boolean }): BillingInterval | undefined {
  return sub.needsReconcile ? undefined : ((sub.billingInterval as BillingInterval | null | undefined) ?? undefined);
}

@Controller('billing')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class BillingController {
  private readonly log = new Logger(BillingController.name);
  constructor(
    private readonly billing: BillingService,
    private readonly stripe: StripeService,
    private readonly entitlement: EntitlementService,
  ) {}

  /** The org's effective access + current plan + usage — drives the UI's plan badge, caps, and upgrade prompts. */
  @Get('me')
  async me(@CurrentOrg() ctx: OrgContext) {
    const rootId = await this.billing.billingRootId(ctx.orgId);
    const sub = await this.billing.getSubscription(rootId);
    const access = await this.billing.resolveAccess(ctx.orgId);
    return {
      planTier: sub?.planTier ?? 'free',
      status: sub?.status ?? 'none',
      entitlement: access.entitlement,
      canGrow: access.canGrow,
      reason: access.reason,
      usage: { users: await this.entitlement.countMembers(ctx.orgId), servers: await this.entitlement.countServers(ctx.orgId) },
    };
  }

  /** The real amounts of every configured plan price (tier × interval) — so the UI shows money from Stripe, never hardcoded. */
  @Get('prices')
  async prices() {
    // testMode lets the UI hint Stripe's test card in dev — never rendered in live mode
    return { prices: await this.stripe.priceCatalog(), testMode: this.stripe.isTestMode() };
  }

  /**
   * Billing mutations are ROOT-org actions (codex High): an org-admin of a SUB-org must not control the
   * shared root subscription. The §2a billing subject is the root — so the caller's ACTIVE org must BE it.
   */
  private async requireRootContext(ctx: OrgContext): Promise<string> {
    const rootId = await this.billing.billingRootId(ctx.orgId);
    if (rootId !== ctx.orgId) {
      throw new ForbiddenException('billing is managed from the root organization — switch to it to change the plan');
    }
    return rootId;
  }

  /**
   * Start a Stripe Checkout for a FIRST subscription (org-admin). An org that already has a live subscription
   * must use /billing/upgrade instead — a second Checkout would create a SECOND Stripe subscription.
   */
  @Post('checkout')
  @OrgRoles('org-admin')
  async checkout(@CurrentOrg() ctx: OrgContext, @Body() dto: CheckoutDto) {
    const rootId = await this.requireRootContext(ctx);
    const existing = await this.billing.getSubscription(rootId);
    if (existing?.stripeSubscriptionId && existing.status !== 'canceled' && PLAN_CATALOG[existing.planTier]?.paid) {
      throw new ConflictException('this organization already has a subscription — use upgrade/downgrade instead');
    }
    const { token, supersededSessionId, supersededIntent } = await this.billing.reserveCheckout(rootId); // single-flight per root (takeover model)
    try {
      if (supersededSessionId) {
        // the reservation doc STILL carries this reference (atomic takeover preserves sessionId — codex R3),
        // so a failed neutralization keeps a durable retry pointer with no extra write.
        try {
          await this.stripe.neutralizeCheckoutSession(supersededSessionId); // throws unless provably not completable
        } catch (err) {
          (err as { preserveReservation?: boolean }).preserveReservation = true; // keep the doc + old-session ref
          throw err;
        }
      } else if (supersededIntent) {
        // created-but-unattached crash window (codex R4): REPLAY the create with the stored idempotency key
        // and identical derived params — Stripe returns the SAME session — then neutralize it.
        try {
          const replay = await this.stripe.createCheckoutSession(
            rootId,
            supersededIntent.tier as never,
            `${APP_BASE()}/billing/success?upgraded=${supersededIntent.tier}`,
            `${APP_BASE()}/billing/cancel?checkout=canceled`,
            supersededIntent.interval as never,
            supersededIntent.key,
          );
          await this.stripe.neutralizeCheckoutSession(replay.sessionId);
        } catch (err) {
          (err as { preserveReservation?: boolean }).preserveReservation = true; // intent stays on the doc for the next retry
          throw err;
        }
      }
      // TOCTOU re-check (codex): a webhook may have landed between the guard read and the reservation
      const recheck = await this.billing.getSubscription(rootId);
      if (recheck?.stripeSubscriptionId && recheck.status !== 'canceled' && PLAN_CATALOG[recheck.planTier]?.paid) {
        throw new ConflictException('this organization already has a subscription — use upgrade/downgrade instead');
      }
      // durable INTENT before create: the idempotency key makes the create replayable if we crash pre-attach.
      // If the holder-only write does NOT land (a takeover/webhook removed our ownership), ABORT before Stripe —
      // a session created without a recorded intent would be unpointered (codex R5).
      const interval = dto.interval ?? 'month';
      const createKey = `cs-${token}`;
      const intentRecorded = await this.billing.recordCheckoutIntent(rootId, token, { tier: dto.tier, interval, key: createKey });
      if (!intentRecorded) throw new ConflictException('this checkout was superseded by a newer request — please retry');
      let url: string;
      let sessionId: string;
      try {
        ({ url, sessionId } = await this.stripe.createCheckoutSession(
          rootId,
          dto.tier,
          `${APP_BASE()}/billing/success?upgraded=${dto.tier}`, // the return lands ON the billing screen with the success toast
          `${APP_BASE()}/billing/cancel?checkout=canceled`, // an abandoned payment gets an honest, friendly banner (owner UX)
          interval,
          createKey,
        ));
      } catch (err) {
        // AMBIGUOUS create failure: Stripe may have created the session — the recorded intent is the replay
        // pointer, so the reservation MUST survive for the next attempt to recover it (codex R5).
        (err as { preserveReservation?: boolean }).preserveReservation = true;
        throw err;
      }
      const stillOwner = await this.billing.attachCheckoutSession(rootId, token, sessionId);
      if (!stillOwner) {
        // a takeover superseded THIS request mid-flight — never hand out a second completable checkout:
        // the session we just created MUST be neutralized, and a neutralization failure must SURFACE
        // (throw-on-failure — a swallowed failure could leave two completable sessions, codex).
        await this.stripe.neutralizeCheckoutSession(sessionId);
        throw new ConflictException('this checkout was superseded by a newer request — please retry');
      }
      return { url };
    } catch (err) {
      // a failed NEUTRALIZATION must keep the reservation (with the old-session ref) so the next attempt
      // retries the expiry; every other failure frees the slot (codex)
      if (!(err as { preserveReservation?: boolean }).preserveReservation) {
        await this.billing.releaseCheckoutReservation(rootId, token).catch(() => {});
      }
      throw err;
    }
  }

  /** The PRORATED amount an upgrade would charge right now (§4b — Stripe's preview; unused time already credited). */
  @Get('upgrade-preview')
  @OrgRoles('org-admin')
  async upgradePreview(@CurrentOrg() ctx: OrgContext, @Query('tier') tier?: string, @Query('interval') interval?: string) {
    const { sub, price } = await this.upgradeTarget(ctx, tier, interval);
    const preview = await this.stripe.previewUpgrade(sub.stripeSubscriptionId as string, price);
    return { amountDue: preview.amountDue, currency: preview.currency, prorationDate: preview.prorationDate };
  }

  /**
   * Upgrade the EXISTING subscription in place (org-admin): immediate, Stripe-prorated (unused remainder of the
   * current period is credited on the invoice charged now, §4b). The entitlement itself still changes only via
   * the webhook. Supersedes any scheduled downgrade.
   */
  @Post('upgrade')
  @OrgRoles('org-admin')
  async upgrade(@CurrentOrg() ctx: OrgContext, @Body() dto: UpgradeDto) {
    if (dto.prorationDate !== undefined && Math.abs(Date.now() / 1000 - dto.prorationDate) > 3600) {
      throw new BadRequestException('the upgrade preview has expired — refresh it and confirm again');
    }
    const { rootId, sub, price, interval: appliedInterval } = await this.upgradeTarget(ctx, dto.tier, dto.interval);
    const prevPending = sub.pendingDowngradeTier ?? null;
    try {
      await this.stripe.upgradeSubscription(sub.stripeSubscriptionId as string, price, dto.prorationDate);
    } catch (err) {
      // TRUTHFUL MARKER (codex R2-F4/R4): the marker is cleared ONLY when the destruction PROVABLY happened
      // (the error is flagged pendingChangeDestroyed — set strictly AFTER a successful release). A failure
      // BEFORE the destructive step leaves the schedule intact, so the marker must stay too.
      if (prevPending && (err as { pendingChangeDestroyed?: boolean }).pendingChangeDestroyed) {
        await this.billing.recordPendingDowngrade(rootId, null).catch(() => {});
        throw new ConflictException(
          `the upgrade failed AND your previously scheduled downgrade to ${prevPending} was cleared in the attempt — please re-request the downgrade (${(err as Error).message})`,
        );
      }
      throw err;
    }
    // Close the webhook gap BEFORE anything else can read the mirror (finding 1): a second upgrade arriving
    // before the webhook would otherwise resolve its period from the value this call just superseded, and a
    // customer who had just paid for a year could be put back on monthly billing.
    await this.billing.recordBillingInterval(rootId, appliedInterval);
    await this.billing.recordPendingDowngrade(rootId, null); // an upgrade supersedes a scheduled downgrade
    return { accepted: true, tier: dto.tier };
  }

  /**
   * Cancel a SCHEDULED downgrade (org-admin) — the "keep my current plan" undo. Clears the Stripe-side
   * pending change (cancel flag / schedule) and the marker; the subscription continues unchanged.
   */
  @Post('cancel-downgrade')
  @OrgRoles('org-admin')
  async cancelDowngrade(@CurrentOrg() ctx: OrgContext) {
    const rootId = await this.requireRootContext(ctx);
    const sub = await this.billing.getSubscription(rootId);
    if (!sub?.stripeSubscriptionId || !sub.pendingDowngradeTier) {
      throw new BadRequestException('there is no scheduled downgrade to cancel');
    }
    await this.stripe.revertPendingChange(sub.stripeSubscriptionId);
    await this.billing.recordPendingDowngrade(rootId, null);
    return { reverted: true };
  }

  /** Shared validation for upgrade + its preview: live sub required, target strictly higher, price configured. */
  private async upgradeTarget(ctx: OrgContext, tier?: string, interval?: string) {
    if (!tier || !['standard', 'professional', 'enterprise'].includes(tier)) throw new BadRequestException('tier must be a paid plan tier');
    if (interval !== undefined && !['month', 'year'].includes(interval)) throw new BadRequestException('interval must be month or year');
    const target = tier as Exclude<PlanTier, 'free'>;
    const rootId = await this.requireRootContext(ctx);
    const sub = await this.billing.getSubscription(rootId);
    if (!sub?.stripeSubscriptionId || !PLAN_CATALOG[sub.planTier]?.paid || !['active', 'trialing'].includes(sub.status)) {
      // past_due is deliberately excluded: paying an upgrade proration while in dunning would still leave
      // growth blocked by arrears — resolve billing first (§4a); canceled/incomplete have nothing to upgrade.
      throw new BadRequestException('no billable subscription in good standing — resolve billing or subscribe via checkout first');
    }
    // THE PERIOD IS A SECOND DIMENSION (owner decision 2026-09-24 — `interval-policy.ts`). Decided first, thrown
    // on last, so the familiar "not an upgrade" still explains a tier mistake rather than being pre-empted by it.
    const mirrorInterval = trustedInterval(sub);
    const period = resolveBillingInterval(mirrorInterval, interval as BillingInterval | undefined);
    const targetIdx = PLAN_TIERS.indexOf(target), currentIdx = PLAN_TIERS.indexOf(sub.planTier);
    // SAME TIER is an upgrade in exactly one case: the customer lengthens month → year. Every other same-tier
    // call is a no-op, and a lower tier is the downgrade route's business.
    const lengthensPeriod = period.ok && period.interval === 'year' && mirrorInterval === 'month';
    if (targetIdx < currentIdx || (targetIdx === currentIdx && !lengthensPeriod)) {
      throw new BadRequestException(`${target} is not an upgrade from ${sub.planTier}`);
    }
    if (!period.ok) throw new BadRequestException(period.reason);
    const price = this.stripe.priceForTier(target, period.interval);
    if (!price) throw new ServiceUnavailableException(`no Stripe ${period.interval}ly price configured for tier ${target}`);
    // The resolved period travels with the target so the caller can record it the moment Stripe accepts it —
    // otherwise the mirror stays stale until the webhook and the next call re-decides from the old value.
    return { rootId, sub, price, interval: period.interval };
  }

  /**
   * Self-serve downgrade (org-admin), §4b: takes effect at PERIOD END — free = cancel_at_period_end, a lower
   * paid tier = a subscription schedule. Blocked (409) while current usage exceeds the target's limits (§3 —
   * never orphan servers/users). The entitlement itself changes only via the webhook when the period lapses.
   */
  @Post('downgrade')
  @OrgRoles('org-admin')
  async downgrade(@CurrentOrg() ctx: OrgContext, @Body() dto: DowngradeDto) {
    const rootId = await this.requireRootContext(ctx);
    const sub = await this.billing.getSubscription(rootId);
    if (!sub?.stripeSubscriptionId || !PLAN_CATALOG[sub.planTier]?.paid) {
      throw new BadRequestException('no active paid subscription to downgrade');
    }
    // Status matrix (codex): paid-tier changes need good standing; cancel-to-FREE stays available to a
    // delinquent (past_due) customer — blocking a cancellation over arrears would be hostage-taking.
    const allowed = dto.tier === 'free' ? ['active', 'trialing', 'past_due'] : ['active', 'trialing'];
    if (!allowed.includes(sub.status)) {
      throw new BadRequestException(`subscription status ${sub.status} does not allow this change`);
    }
    if (PLAN_TIERS.indexOf(dto.tier) >= PLAN_TIERS.indexOf(sub.planTier)) {
      throw new BadRequestException(`${dto.tier} is not a downgrade from ${sub.planTier}`);
    }
    const [servers, users] = await Promise.all([this.entitlement.countServers(ctx.orgId), this.entitlement.countMembers(ctx.orgId)]);
    if (!canDowngradeTo(dto.tier, servers, users)) {
      const t = PLAN_CATALOG[dto.tier];
      throw new ConflictException(
        `current usage exceeds the ${t.label} plan (boxes ${servers}/${Number.isFinite(t.maxServers) ? t.maxServers : '∞'}, seats ${users}/${Number.isFinite(t.maxUsers) ? t.maxUsers : '∞'}) — reduce usage first`,
      );
    }
    // A LOWER TIER MAY NOT ALSO SHORTEN THE PERIOD (`interval-policy.ts`): a yearly customer dropping a tier
    // stays yearly. Decided before the Stripe call, because this is validation, not a failure to compensate for.
    // THE SAME RULE AS THE UPGRADE PATH, through the same helper. This call site was missed by the first repair —
    // the instance was fixed and the class was not — and a downgrade is if anything the more dangerous of the two:
    // it is the one call a yearly customer makes that could ALSO shorten their period, which is exactly what D16
    // forbids. A stale mirror saying `month` would have let it through.
    const period = dto.tier === 'free' ? null : resolveBillingInterval(trustedInterval(sub), dto.interval);
    if (period && !period.ok) throw new BadRequestException(period.reason);
    let effectiveAt: Date | null;
    try {
      if (dto.tier === 'free') {
        ({ effectiveAt } = await this.stripe.cancelAtPeriodEnd(sub.stripeSubscriptionId));
      } else {
        const interval = (period as { ok: true; interval: BillingInterval }).interval;
        const price = this.stripe.priceForTier(dto.tier, interval);
        if (!price) throw new ServiceUnavailableException(`no Stripe ${interval}ly price configured for tier ${dto.tier}`);
        ({ effectiveAt } = await this.stripe.scheduleDowngrade(sub.stripeSubscriptionId, price));
      }
    } catch (err) {
      if ((err as { pendingChangeDestroyed?: boolean }).pendingChangeDestroyed) {
        // the PRIOR pending change was destroyed before the new one landed — keep the marker truthful
        await this.billing.recordPendingDowngrade(rootId, null).catch(() => {});
        throw new ConflictException(
          `the change failed midway and any previously scheduled change was cleared — please re-request it (${(err as Error).message})`,
        );
      }
      throw err;
    }
    await this.billing.recordPendingDowngrade(rootId, dto.tier);
    // effectiveAt is STRIPE truth (retrieved during the change), not the possibly-stale webhook mirror
    return { scheduled: true, tier: dto.tier, effectiveAt: effectiveAt ? effectiveAt.toISOString() : null };
  }
}

/**
 * Stripe webhook — the ONLY entitlement writer. PUBLIC (no session), authenticated by the Stripe SIGNATURE over
 * the RAW body, CSRF-exempt (configured in app.setup). Subscription events map → BillingService.applyStripeSubscription
 * (out-of-order-safe). A bad signature → 400; an unknown price/org is logged + acknowledged (200) so Stripe stops
 * retrying a malformed event.
 */
@Controller('billing')
export class StripeWebhookController {
  private readonly log = new Logger(StripeWebhookController.name);
  constructor(
    private readonly stripe: StripeService,
    private readonly billing: BillingService,
    private readonly mongo: MongoService,
  ) {}

  @Public() // bypass the GLOBAL SessionAuthGuard — Stripe has no session; the SIGNATURE is the auth (codex)
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async webhook(@Req() req: Request & { rawBody?: Buffer }, @Headers('stripe-signature') signature?: string) {
    let event: Stripe.Event;
    try {
      event = this.stripe.constructWebhookEvent(req.rawBody ?? Buffer.from(''), signature);
    } catch (err) {
      // a signature mismatch is a client error, not a server fault
      if (err instanceof Stripe.errors.StripeSignatureVerificationError) throw new BadRequestException('invalid Stripe signature');
      throw err;
    }
    if (SUB_EVENTS.includes(event.type)) {
      const sub = event.data.object as unknown as StripeSubLike & { metadata?: { rootOrgId?: string } };
      const rootOrgId = sub.metadata?.rootOrgId;
      if (!rootOrgId) {
        this.log.warn(`subscription event ${event.id} has no rootOrgId metadata — ignored`);
        return { received: true };
      }
      const update = subscriptionUpdateFromStripe(sub, this.stripe.priceMap, this.stripe.intervalMap);
      if (!update) {
        this.log.warn(`subscription event ${event.id} has no known price — ignored`);
        return { received: true };
      }
      const r = await this.billing.applyStripeSubscription(rootOrgId, update, event.id, new Date(event.created * 1000));
      this.log.log(`subscription ${event.type} for org ${rootOrgId} → ${update.status} (${update.planTier}); applied=${r.applied} (${r.reason ?? 'ok'})`);
      // SAME-SECOND / OUT-OF-ORDER bursts (codex R2/R3): arrival order cannot prove Stripe's mutation order,
      // so such applies set a PERSISTED needsReconcile flag; here we resolve it from Stripe's CURRENT truth
      // with a CAS-guarded write (+1 retry). A reconcile failure THROWS → Stripe retries the event, and the
      // persisted flag guarantees the retry (even as a ledger 'duplicate') still reconciles — a transient
      // failure can never permanently acknowledge an ambiguous state.
      let subAfter = await this.billing.getSubscription(rootOrgId);
      if (subAfter?.needsReconcile && subAfter.stripeSubscriptionId) {
        let reconciled = false;
        for (let attempt = 0; attempt < 2 && !reconciled && subAfter?.stripeSubscriptionId; attempt++) {
          const baseline = subAfter.lastStripeEventTs ?? null; // CAS baseline captured BEFORE the retrieve (codex R4)
          const current = await this.stripe.retrieveSubscription(subAfter.stripeSubscriptionId);
          const cu = subscriptionUpdateFromStripe(current as unknown as StripeSubLike, this.stripe.priceMap, this.stripe.intervalMap);
          if (!cu) break; // unknown price — logged-and-acked path below
          ({ applied: reconciled } = await this.billing.applyReconciled(rootOrgId, cu, baseline));
          if (!reconciled) subAfter = await this.billing.getSubscription(rootOrgId); // a newer webhook won — re-baseline
        }
        if (reconciled) this.log.log(`reconciled org ${rootOrgId} from Stripe truth after an ambiguous event burst`);
        else this.log.warn(`reconcile for org ${rootOrgId} lost its CAS twice — a newer webhook is writing; flag persists`);
      }
    }
    if (REFUND_EVENTS.includes(event.type)) await this.settleRefund(event);
    return { received: true };
  }

  /**
   * Refund SETTLEMENT (codex R2 #2): an executed refund starts 'pending' at Stripe and our record stays
   * 'submitted' — only these webhook events promote it to 'succeeded' (all allocations settled) or demote it
   * to 'failed' (any allocation failed → the operator's Retry refund re-runs just the failed ones, the
   * succeeded checkpoints are kept). Matched by refund id inside the record's executed checkpoints.
   */
  private async settleRefund(event: Stripe.Event) {
    const refund = event.data.object as { id?: string; status?: string; metadata?: Record<string, string> };
    const owner = decodeStripeLabel(refund.metadata, 'subscription');
    if (owner.state === 'conflict') {
      // Acknowledged, not thrown: Stripe would redeliver the same labels for days. The record stays unsettled and visible.
      this.log.warn(`refund ${refund.id ?? '?'} names two different subscriptions under its old and new label — not settled automatically`);
      return;
    }
    if (owner.state !== 'value' || !refund.id || !refund.status) return;
    const subId = owner.value;
    const refunds = this.mongo.registryCollection<PlatformRefundDoc>('platform_refunds');
    /**
     * B04 — a LATE event must not move a settled checkpoint backwards.
     *
     * Stripe does not guarantee webhook order, and this write used to take whatever arrived last. A `pending`
     * delivered after its own `succeeded` left the record saying succeeded and its checkpoint saying pending,
     * disagreeing permanently. The filter carries the rule so the check and the write are ONE operation: a
     * non-terminal arrival only matches a checkpoint that is not already final. A terminal arrival still matches
     * anything, because a refund really can succeed and then fail, and suppressing that would be the worse bug.
     */
    const elem: Record<string, unknown> = { refundId: refund.id };
    if (!isTerminalRefundStatus(refund.status)) elem.status = { $nin: [...TERMINAL_REFUND_STATUSES] };
    const res = await refunds.updateOne(
      { _id: subId, executed: { $elemMatch: elem } } as never,
      // Every change to `executed` moves the version a verdict is judged against (B03/B08).
      { $set: { 'executed.$.status': refund.status, updatedAt: new Date() }, $inc: { checkpointsRev: 1 } as never },
    );
    if (res.matchedCount === 0) {
      /**
       * "No match" now has TWO causes and they need opposite answers. A REFUSED backwards move must be ACKED —
       * throwing would make Stripe redeliver a stale event forever. Only a checkpoint that is not there yet is
       * the race the throw below exists for.
       */
      const settled = await refunds.findOne({ _id: subId } as never);
      const checkpoint = (settled?.executed ?? []).find((e) => e.refundId === refund.id);
      if (checkpoint && !acceptsRefundStatus(checkpoint.status, refund.status)) {
        this.log.warn(`refund ${refund.id} arrived '${refund.status}' after '${checkpoint.status}' — out-of-order delivery, checkpoint left alone`);
        return;
      }
      // PRE-CHECKPOINT race (codex R3 #2): the refund carries our metadata but its checkpoint isn't
      // persisted yet (executor mid-flight). Acking now would lose the settlement forever — throw so
      // Stripe retries after the checkpoint lands. A subscription with NO record at all is not ours.
      const rec0 = await refunds.findOne({ _id: subId } as never);
      if (rec0 && (rec0.status === 'planned' || rec0.status === 'pending' || rec0.status === 'executing')) {
        throw new Error(`refund ${refund.id} settlement arrived before its checkpoint — Stripe will retry`);
      }
      return; // settled/terminal record or none at all — not a load-bearing settlement; ignore
    }
    const rec = await refunds.findOne({ _id: subId } as never);
    if (!rec || rec.status === 'executing' || rec.status === 'planned') return; // an active executor owns the terminal write
    /**
     * A HELD or settled-outside record keeps its status: a person owns it. The checkpoint above already carries Stripe's
     * answer, and the platform console reads the live checkpoint states for it — so this only has to be said truthfully.
     * The generic "moved underneath this write" line below was false for these records (falsification R4).
     */
    if (rec.status === 'held' || rec.status === 'resolved_outside') {
      this.log.warn(`refund ${refund.id} for subscription ${subId} is now '${refund.status}' on a record that is ${rec.status} — recorded on its checkpoint; the person settling it sees the live state`);
      return;
    }
    const entries = rec.executed ?? [];
    // The version these entries came from — both writes below are only valid against it.
    const judgedRev = rec.checkpointsRev ?? 0;
    /**
     * The SAME verdict the executor uses (F14). This side had the identical defect — first dead checkpoint only,
     * pull just that one, judge completion with `every()` over a list still holding the rest — so fixing one
     * writer and not the other would have left the pair disagreeing about the same record. The `$pull` stays and
     * now removes ALL the dead ids, which is what lets the resume rule re-attempt exactly those allocations.
     */
    const verdict = settlementVerdict(entries, rec.plan.allocations.length);
    if (verdict.dead.length > 0) {
      const r = await refunds.updateOne(
        // A late failure may demote even a record already promoted, hence `succeeded` on top of the settleable set.
        // Guarded on the CHECKPOINT VERSION the verdict was computed from. `updatedAt` was tried here first and
        // is not a version: two writes inside one millisecond carry the same Date, and a controlled
        // same-millisecond test walked straight through it (B08). A counter cannot collide.
        { _id: subId, status: { $in: [...SETTLEABLE_STATES, 'succeeded'] }, ...atCheckpointRev(judgedRev) } as never,
        { $set: { status: 'failed', error: verdict.error, updatedAt: new Date() }, $pull: { executed: { refundId: { $in: verdict.dead } } } as never, $inc: { checkpointsRev: 1 } as never },
      );
      // REPORT WHAT THE WRITE MATCHED, never what it intended. The success line below used to be printed
      // unconditionally, so an update that matched ZERO documents still logged a completed promotion — the record
      // and the log could disagree and nothing said so (F14).
      if (r.matchedCount === 1) {
        this.log.warn(`refund(s) ${verdict.dead.join(', ')} for subscription ${subId} did not settle — record marked failed for retry`);
      } else {
        this.log.warn(`refund(s) ${verdict.dead.join(', ')} for subscription ${subId} did not settle, but the record moved underneath this write (matched ${r.matchedCount}) — NOT marked; an executor or a later webhook owns it now`);
      }
    } else if (verdict.settled && rec.status !== 'succeeded') {
      /**
       * B02 — the terminal state must converge from EVERY state that can legitimately hold a settled plan, and
       * this used to promote only from `submitted`.
       *
       * The state it missed is the one a retry produces. An allocation fails, the record is marked `failed`, the
       * operator retries, the replacement refund succeeds, and this webhook arrives with every checkpoint
       * settled — and matched nothing. The money was fully refunded and the record said `failed` forever, with a
       * stale error beside it. Fixing the shared verdict calculation (F14) did not reach this, because the defect
       * was never in the calculation: it was in which records were allowed to hear the answer.
       *
       * The two branches now read ONE set, so they cannot drift apart again — that asymmetry, four states on the
       * demotion and one on the promotion, is exactly what this was.
       */
      /**
       * VERSION-GUARDED, and widening the state set is exactly why it has to be.
       *
       * The verdict above was computed from the checkpoints as this handler read them. While it was in flight
       * another settlement webhook could mark the record `failed` and PULL the failed checkpoint — and with the
       * widened set this write would then match that record and stamp `succeeded` over a real failure, leaving a
       * missing allocation reported as fully refunded and the retry path short-circuiting as "already refunded".
       * The old `status: 'submitted'` filter blocked that by accident, not by design; the checkpoint version blocks it on
       * purpose. A refused write is correct to drop: a checkpoint that changed means another handler read the
       * newer state and has already acted on it.
       */
      const r = await refunds.updateOne(
        { _id: subId, status: { $in: [...SETTLEABLE_STATES] }, ...atCheckpointRev(judgedRev) } as never,
        { $set: { status: 'succeeded', error: null, updatedAt: new Date() } },
      );
      if (r.matchedCount === 1) {
        this.log.log(`all refunds for subscription ${subId} settled — record promoted to succeeded`);
      } else {
        this.log.warn(`subscription ${subId} looked fully settled but no settleable record matched the promotion at the checkpoint version this verdict was computed from (matched ${r.matchedCount}) — NOT promoted; the record was not in the state this write assumed`);
      }
    }
  }
}

/**
 * The states in which a settlement webhook may still write a record's terminal answer.
 *
 * `executing` is deliberately absent: its lease-holder owns the final write, and promoting underneath it is the
 * same mistake as parking a record under a live drain. `planned`, `aborted` and `none` are not executable, so a
 * settled checkpoint cannot belong to them.
 *
 * MEASURED, because the obvious claim would be wrong: this set is NOT the only thing protecting an executing
 * record. The early return above (`rec.status === 'executing'`) stops it before any verdict is reached, and
 * either guard alone is sufficient — removing one leaves the behaviour intact, and only removing BOTH turns the
 * test red. Genuine defence in depth rather than one belt described twice, and worth saying so: a reader who
 * deleted the early return on the strength of this comment would still be safe, and a reader who deleted both
 * would not.
 */
const SETTLEABLE_STATES = ['submitted', 'failed', 'pending'] as const;

/** Stripe refund lifecycle events that settle our platform_refunds records. */
const REFUND_EVENTS: string[] = ['refund.updated', 'refund.failed', 'charge.refund.updated'];
