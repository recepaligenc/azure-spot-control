import { createHash } from 'node:crypto';
import type { RefundLocalDecisionV1, RefundSourceV1 } from '@idlezero/contracts';
import { ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import Stripe from 'stripe';
import { PlanTier, PLAN_CATALOG } from './plans';
import { classifyInvoiceLine, classifyPriorRefund, describeRefundInputChange, hasConflictingLabels, isRefundOfCancellation, NEW_PLAN_LABEL_GENERATION, refundInputChanges, refundMetadata, refundPlanFromInvoices, sameRefundInputs, type StripeLabelGeneration, type RefundInputChanges, type RefundPlan, type RefundPlanInputs, type RefundableInvoice } from './stripe-mapping';

/** One executed (or resumed) refund allocation — the durable checkpoint unit for platform_refunds.executed. */
export interface RefundExecution {
  paymentIntent: string;
  amount: number;
  refundId: string;
  status: string; // Stripe truth: pending | succeeded | requires_action | … — NEVER coerced to success
}

/**
 * Thin Stripe I/O seam (test-mode first; live keys = GATE-D owner stop, never autonomous). Graceful when
 * unconfigured (no STRIPE_SECRET_KEY) — like MongoService — so the app boots without billing. The PURE mapping
 * (price↔tier, status) lives in stripe-mapping.ts so this file stays a thin wrapper.
 *
 * Env: STRIPE_SECRET_KEY (sk_test_…), STRIPE_WEBHOOK_SECRET (whsec_…),
 *      STRIPE_PRICE_STANDARD / STRIPE_PRICE_PROFESSIONAL / STRIPE_PRICE_ENTERPRISE (MONTHLY price ids) and
 *      STRIPE_PRICE_<TIER>_YEARLY (yearly price ids — optional; yearly checkout/upgrade 503s when absent).
 */
/** What a refund plan is computed from: the subscription's paid invoices with their funding payments, and every refund on those payments. */
interface RefundFacts {
  invoices: Array<{ invoice: Stripe.Invoice; payments: Array<{ paymentIntent: string; amount: number }> }>;
  refundsByPi: Map<string, Stripe.Refund[]>;
}

/** Read one beyond the supported bound: a full first 1000 is not proof that history ended. */
async function completeStripeList<T>(page: { autoPagingToArray(opts: { limit: number }): Promise<T[]> }): Promise<T[]> {
  const rows = await page.autoPagingToArray({ limit: 1001 });
  if (rows.length > 1000) throw new Error('Stripe history exceeds the complete-review limit; no refund was authorized');
  return rows;
}

/**
 * A line's VALUE: what the customer was charged for it before tax — its amount net of its pretax credits (discounts,
 * credit grants) and of any tax INCLUDED in it (refund review 2026-09-22, M4/M5). The amount alone is not it: Stripe
 * reports a discount beside the line and folds inclusive tax into it, while the cash it is compared with is net of
 * both. Whether this reading of Stripe's fields is right is not assumed — `readInvoiceMoney` requires the values to add
 * up to the invoice's own total before tax, and holds the refund when they do not.
 */
function lineValue(l: Pick<Stripe.InvoiceLineItem, 'amount' | 'pretax_credit_amounts' | 'discount_amounts' | 'taxes'>): number {
  const credits = (l.pretax_credit_amounts ?? l.discount_amounts ?? []).reduce((sum, c) => sum + (c.amount ?? 0), 0);
  const inclusiveTax = (l.taxes ?? []).filter((t) => t.tax_behavior === 'inclusive').reduce((sum, t) => sum + (t.amount ?? 0), 0);
  return l.amount - credits - inclusiveTax;
}

/** The snapshot of `RefundFacts` a plan records, and the executor re-derives before paying anything out. */
function refundSourcesFrom(facts: RefundFacts, subscriptionId: string): RefundSourceV1[] {
  const sources: RefundSourceV1[] = [];
  const seen = new Set<string>();
  for (const [pi, refunds] of facts.refundsByPi) {
    const invoices = facts.invoices.filter(i => i.payments.some(p => p.paymentIntent === pi)).map(i => i.invoice);
    for (const r of refunds) {
      const read = classifyPriorRefund({ metadata: r.metadata }, subscriptionId);
      if (read === 'this-cancel') continue;
      const kind = read === 'conflict' ? 'unlabelled' : read; // shown as unlabelled; the plan itself is held without an amount
      if (!/^re_[A-Za-z0-9]+$/.test(r.id) || !/^pi_[A-Za-z0-9]+$/.test(pi) || seen.has(r.id)
        || !Number.isSafeInteger(r.amount) || r.amount <= 0 || !/^[a-z]{3}$/.test(r.currency)
        || !Number.isSafeInteger(r.created) || r.created < 0 || !Number.isFinite(new Date(r.created * 1000).getTime())
        || !['pending', 'requires_action', 'succeeded', 'failed', 'canceled'].includes(r.status ?? '')
        || invoices.some(i => i.currency !== r.currency)
        || (r.payment_intent && (typeof r.payment_intent === 'string' ? r.payment_intent : r.payment_intent.id) !== pi)
        || !['service', 'goodwill', 'unlabelled'].includes(kind)) throw new Error('refund source facts could not be verified');
      seen.add(r.id);
      const modes = new Set(invoices.map(i => typeof i.livemode === 'boolean' ? (i.livemode ? 'live' : 'test') : 'unknown'));
      sources.push({ refundId: r.id, paymentIntentId: pi, invoiceIds: invoices.map(i => i.id).sort(),
        amount: r.amount, currency: r.currency, createdAt: new Date(r.created * 1000).toISOString(),
        status: r.status as RefundSourceV1['status'], observedKind: kind as RefundSourceV1['observedKind'],
        mode: modes.size === 1 ? [...modes][0] as RefundSourceV1['mode'] : 'unknown' });
      if (sources.length > 1000) throw new Error('refund source review limit exceeded; review the history in Stripe');
    }
  }
  return sources.sort((a, b) => a.refundId < b.refundId ? -1 : a.refundId > b.refundId ? 1 : 0);
}

function refundInputsFrom(facts: RefundFacts, subscriptionId: string): RefundPlanInputs {
  const sources = refundSourcesFrom(facts, subscriptionId);
  return {
    version: 2, refundSourcesDigest: createHash('sha256').update(JSON.stringify(sources)).digest('hex'),
    fundingPaymentIntents: [...facts.refundsByPi.keys()].sort(),
    foreignRefunded: sources.filter(r => r.status !== 'failed' && r.status !== 'canceled').reduce((sum, r) => sum + r.amount, 0),
    creditNotes: facts.invoices.reduce((sum, x) => sum + (x.invoice.pre_payment_credit_notes_amount ?? 0) + (x.invoice.post_payment_credit_notes_amount ?? 0), 0),
    paidInvoices: facts.invoices.map((x) => x.invoice.id ?? '').sort(),
  };
}

/**
 * The customer's history changed after this plan was computed, so the plan no longer says what is owed (refund review
 * 2026-09-22, M1). `moneyMoved` decides the remedy: before any refund of this plan landed, re-planning is safe and
 * automatic; after one did, a re-plan would read this cancellation's own refunds as something else, so a person decides.
 */
export class RefundPlanDriftError extends Error {
  constructor(readonly what: string, readonly moneyMoved: boolean, readonly changes: RefundInputChanges = {}) {
    super(`the customer's payment history changed after this refund was planned — ${what}`);
    this.name = 'RefundPlanDriftError';
  }
}

export type { BillingInterval } from '@idlezero/contracts'; // ONE declaration, shared with the web + mock
import type { BillingInterval } from '@idlezero/contracts';
export const BILLING_INTERVALS: readonly BillingInterval[] = ['month', 'year'] as const;

/** amount = Stripe unit_amount (minor units, e.g. cents); null = Stripe has no fixed amount (shown as "—"). */
export type PriceCatalog = Partial<Record<PlanTier, Partial<Record<BillingInterval, { amount: number | null; currency: string }>>>>;

@Injectable()
export class StripeService {
  private readonly log = new Logger(StripeService.name);
  protected stripe: Stripe | null;
  private readonly webhookSecret: string | undefined;
  readonly priceMap: Record<string, PlanTier>; // priceId → tier, BOTH intervals (for the webhook)
  readonly intervalMap: Record<string, BillingInterval> = {}; // priceId → interval (platform reporting)
  private readonly tierToPrice: Partial<Record<PlanTier, Partial<Record<BillingInterval, string>>>>;

  constructor() {
    const key = process.env.STRIPE_SECRET_KEY;
    this.stripe = key ? new Stripe(key) : null; // SDK uses its pinned default apiVersion
    this.webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const env = process.env;
    this.tierToPrice = {
      standard: { month: env.STRIPE_PRICE_STANDARD, year: env.STRIPE_PRICE_STANDARD_YEARLY },
      professional: { month: env.STRIPE_PRICE_PROFESSIONAL, year: env.STRIPE_PRICE_PROFESSIONAL_YEARLY },
      enterprise: { month: env.STRIPE_PRICE_ENTERPRISE, year: env.STRIPE_PRICE_ENTERPRISE_YEARLY },
    };
    this.priceMap = {};
    for (const [tier, byInterval] of Object.entries(this.tierToPrice)) {
      for (const [interval, price] of Object.entries(byInterval ?? {})) {
        if (price) {
          this.priceMap[price] = tier as PlanTier;
          this.intervalMap[price] = interval as BillingInterval;
        }
      }
    }
  }

  enabled(): boolean {
    return this.stripe !== null;
  }
  private client(): Stripe {
    if (!this.stripe) throw new ServiceUnavailableException('billing is not configured (STRIPE_SECRET_KEY missing)');
    return this.stripe;
  }

  /**
   * Create a Stripe Checkout Session (subscription mode) for a paid tier. The rootOrgId is carried in BOTH the
   * session and the subscription metadata so the webhook can map the resulting subscription back to the org.
   */
  async createCheckoutSession(rootOrgId: string, tier: PlanTier, successUrl: string, cancelUrl: string, interval: BillingInterval = 'month', idempotencyKey?: string): Promise<{ url: string; sessionId: string }> {
    if (!PLAN_CATALOG[tier]?.paid) throw new ServiceUnavailableException(`tier ${tier} is not a paid plan`);
    const price = this.priceForTier(tier, interval);
    if (!price) throw new ServiceUnavailableException(`no Stripe ${interval}ly price configured for tier ${tier}`);
    const session = await this.client().checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: rootOrgId,
      metadata: { rootOrgId },
      subscription_data: { metadata: { rootOrgId } },
      // Invoicing needs a billing address (individual or corporate); corporate customers may add a tax id
      // (e.g. VKN) via tax_id_collection. VAT AMOUNTS are computed by Stripe Tax only when the account has
      // tax settings configured — opt-in via STRIPE_AUTOMATIC_TAX=1 (an unconfigured account would 500).
      billing_address_collection: 'required',
      tax_id_collection: { enabled: true },
      payment_method_types: ['card'], // the owner's flow is card-based; no dynamic non-card methods
      // customer_update is only legal with an EXISTING customer (codex) — first checkout creates one, so
      // Stripe Tax works off the collected address alone.
      ...(process.env.STRIPE_AUTOMATIC_TAX === '1' ? { automatic_tax: { enabled: true } } : {}),
    }, idempotencyKey ? { idempotencyKey } : undefined);
    if (!session.url) throw new ServiceUnavailableException('Stripe did not return a checkout url');
    return { url: session.url, sessionId: session.id };
  }

  /**
   * Neutralize a superseded Checkout Session before a new one may be created (codex R3): an OPEN session is
   * EXPIRED and a failure to expire THROWS (the caller must not proceed while the old session stays
   * completable); an already-expired session is fine; a COMPLETED one means a subscription exists → throw.
   */
  async neutralizeCheckoutSession(sessionId: string): Promise<void> {
    const stripe = this.client();
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.status === 'expired') return;
    if (session.status === 'complete') {
      throw new ConflictException('a previous checkout for this organization already completed — refresh and use upgrade/downgrade');
    }
    await stripe.checkout.sessions.expire(sessionId); // throws on failure → checkout aborts, old session stays the only one
  }

  /** The CURRENT subscription state straight from Stripe — the reconciliation source for ambiguous webhooks. */
  async retrieveSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
    return this.client().subscriptions.retrieve(subscriptionId);
  }

  /** The configured Stripe price id for a paid tier + interval (null when unconfigured). */
  priceForTier(tier: PlanTier, interval: BillingInterval = 'month'): string | null {
    return this.tierToPrice[tier]?.[interval] ?? null;
  }

  private priceAmountCache: { at: number; value: PriceCatalog } | null = null;

  /**
   * The real amounts of every CONFIGURED price, straight from Stripe (single source of truth — the UI must
   * never hardcode money). Cached briefly; a tier×interval with no configured price is simply absent.
   */
  async priceCatalog(): Promise<PriceCatalog> {
    if (this.priceAmountCache && Date.now() - this.priceAmountCache.at < 10 * 60_000) return this.priceAmountCache.value;
    const stripe = this.client();
    const catalog: PriceCatalog = {};
    for (const [tier, byInterval] of Object.entries(this.tierToPrice)) {
      for (const [interval, priceId] of Object.entries(byInterval ?? {})) {
        if (!priceId) continue;
        const p = await stripe.prices.retrieve(priceId);
        (catalog[tier as PlanTier] ??= {})[interval as BillingInterval] = {
          amount: p.unit_amount, // minor units; null for metered/custom — the UI shows "—", never a fabricated 0 (DOMAIN honesty)
          currency: p.currency,
        };
      }
    }
    this.priceAmountCache = { at: Date.now(), value: catalog };
    return catalog;
  }

  /**
   * The PRORATED amount an upgrade would invoice RIGHT NOW (§4b: Stripe's preview, no custom math) — the
   * unused remainder of the current period is already credited inside amountDue. The returned prorationDate
   * MUST be passed back to upgradeSubscription so the previewed amount and the charged amount are computed
   * from the SAME instant (Stripe's documented preview→update binding).
   */
  async previewUpgrade(
    subscriptionId: string,
    targetPriceId: string,
    prorationDate: number = Math.floor(Date.now() / 1000),
  ): Promise<{ amountDue: number; currency: string; prorationDate: number }> {
    const stripe = this.client();
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const invoice = await stripe.invoices.createPreview({
      subscription: subscriptionId,
      subscription_details: {
        items: [{ id: sub.items.data[0].id, price: targetPriceId }],
        proration_behavior: 'always_invoice',
        proration_date: prorationDate,
      },
    });
    return { amountDue: invoice.amount_due, currency: invoice.currency, prorationDate };
  }

  /**
   * Upgrade the EXISTING subscription in place (§4b: immediate + Stripe-prorated — the unused remainder of
   * the current period is credited on the invoice charged now). Never a second Checkout/subscription. A
   * scheduled downgrade (schedule or cancel_at_period_end) is superseded and released first — the CALLER is
   * responsible for compensation if the update then fails (the release is not transactional with the update).
   * Pass the preview's prorationDate so the charge matches what the user was shown.
   */
  async upgradeSubscription(subscriptionId: string, targetPriceId: string, prorationDate?: number): Promise<void> {
    const stripe = this.client();
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const scheduleId = typeof sub.schedule === 'string' ? sub.schedule : (sub.schedule?.id ?? null);
    let releasedPrior = false;
    if (scheduleId) {
      await stripe.subscriptionSchedules.release(scheduleId); // upgrade supersedes a scheduled downgrade
      releasedPrior = true;
    }
    try {
      await stripe.subscriptions.update(subscriptionId, {
        items: [{ id: sub.items.data[0].id, price: targetPriceId }],
        cancel_at_period_end: false, // an upgrade also supersedes a pending cancel-to-free
        proration_behavior: 'always_invoice',
        ...(prorationDate ? { proration_date: prorationDate } : {}),
        payment_behavior: 'error_if_incomplete', // a failed charge errors NOW — never a silent half-upgrade
      });
    } catch (err) {
      // only a SUCCEEDED release means the prior scheduled change is gone; a failed update alone leaves
      // cancel_at_period_end and the (unreleased) schedule intact → nothing destroyed (codex R3)
      if (releasedPrior) (err as { pendingChangeDestroyed?: boolean }).pendingChangeDestroyed = true;
      throw err;
    }
  }

  /**
   * Downgrade to FREE = cancel at period end (§4b — entitlements narrow only when the period lapses).
   * REPLACES any previously scheduled PAID downgrade (its schedule is released first — the two pending-change
   * mechanisms must never coexist, or Stripe's schedule would overwrite the cancel at phase change).
   * Returns the Stripe-truth effective date (the current period end).
   */
  async cancelAtPeriodEnd(subscriptionId: string): Promise<{ effectiveAt: Date | null }> {
    const stripe = this.client();
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const scheduleId = typeof sub.schedule === 'string' ? sub.schedule : (sub.schedule?.id ?? null);
    let releasedPrior = false;
    if (scheduleId) {
      await stripe.subscriptionSchedules.release(scheduleId);
      releasedPrior = true; // only a SUCCESSFUL release destroys the prior change (codex R3)
    }
    let updated;
    try {
      updated = await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
    } catch (err) {
      // the old schedule (if any) is already gone — the CALLER must reset the pending marker to the truth
      if (releasedPrior) (err as { pendingChangeDestroyed?: boolean }).pendingChangeDestroyed = true;
      throw err;
    }
    // API v2025+ moved current_period_end to the ITEM level (one price per sub here, so item[0] is the truth)
    const end = updated.items?.data?.[0]?.current_period_end ?? null;
    return { effectiveAt: end ? new Date(end * 1000) : null };
  }

  /**
   * Downgrade to a LOWER PAID tier at period end via a subscription schedule (§4b): current phase runs to
   * current_period_end, then one phase on the target price, then the schedule releases the subscription on
   * that price. The eventual phase-change webhook is what narrows the entitlement — never this call.
   * REPLACES any previous pending change: a set cancel_at_period_end is cleared and an existing schedule is
   * released, then a FRESH schedule is created from the subscription — so phases[0] is by construction the
   * CURRENT phase (an aged schedule's index 0 may be historical). Returns the Stripe-truth effective date.
   */
  async scheduleDowngrade(subscriptionId: string, targetPriceId: string): Promise<{ effectiveAt: Date | null }> {
    const stripe = this.client();
    let sub = await stripe.subscriptions.retrieve(subscriptionId);
    let destroyedPrior = false; // Stripe's one-schedule model forces release-then-create; track the point of no return
    try {
      if (sub.cancel_at_period_end) {
        sub = await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: false }); // paid downgrade supersedes cancel-to-free
        destroyedPrior = true; // only AFTER the clear SUCCEEDED (a failed call destroys nothing — codex R3)
      }
      const oldScheduleId = typeof sub.schedule === 'string' ? sub.schedule : (sub.schedule?.id ?? null);
      if (oldScheduleId) {
        await stripe.subscriptionSchedules.release(oldScheduleId); // re-downgrade: clean slate
        destroyedPrior = true;
      }
      const schedule = await stripe.subscriptionSchedules.create({ from_subscription: subscriptionId });
      const current = schedule.phases[0];
      await stripe.subscriptionSchedules.update(schedule.id, {
        end_behavior: 'release',
        phases: [
          {
            items: current.items.map((it) => ({ price: typeof it.price === 'string' ? it.price : it.price.id, quantity: it.quantity ?? 1 })),
            start_date: current.start_date,
            end_date: current.end_date,
          },
          { items: [{ price: targetPriceId, quantity: 1 }], duration: { interval: 'month', interval_count: 1 } },
        ],
      });
      return { effectiveAt: current.end_date ? new Date(current.end_date * 1000) : null };
    } catch (err) {
      if (destroyedPrior) (err as { pendingChangeDestroyed?: boolean }).pendingChangeDestroyed = true;
      throw err;
    }
  }

  /**
   * REVERT a pending §4b change: clears cancel_at_period_end and/or releases the schedule — the subscription
   * simply continues on its current price. The "changed my mind" path for a scheduled downgrade.
   */
  async revertPendingChange(subscriptionId: string): Promise<void> {
    const stripe = this.client();
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const scheduleId = typeof sub.schedule === 'string' ? sub.schedule : (sub.schedule?.id ?? null);
    if (scheduleId) await stripe.subscriptionSchedules.release(scheduleId);
    if (sub.cancel_at_period_end) await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: false });
  }

  /**
   * PLATFORM force-cancel (oversight): immediate = subscriptions.cancel (sub ends NOW, §4a canceled → Free);
   * otherwise cancel_at_period_end (customer keeps what they paid for). Any pending schedule is released first.
   */
  async platformCancelSubscription(subscriptionId: string, immediate: boolean): Promise<void> {
    const stripe = this.client();
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const scheduleId = typeof sub.schedule === 'string' ? sub.schedule : (sub.schedule?.id ?? null);
    let releasedPrior = false;
    if (scheduleId) {
      await stripe.subscriptionSchedules.release(scheduleId);
      releasedPrior = true;
    }
    try {
      if (immediate) await stripe.subscriptions.cancel(subscriptionId);
      else await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
    } catch (err) {
      // the customer's scheduled downgrade is gone but the cancel did NOT land — the caller must
      // reconcile the mirror and surface the partial failure for operator remediation (codex)
      if (releasedPrior) (err as { pendingChangeDestroyed?: boolean }).pendingChangeDestroyed = true;
      throw err;
    }
  }

  /**
   * IMMEDIATE-cancel refund plan (owner rule 2026-07-19; codex money model): computed BEFORE the cancel —
   * cash paid minus value delivered across ALL of the subscription's paid invoices (prorated upgrades and
   * credit-settled invoices handled by the PURE planner), allocated to the payments that actually funded
   * them, capped by each payment's LIVE refundable balance. Pagination is exhausted (codex R2: a bounded
   * list can silently omit money).
   *
   * Every paid invoice is first READ AT FACE VALUE OR NOT AT ALL (refund review 2026-09-22): see `readInvoiceMoney`.
   * The plan also carries `inputs` — what it was computed from — so the executor can refuse to pay out a plan that no
   * longer describes the customer.
   */
  async computeRefundPlan(subscriptionId: string, now: Date = new Date(), opts: { unlabelledTreatment?: 'service' | 'goodwill'; decisions?: RefundLocalDecisionV1[]; metadataGeneration?: StripeLabelGeneration } = {}): Promise<RefundPlan> {
    const facts = await this.gatherRefundFacts(subscriptionId);
    const material = await this.planMaterial(subscriptionId, facts);
    return { ...refundPlanFromInvoices(material.mapped, now, opts), ...material.evidence, metadataGeneration: opts.metadataGeneration ?? NEW_PLAN_LABEL_GENERATION };
  }

  private assertNoHeldPayment(facts: RefundFacts, subscriptionId: string) {
    if ([...facts.refundsByPi.values()].some(rows => rows.some(r => classifyPriorRefund(r, subscriptionId) === 'this-cancel'))) {
      throw new Error('this cancellation already has a live refund; held decisions cannot re-plan it');
    }
  }

  /** `metadataGeneration` is the stored plan's: a re-plan of the same cancellation keeps its label names. */
  async refreshHeldRefundPlan(subscriptionId: string, now: Date, metadataGeneration: StripeLabelGeneration = 1): Promise<RefundPlan> {
    const facts = await this.gatherRefundFacts(subscriptionId);
    this.assertNoHeldPayment(facts, subscriptionId);
    const material = await this.planMaterial(subscriptionId, facts);
    return { ...refundPlanFromInvoices(material.mapped, now), ...material.evidence, metadataGeneration };
  }

  async previewRefundDecision(subscriptionId: string, now: Date, decisions: RefundLocalDecisionV1[], metadataGeneration: StripeLabelGeneration = 1): Promise<{ current: RefundPlan; decided: RefundPlan }> {
    const facts = await this.gatherRefundFacts(subscriptionId);
    this.assertNoHeldPayment(facts, subscriptionId);
    const material = await this.planMaterial(subscriptionId, facts);
    const current = { ...refundPlanFromInvoices(material.mapped, now), ...material.evidence, metadataGeneration };
    const decided = { ...refundPlanFromInvoices(material.mapped, now, { decisions }), ...material.evidence, metadataGeneration };
    return { current, decided };
  }

  private async planMaterial(subscriptionId: string, facts: RefundFacts) {
    const stripe = this.client();
    const mapped: RefundableInvoice[] = [];
    for (const { invoice: i, payments } of facts.invoices) {
      let lines = i.lines?.data ?? [];
      if (i.lines?.has_more && i.id) {
        lines = await completeStripeList(stripe.invoices.listLineItems(i.id, { limit: 100 }));
      }
      const money = await this.readInvoiceMoney(i, lines);
      mapped.push({
        id: i.id ?? '',
        created: i.created,
        amountPaid: money.netCash,
        currency: i.currency,
        balanceMovement: money.balanceMovement,
        ...(money.unreadable ? { unreadable: money.unreadable } : {}),
        /**
         * EVERY line is carried, including the negative ones, and each one carries WHAT IT IS. A line with no usable
         * period, or a parent shape this code does not recognise, is `unclassified`: the planner then holds the refund
         * rather than guessing (F02). Its amount is its VALUE — net of its discounts and inclusive tax.
         */
        lines: lines.map((l) => ({
          amount: lineValue(l),
          periodStart: new Date(((l.period?.start ?? 0)) * 1000),
          periodEnd: new Date(((l.period?.end ?? 0)) * 1000),
          description: l.description ?? null,
          kind: classifyInvoiceLine(l),
        })),
        payments: payments.map((p) => ({ ...p })),
      });
    }
    for (const m of mapped) for (const p of m.payments) {
      const refunds = facts.refundsByPi.get(p.paymentIntent) ?? [];
      p.alreadyRefunded = refunds.filter((r) => r.status !== 'failed' && r.status !== 'canceled').reduce((sum, r) => sum + r.amount, 0);
      // Two different labels on one refund, live or not: neither what it was for nor whether it is ours can be read, so
      // no amount is offered and a person settles it.
      const conflicting = refunds.find((r) => hasConflictingLabels(r.metadata));
      if (conflicting) m.unreadable ??= { reason: `refund ${conflicting.id} carries two different labels under its old and new label names`, amount: conflicting.amount };
      // D1 = BYTYPE-HOLD: the SAME listing also says what each earlier refund was for (`classifyPriorRefund`).
      p.priorRefunds = refunds.flatMap((r) => {
        const kind = classifyPriorRefund({ status: r.status, metadata: r.metadata as Record<string, string> | null }, subscriptionId);
        return kind === 'service' || kind === 'goodwill' || kind === 'unlabelled' ? [{ amount: r.amount, kind, refundId: r.id }] : [];
      });
    }
    return { mapped, evidence: { inputs: refundInputsFrom(facts, subscriptionId), refundSources: refundSourcesFrom(facts, subscriptionId), sourcesObservedAt: new Date().toISOString() } };
  }

  /**
   * The facts a refund plan is computed from and must still hold when it is paid out: the subscription's PAID invoices
   * with their funding payments, and every refund on those payments. One reader for the planner and the executor's
   * re-check, so the two cannot disagree about what "the customer's history" is.
   */
  private async gatherRefundFacts(subscriptionId: string): Promise<RefundFacts> {
    const stripe = this.client();
    const listed = await completeStripeList(stripe.invoices.list({ subscription: subscriptionId, limit: 100, expand: ['data.payments'] }));
    const invoices: RefundFacts['invoices'] = [];
    const invoiceIds = new Set<string>();
    for (const i of listed) {
      if (i.status !== 'paid') continue;
      if (invoiceIds.has(i.id)) throw new Error('duplicate paid invoice identity; refund facts could not be verified');
      invoiceIds.add(i.id);
      let payments = i.payments?.data ?? [];
      if (i.payments?.has_more && i.id) {
        payments = await completeStripeList(stripe.invoicePayments.list({ invoice: i.id, limit: 100 }));
      }
      invoices.push({
        invoice: i,
        payments: payments
          .filter((ip) => ip.status === 'paid' && ip.payment?.payment_intent)
          .map((ip) => ({
            paymentIntent: typeof ip.payment?.payment_intent === 'string' ? ip.payment.payment_intent : (ip.payment?.payment_intent?.id ?? ''),
            amount: ip.amount_paid ?? 0,
          }))
          .filter((p) => p.paymentIntent && p.amount > 0),
      });
    }
    const refundsByPi = new Map<string, Stripe.Refund[]>();
    for (const pi of [...new Set(invoices.flatMap((x) => x.payments.map((p) => p.paymentIntent)))]) {
      refundsByPi.set(pi, await completeStripeList(stripe.refunds.list({ payment_intent: pi, limit: 100 })));
    }
    return { invoices, refundsByPi };
  }

  /**
   * Read one paid invoice's money AT FACE VALUE, or say why it cannot be (refund review 2026-09-22).
   *
   * Every rule here exists because the old reading was wrong in a specific, reproduced way:
   *  · TAX is the invoice's own statement of it, `total − total_excluding_tax`, and it is SIGNED. Summing only positive
   *    `total_taxes` lost the tax an upgrade credits back for the old plan, and under-refunded by it.
   *  · The BALANCE movement is signed (`starting − ending`). A later invoice that consumes the credit an earlier one
   *    created cancels it, instead of the credit being subtracted as if the customer still held it.
   *  · A post-payment credit note that credits the BALANCE is balance movement too (D7): the invoice's own balance
   *    fields are fixed at finalisation and never show it, so it escaped WITHHOLD and was paid out again as cash.
   *
   * And three guards make the reading SELF-CHECKING, so an assumption about Stripe's fields that turns out wrong holds
   * the refund for a person instead of moving money:
   *  · the payment identity `amount_paid = total + starting − ending` must hold;
   *  · the lines' values must add up to the invoice's own `total_excluding_tax`;
   *  · no credit note may have changed what was due before payment, carry tax, or have been settled outside Stripe —
   *    each of those moves value in a way these fields cannot apportion.
   */
  private async readInvoiceMoney(
    i: Stripe.Invoice,
    lines: Stripe.InvoiceLineItem[],
  ): Promise<{ netCash: number; balanceMovement: number; unreadable?: { reason: string; amount: number } }> {
    const total = i.total;
    const excl = i.total_excluding_tax;
    const starting = i.starting_balance;
    const ending = i.ending_balance;
    const hold = (reason: string) => ({ netCash: i.amount_paid, balanceMovement: 0, unreadable: { reason, amount: typeof total === 'number' ? total : i.amount_paid } });
    if (typeof total !== 'number' || typeof excl !== 'number' || typeof starting !== 'number' || typeof ending !== 'number') {
      return hold('Stripe did not report the invoice totals and balances this refund is computed from');
    }
    if ((i.pre_payment_credit_notes_amount ?? 0) !== 0) {
      return hold('a credit note reduced what was due on this invoice before it was paid');
    }
    let movement = starting - ending;
    if (i.amount_paid !== total + movement) {
      return hold('what was paid does not match the invoice total and the change in the customer balance');
    }
    const lineTotal = lines.reduce((sum, l) => sum + lineValue(l), 0);
    if (lineTotal !== excl) {
      return hold(`the invoice lines add up to ${lineTotal}, not the invoice's own ${excl} before tax`);
    }
    const postPayment = i.post_payment_credit_notes_amount ?? 0;
    if (postPayment !== 0) {
      const notes = (await completeStripeList(this.client().creditNotes.list({ invoice: i.id, limit: 100 })))
        .filter((n) => n.status === 'issued');
      if (notes.reduce((sum, n) => sum + n.post_payment_amount, 0) !== postPayment) {
        return hold('the credit notes on this invoice could not be read in full');
      }
      for (const n of notes) {
        if (n.total !== n.total_excluding_tax) return hold(`credit note ${n.id} carries tax, and how much of it is service cannot be read`);
        if ((n.out_of_band_amount ?? 0) > 0) return hold(`credit note ${n.id} was settled outside Stripe`);
        const toBalance = n.post_payment_amount - (n.refunds ?? []).reduce((sum, r) => sum + (r.amount_refunded ?? 0), 0);
        if (toBalance < 0) return hold(`credit note ${n.id} refunds more than it credits`);
        movement += toBalance;
      }
    }
    return { netCash: i.amount_paid - (total - excl), balanceMovement: movement };
  }

  /**
   * Execute a refund plan — DURABLY idempotent and CHECKPOINTED (codex R2): `alreadyExecuted` carries the
   * record's per-allocation checkpoints (a mid-plan crash resumes exactly where it stopped, independent of
   * Stripe's bounded refund listing or its 24h idempotency window); after each Stripe call `onCheckpoint`
   * persists the result BEFORE the next allocation runs. Belt-and-braces dedupe against Stripe matches our
   * metadata AND the exact amount (a manual $1 refund never masquerades as ours). Statuses are reported
   * truthfully — `pending` stays pending (the refund webhook promotes it), it is NEVER upgraded to success.
   */
  async executeRefundPlan(
    subscriptionId: string,
    plan: RefundPlan,
    alreadyExecuted: RefundExecution[] = [],
    onCheckpoint?: (result: RefundExecution) => Promise<void>,
  ): Promise<RefundExecution[]> {
    const stripe = this.client();
    // validate the FROZEN plan before touching money (codex R2 #11 — a corrupted record must not reach Stripe)
    const seen = new Set<string>();
    let sum = 0;
    for (const a of plan.allocations) {
      if (!a.paymentIntent || !Number.isInteger(a.amount) || a.amount <= 0) throw new Error(`invalid refund plan: bad allocation on ${a.paymentIntent || '<empty>'}`);
      if (seen.has(a.paymentIntent)) throw new Error(`invalid refund plan: duplicate allocation for ${a.paymentIntent}`);
      seen.add(a.paymentIntent);
      sum += a.amount;
    }
    if (sum !== plan.total) throw new Error(`invalid refund plan: allocations sum ${sum} ≠ total ${plan.total}`);
    if (plan.total > 0 && !plan.currency) throw new Error('invalid refund plan: missing currency');
    const results: RefundExecution[] = [];
    let moneyMoved = alreadyExecuted.some((e) => e.status !== 'failed' && e.status !== 'canceled');
    for (const alloc of plan.allocations) {
      const checkpoint = alreadyExecuted.find((e) => e.paymentIntent === alloc.paymentIntent && e.status !== 'failed' && e.status !== 'canceled');
      if (checkpoint) {
        results.push(checkpoint); // durable resume: this allocation already left a persisted refund
        continue;
      }
      /**
       * DOES THE PLAN STILL DESCRIBE THE CUSTOMER? Re-checked before EVERY refund this plan creates (refund review
       * 2026-09-22, M1). A plan can wait hours — a held decision, a failed attempt awaiting Retry — and in that time
       * someone can refund by hand or issue a credit note. Paying the frozen amount anyway paid for the same unused time
       * twice. The check covers every funding payment, not just this allocation's: D1 subtracts service refunds across
       * all of them, and the reviewer reproduced a refund on a SIBLING payment that a per-allocation check missed.
       *
       * Honest limit: list-then-create is not atomic, and Stripe offers no conditional refund. A refund made in the
       * milliseconds between this read and the create below is not seen.
       */
      // Legacy plans cannot authorize another payment without an identity snapshot. A complete Stripe read
      // distinguishes no-money re-planning from an existing refund (including a lost checkpoint), which holds.
      { // Every new payment needs source identity evidence, including legacy-plan recovery.

        const facts = await this.gatherRefundFacts(subscriptionId);
        /**
         * Checked BEFORE the comparison below: a refund of ours that someone relabelled would otherwise read as a stranger's,
         * and the re-plan would pay the same time twice. Whether money moved cannot be told, so a person decides.
         */
        const conflicting = [...facts.refundsByPi.values()].flat().find((r) => hasConflictingLabels(r.metadata));
        if (conflicting) throw new RefundPlanDriftError(`refund ${conflicting.id} carries two different labels under its old and new label names`, true);
        const current = refundInputsFrom(facts, subscriptionId);
        if (plan.inputs?.version !== 2 || !plan.inputs.refundSourcesDigest || !sameRefundInputs(plan.inputs, current)) {
          /**
           * "Has money moved?" is asked of STRIPE as well as of our checkpoints (same-model falsification R1,
           * 2026-09-22). A refund this cancellation made can exist at Stripe with no checkpoint — a crash, or a
           * checkpoint write that failed after the create landed. Reading the checkpoints alone called that "nothing
           * moved", re-planned to a DIFFERENT amount, and the exact-amount dedupe below then failed to recognise the
           * orphan: measured, 9000 paid where 4000 was owed. Any live refund of THIS cancellation at Stripe means a
           * person settles it.
           */
          const orphan = [...facts.refundsByPi.values()].some((refunds) => refunds.some((r) =>
            r.status !== 'failed' && r.status !== 'canceled'
            && classifyPriorRefund({ status: r.status, metadata: r.metadata as Record<string, string> | null }, subscriptionId) === 'this-cancel'));
          throw new RefundPlanDriftError(plan.inputs?.version === 2 ? describeRefundInputChange(plan.inputs, current) : 'the older plan has no refund source identity snapshot', moneyMoved || orphan, plan.inputs ? refundInputChanges(plan.inputs, current) : { refundSourcesChanged: true });
        }
      }
      const existing = await completeStripeList(stripe.refunds.list({ payment_intent: alloc.paymentIntent, limit: 100 }));
      const ours = existing.filter((r) => isRefundOfCancellation(r.metadata, subscriptionId));
      const already = ours.find((r) => r.amount === alloc.amount && r.status !== 'failed' && r.status !== 'canceled');
      // ATTEMPT-numbered key (codex R3 #3): Stripe replays a cached response for a reused idempotency key,
      // so after a refund FAILS asynchronously the same key would return the failed original forever. The
      // attempt number is the count of OUR failed/canceled refunds on this PI — Stripe itself is the durable
      // ledger, so a crashed retry recomputes the same number and stays idempotent.
      const attempt = ours.filter((r) => r.status === 'failed' || r.status === 'canceled').length;
      const refund = already ?? await stripe.refunds.create(
        // Labelled `service` (D1): it pays back unused time, so a later cancellation of another subscription on the same
        // payment subtracts it rather than holding for a person.
        { payment_intent: alloc.paymentIntent, amount: alloc.amount, metadata: refundMetadata(plan.metadataGeneration ?? 1, subscriptionId) },
        { idempotencyKey: `refund-${subscriptionId}-${alloc.paymentIntent}-a${attempt}` },
      );
      const status = refund.status ?? 'pending';
      if (status === 'failed' || status === 'canceled') {
        throw new Error(`refund ${refund.id} on ${alloc.paymentIntent} is ${status} — operator attention required`);
      }
      const result: RefundExecution = { paymentIntent: alloc.paymentIntent, amount: refund.amount, refundId: refund.id, status };
      moneyMoved = true;
      await onCheckpoint?.(result); // persisted BEFORE the next Stripe call — a crash here loses nothing
      results.push(result);
    }
    return results;
  }

  /** A customer's invoices (platform oversight + future in-app billing history). Stripe is the ledger. */
  async listInvoices(customerId: string, limit = 24): Promise<Array<{ id: string; number: string | null; created: Date; amountDue: number; amountPaid: number; currency: string; status: string | null; hostedInvoiceUrl: string | null; invoicePdf: string | null }>> {
    const res = await this.client().invoices.list({ customer: customerId, limit });
    return res.data.map((inv) => ({
      id: inv.id ?? '',
      number: inv.number ?? null,
      created: new Date(inv.created * 1000),
      amountDue: inv.amount_due,
      amountPaid: inv.amount_paid,
      currency: inv.currency,
      status: inv.status ?? null,
      hostedInvoiceUrl: inv.hosted_invoice_url ?? null,
      invoicePdf: inv.invoice_pdf ?? null,
    }));
  }

  /** Whether we are on a TEST key — the UI may then hint Stripe's test card (never in live mode). */
  isTestMode(): boolean {
    return /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY ?? '');
  }

  /** Verify the Stripe signature + construct the event from the RAW request body. Throws on a bad signature. */
  constructWebhookEvent(rawBody: Buffer | string, signature: string | undefined): Stripe.Event {
    if (!this.webhookSecret) throw new ServiceUnavailableException('billing webhook is not configured');
    if (!signature) throw new ServiceUnavailableException('missing Stripe signature');
    return this.client().webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }
}
