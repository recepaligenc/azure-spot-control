import type { RefundLocalDecisionV1, RefundSourceV1 } from '@idlezero/contracts';
/**
 * PURE mapping between Stripe objects and our billing model (§3.6 — no SDK, no I/O). Kept separate from the
 * Stripe I/O service so the price↔tier + status mapping is unit-testable without the SDK or live calls.
 */
import { PlanTier, isPlanTier } from './plans';
import type { SubStatus } from './subscription-state';
import type { StripeSubscriptionUpdate } from './billing.service';

/** Map a Stripe price id → our plan tier, given the configured price map (env STRIPE_PRICE_<TIER>). */
export function tierForPriceId(priceId: string | null | undefined, priceMap: Record<string, PlanTier>): PlanTier | null {
  if (!priceId) return null;
  const tier = priceMap[priceId];
  return isPlanTier(tier) ? tier : null;
}

/** Map a Stripe subscription status → our SubStatus. Unknown/odd states fold to the most conservative we model. */
export function mapStripeStatus(status: string | null | undefined): SubStatus {
  switch (status) {
    case 'active':
      return 'active';
    case 'trialing':
      return 'trialing';
    case 'past_due':
    case 'unpaid': // dunning failed — treat as past_due (grace→read-only, §4a)
    case 'paused':
      return 'past_due';
    case 'canceled':
      return 'canceled';
    case 'incomplete':
    case 'incomplete_expired':
    default:
      return 'incomplete'; // never-confirmed / unknown → Free (§4a)
  }
}

/** A minimal shape of the bits of a Stripe Subscription we read (keeps this file SDK-free + testable). */
export interface StripeSubLike {
  status: string;
  current_period_end?: number | null; // unix seconds
  current_period_start?: number | null; // unix seconds — the refund window is measured from this (finding 9)
  customer?: string | null;
  id?: string | null;
  cancel_at_period_end?: boolean | null; // a scheduled cancel = a pending downgrade to Free (§4b)
  ended_at?: number | null; // unix seconds — set when the subscription ACTUALLY ended (immediate cancels: now)
  items?: { data?: Array<{ price?: { id?: string | null } | null; current_period_end?: number | null; current_period_start?: number | null }> };
}

/**
 * Build our normalized subscription update from a Stripe subscription object + the price map. Returns null if no
 * known price/tier is present (caller should log + ignore rather than guess a tier). currentPeriodEnd is the
 * Stripe unix-seconds field converted to a Date.
 */
export function subscriptionUpdateFromStripe(sub: StripeSubLike, priceMap: Record<string, PlanTier>, intervalMap: Record<string, 'month' | 'year'> = {}): StripeSubscriptionUpdate | null {
  const priceId = sub.items?.data?.[0]?.price?.id ?? null;
  const planTier = tierForPriceId(priceId, priceMap);
  if (!planTier) return null;
  return {
    planTier,
    billingInterval: (priceId && intervalMap[priceId]) || null,
    status: mapStripeStatus(sub.status),
    stripeCustomerId: sub.customer ?? null,
    stripeSubscriptionId: sub.id ?? null,
    // newer API versions carry current_period_end on the ITEM (one price per sub here) — accept both shapes
    currentPeriodEnd: (() => {
      const cpe = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null;
      return cpe ? new Date(cpe * 1000) : null;
    })(),
    // The START is mirrored too (cross-model review, 2026-09-25, finding 9). The refund window is measured from
    // it, and deriving it as end-minus-one-interval is wrong around a month-end anchor: a period running
    // 31 Jan → 28 Feb derives a start of 28 Jan, three days early, so a cancellation on day 13 is judged day 16
    // and an eligible refund is refused. The error only ever runs that way — derived ≤ true — so it never PAID a
    // refund it should not have; it refused ones it should have granted. Same both-shapes tolerance as the end.
    currentPeriodStart: (() => {
      const cps = sub.current_period_start ?? sub.items?.data?.[0]?.current_period_start ?? null;
      return cps ? new Date(cps * 1000) : null;
    })(),
    // tri-state: true/false = Stripe told us; null = the event carried no signal (preserve what we know)
    cancelAtPeriodEnd: typeof sub.cancel_at_period_end === 'boolean' ? sub.cancel_at_period_end : null,
    // ended_at is Stripe's ACTUAL end instant: an immediate (admin force-)cancel ends NOW even though the
    // paid current_period_end lies in the future — entitlement must drop to Free at ended_at, not period end
    endedAt: sub.ended_at ? new Date(sub.ended_at * 1000) : null,
  };
}


/** Greatest common divisor over BigInt — keeps the rational delivered-value accumulator from growing without bound. */
function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) [x, y] = [y, x % y];
  return x === 0n ? 1n : x;
}

/**
 * PURE unused-remainder computation for an IMMEDIATE cancel refund (owner rule 2026-07-19): the paid
 * invoice line covers [periodStart, periodEnd]; the used fraction up to `now` is deducted second-linearly
 * (Stripe's own proration model) and the remainder is refundable. Clamped to [0, amountPaid]; floored to
 * integer minor units (never refund a fraction of a cent, never more than was paid).
 */
export function unusedAmountForRefund(args: { periodStart: Date; periodEnd: Date; now: Date; amountPaid: number }): number {
  const { periodStart, periodEnd, now, amountPaid } = args;
  if (amountPaid <= 0) return 0;
  const total = periodEnd.getTime() - periodStart.getTime();
  if (total <= 0) return 0;
  const remaining = periodEnd.getTime() - now.getTime();
  if (remaining <= 0) return 0;
  if (now.getTime() <= periodStart.getTime()) return amountPaid; // nothing used yet → full amount back
  return Math.min(amountPaid, Math.floor((amountPaid * remaining) / total));
}

/**
 * What an EARLIER refund on a funding payment was for — owner decision D1 = BYTYPE-HOLD (2026-09-19).
 *
 *  · `service`  — it paid back for the service (an outage, unused time): it already returned part of what the
 *                 cancellation refund is for, so it is SUBTRACTED from that refund.
 *  · `goodwill` — a gesture: it is NOT subtracted; leaving takes nothing back.
 *  · `unlabelled` — nothing says which (typically a refund made by hand in the payment dashboard). The automatic
 *                 refund is HELD and a person decides, because guessing in either direction guesses with real money.
 */
export type PriorRefundKind = 'service' | 'goodwill' | 'unlabelled';

/**
 * The names our labels carry on Stripe objects. Two generations exist and BOTH stay readable for good: nothing already
 * at Stripe is ever rewritten. A refund's purpose is also typed by hand in the dashboard, under either name.
 */
const STRIPE_LABELS = {
  1: { subscription: 'spotctlSubscription', refundType: 'spotctlRefundType' },
  2: { subscription: 'idlezeroSubscription', refundType: 'idlezeroRefundType' },
} as const;
export type StripeLabelGeneration = keyof typeof STRIPE_LABELS;
type StripeLabel = keyof (typeof STRIPE_LABELS)[1];

/** The label generation a NEW refund plan writes. A stored plan keeps its own; missing = 1. */
export const NEW_PLAN_LABEL_GENERATION: StripeLabelGeneration = 1;

/** One label read from both names: absent, one value, or two different values, which nobody may guess between. */
export type DecodedLabel = { state: 'none' } | { state: 'value'; value: string } | { state: 'conflict' };

/** THE reader of our Stripe labels. A blank value counts as absent; the purpose is typed by people, so case and spaces are ignored. */
export function decodeStripeLabel(metadata: Record<string, string> | null | undefined, label: StripeLabel): DecodedLabel {
  const read = (key: string): string => {
    const raw = metadata?.[key];
    if (typeof raw !== 'string') return '';
    return label === 'refundType' ? raw.trim().toLowerCase() : raw;
  };
  const found = [...new Set([read(STRIPE_LABELS[1][label]), read(STRIPE_LABELS[2][label])].filter((v) => v.trim() !== ''))];
  if (found.length === 0) return { state: 'none' };
  return found.length === 1 ? { state: 'value', value: found[0] } : { state: 'conflict' };
}

/** Whether a refund carries two different answers to "which cancellation" or "what for". Asked for a refund of ANY status. */
export function hasConflictingLabels(metadata: Record<string, string> | null | undefined): boolean {
  return decodeStripeLabel(metadata, 'subscription').state === 'conflict' || decodeStripeLabel(metadata, 'refundType').state === 'conflict';
}

/** Whether a refund, live or not, was made by the cancellation of `subscriptionId`. A conflicting label is never ours. */
export function isRefundOfCancellation(metadata: Record<string, string> | null | undefined, subscriptionId: string): boolean {
  if (metadata?.kind !== 'immediate-cancel-unused' || hasConflictingLabels(metadata)) return false;
  const owner = decodeStripeLabel(metadata, 'subscription');
  return owner.state === 'value' && owner.value === subscriptionId;
}

/** What a cancellation refund is labelled with. `service` (D1): it pays back unused time. */
export function refundMetadata(generation: StripeLabelGeneration, subscriptionId: string): Record<string, string> {
  const names = STRIPE_LABELS[generation];
  return { [names.subscription]: subscriptionId, kind: 'immediate-cancel-unused', [names.refundType]: 'service' };
}

/**
 * Classify one refund found on a funding payment, for the cancellation of `subscriptionId`.
 *
 * `this-cancel` is a refund THIS cancellation already made (a resumed or retried run): it is the operation itself, not
 * an earlier refund, so it neither reduces nor holds anything — it still counts against what is left to refund on the
 * payment, as every live refund always has. `not-live` (failed or canceled) returned no money and is ignored.
 * A label is read case- and space-insensitively (people type it by hand); anything that is not exactly one of the two
 * known labels is `unlabelled`, which holds — the safe direction for a value nobody can interpret.
 * `conflict` is a live refund whose old and new label names disagree: it holds too, and no amount is offered.
 */
export function classifyPriorRefund(
  refund: { status?: string | null; metadata?: Record<string, string> | null },
  subscriptionId: string,
): PriorRefundKind | 'this-cancel' | 'not-live' | 'conflict' {
  if (refund.status === 'failed' || refund.status === 'canceled') return 'not-live';
  const m = refund.metadata ?? {};
  if (hasConflictingLabels(m)) return 'conflict';
  if (isRefundOfCancellation(m, subscriptionId)) return 'this-cancel';
  const purpose = decodeStripeLabel(m, 'refundType');
  if (purpose.state === 'value' && (purpose.value === 'service' || purpose.value === 'goodwill')) return purpose.value;
  // Our own cancellation refunds predate the label; they paid back unused time, which is what `service` means.
  if (m.kind === 'immediate-cancel-unused') return 'service';
  return 'unlabelled';
}

/**
 * WHAT AN INVOICE LINE IS, decided before any arithmetic touches it (F02, owner decision D7 = WITHHOLD, 2026-09-19).
 *
 *  · `service` — subscription service for a period: a charge, or a CREDIT for a period no longer served. Both signs
 *    count, pro rata over that line's own period, because a credit for time not served is negative delivered value.
 *  · `unclassified` — anything this code cannot read as service: a one-off invoice item, a line with no usable period,
 *    a parent shape it does not know. It is NOT guessed at. The refund is HELD for a person, exactly as an unlabelled
 *    earlier refund is (D1) — the same rule, that a value nobody can interpret must not be turned into money.
 *
 * Discounts, inclusive tax and credit-balance movements are not lines of their own. They are read at the I/O seam:
 * a line's VALUE is its amount net of its pretax credits and inclusive tax, and the balance is the invoice's own
 * signed balance movement (`balanceMovement`). An earlier version of this comment said a discount is "already inside
 * a line's own amount" — it is not (Stripe reports it beside the line), and believing it made the refund too small.
 */
export type RefundLineKind = 'service' | 'unclassified';


/**
 * What Stripe says about one invoice line, reduced to the fields the classification needs. Loose on purpose: this is
 * read from a provider payload, and a shape we do not recognise must land on `unclassified` rather than throw.
 */
export interface InvoiceLineFacts {
  amount?: unknown;
  period?: { start?: unknown; end?: unknown } | null;
  parent?: {
    type?: unknown;
    subscription_item_details?: { proration?: unknown; subscription?: unknown } | null;
    invoice_item_details?: { proration?: unknown; subscription?: unknown } | null;
  } | null;
}

/**
 * Is this line subscription SERVICE for a period (F02)?
 *
 * Yes for a subscription line — a charge or a proration credit, both of which price service over their own period. Yes
 * for an invoice item that Stripe attributes to a subscription as a proration, which is how a plan change's credit
 * arrives. Everything else is `unclassified`: a one-off invoice item is somebody's fee, not served time; a line whose
 * period is missing, zero-length or unreadable cannot be prorated at all; and a parent shape this code does not know is
 * exactly the case where a guess would be invented rather than derived.
 */
export function classifyInvoiceLine(line: InvoiceLineFacts): RefundLineKind {
  const start = line.period?.start;
  const end = line.period?.end;
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 'unclassified';
  if (typeof line.amount !== 'number' || !Number.isSafeInteger(line.amount)) return 'unclassified';
  const parent = line.parent;
  if (parent?.type === 'subscription_item_details' && parent.subscription_item_details) return 'service';
  if (parent?.type === 'invoice_item_details' && parent.invoice_item_details?.proration === true
      && typeof parent.invoice_item_details?.subscription === 'string') return 'service';
  return 'unclassified';
}

/** Simplified invoice shape for the PURE refund planner (mapped from the SDK at the I/O seam). */
export interface RefundableInvoice {
  id: string;
  created: number; // unix seconds
  /**
   * CASH collected, net of the invoice's own SIGNED tax: `amount_paid − (total − total_excluding_tax)`.
   *
   * SIGNED, and that is the correction (refund review 2026-09-22, round 2). The old basis subtracted only positive tax,
   * so an upgrade invoice that credited back the OLD plan's tax lost that credit and under-refunded by it. It can
   * exceed `amount_paid` (a tax credit) and it can be negative (a taxed invoice settled from the balance) — the planner
   * sums it signed and clamps once, never per invoice.
   */
  amountPaid: number;
  currency: string;
  /** `amount` is the line's VALUE: Stripe's amount net of its pretax credits (discounts) and its inclusive tax. */
  lines: Array<{ amount: number; periodStart: Date; periodEnd: Date; kind: RefundLineKind; description?: string | null }>;
  /**
   * The customer's credit balance movement this invoice caused, SIGNED: `starting_balance − ending_balance`, plus the
   * balance credit of any post-payment credit note on it. Positive = money put INTO the balance; negative = balance
   * consumed by this invoice.
   *
   * Under D7 = WITHHOLD the credit this history put into the balance — net of what this SAME subscription's later
   * invoices consumed — is subtracted from the cash refund, so money is never paid twice. That is NOT "what the customer
   * still holds": the customer's balance itself is never read, and credit this history created but a DIFFERENT invoice
   * spent (a one-off item) still counts as returned — the customer received that value, as credit they used. Credit
   * from OUTSIDE this history that it consumed is neither refunded nor restored (the net clamps at zero); restoring it
   * would be a balance write, which D7 did not choose. Summed signed and clamped once: clamping per invoice (the first
   * version) kept subtracting credit this subscription had itself consumed, and under-refunded by exactly that amount.
   */
  balanceMovement?: number;
  /**
   * Why this invoice cannot be read at face value, when it cannot — its totals do not reconcile with its lines, a
   * pre-payment or taxed credit note changed what was paid, or a field the arithmetic needs is missing. The refund is
   * then HELD for a person (F02's rule), with this reason shown.
   */
  unreadable?: { reason: string; amount: number };
  // successful CASH payments funding this invoice (alreadyRefunded = live refunds on that PI, any origin — the CAP;
  // priorRefunds = the earlier ones among them, classified — what D1 decides about)
  payments: Array<{ paymentIntent: string; amount: number; alreadyRefunded?: number; priorRefunds?: Array<{ amount: number; kind: PriorRefundKind; refundId?: string }> }>;
}

/** A refund held for a person, either reason — the shape the console and the outcome carry. */
export type RefundHold = NonNullable<RefundPlan['hold']>;

export interface RefundPlan {
  total: number;
  currency: string | null;
  allocations: Array<{ paymentIntent: string; amount: number; invoiceId: string }>;
  reason?: string;
  /** The label names this plan's refunds carry, fixed when it is made so a retry sends identical labels. Missing = 1. */
  metadataGeneration?: StripeLabelGeneration;
  /** Earlier SERVICE refunds subtracted from this refund (D1). Absent when there were none. */
  deductedServiceRefunds?: number;
  /**
   * Present when the refund is HELD for a person. `total` is 0 while held, and a held plan is never settled and never
   * reported as "nothing refundable". Two reasons, and they need different things from the person:
   *
   *  · `unlabelled-prior-refund` (D1) — an earlier refund carries no service/goodwill label. Both outcomes are
   *    computed now, so the person picks between two amounts rather than an abstraction.
   *  · `unclassified-invoice-line` (F02) — an invoice line this code cannot read as service. No amount can honestly be
   *    offered, because the base figure itself is unknown; the offending lines are named so a person can settle it in
   *    Stripe.
   */
  hold?:
    | { reason: 'unlabelled-prior-refund'; unlabelledAmount: number; unlabelledCount: number; ifService: number; ifGoodwill: number }
    | { reason: 'unclassified-invoice-line'; lines: Array<{ invoiceId: string; amount: number; description: string | null }> }
    /**
     * A refund or credit note appeared on this customer AFTER part of this plan had already been refunded. Before any
     * refund is made, such a change simply re-plans; once money has moved, re-planning would count this cancellation's
     * own refunds as something else, so a person settles the remainder instead.
     */
    | ({ reason: 'changed-during-refund'; refundedSoFar: number; plannedTotal: number; what: string } & RefundInputChanges);
  /**
   * What this plan was computed FROM, so the executor can tell whether it still describes the customer (refund review
   * 2026-09-22, M1). Set at the I/O seam, never by the pure planner. Absent on plans written before it existed.
   */
  inputs?: RefundPlanInputs;
  refundSources?: RefundSourceV1[];
  sourcesObservedAt?: string;
}

/**
 * The facts a refund plan depends on that can change between planning and paying it out: a refund made by hand on
 * ANY funding payment (D1 subtracts service refunds across all of them, not only the one being refunded), a credit
 * note (D7 subtracts balance credit), or a new paid invoice. Checking only the payment being refunded missed a
 * refund on its sibling — the reviewer reproduced 500 paid where 200 was owed.
 */
export interface RefundPlanInputs {
  version?: 2;
  refundSourcesDigest?: string;
  /** EVERY payment that funded the subscription's paid invoices, allocated to or not. Sorted. */
  fundingPaymentIntents: string[];
  /** Live refunds across those payments that are NOT this cancellation's own. */
  foreignRefunded: number;
  /** Σ pre- and post-payment credit note amounts across the paid invoices. */
  creditNotes: number;
  /** The paid invoice ids. Sorted. */
  paidInvoices: string[];
}

/** Do two input snapshots describe the same customer history? */
export function sameRefundInputs(a: RefundPlanInputs, b: RefundPlanInputs): boolean {
  return a.version === b.version && a.refundSourcesDigest === b.refundSourcesDigest
    && a.foreignRefunded === b.foreignRefunded
    && a.creditNotes === b.creditNotes
    && a.paidInvoices.join('\u0000') === b.paidInvoices.join('\u0000')
    && a.fundingPaymentIntents.join('\u0000') === b.fundingPaymentIntents.join('\u0000');
}

/**
 * What changed between two snapshots, as NUMBERS — so a screen can show them as money. The first version carried only a
 * sentence with minor units in it ("from 0 to 1200"), which a person cannot tell from twelve hundred dollars.
 */
export interface RefundInputChanges {
  refundsOutside?: { from: number; to: number };
  creditNotes?: { from: number; to: number };
  invoicesChanged?: true;
  refundSourcesChanged?: true;
}

export function refundInputChanges(before: RefundPlanInputs, after: RefundPlanInputs): RefundInputChanges {
  return {
    ...(after.version !== before.version || after.refundSourcesDigest !== before.refundSourcesDigest ? { refundSourcesChanged: true as const } : {}),
    ...(after.foreignRefunded !== before.foreignRefunded ? { refundsOutside: { from: before.foreignRefunded, to: after.foreignRefunded } } : {}),
    ...(after.creditNotes !== before.creditNotes ? { creditNotes: { from: before.creditNotes, to: after.creditNotes } } : {}),
    ...(after.paidInvoices.join('\u0000') !== before.paidInvoices.join('\u0000') || after.fundingPaymentIntents.join('\u0000') !== before.fundingPaymentIntents.join('\u0000') ? { invoicesChanged: true as const } : {}),
  };
}

/** The same change as one sentence, for logs and the audit row. Amounts are in MINOR units and say so. */
export function describeRefundInputChange(before: RefundPlanInputs, after: RefundPlanInputs): string {
  const c = refundInputChanges(before, after);
  const parts: string[] = [];
  if (c.refundSourcesChanged) parts.push('the identities or labels of earlier refunds changed');
  if (c.refundsOutside) parts.push(`refunds made outside this cancellation went from ${c.refundsOutside.from} to ${c.refundsOutside.to} (minor units)`);
  if (c.creditNotes) parts.push(`credit notes went from ${c.creditNotes.from} to ${c.creditNotes.to} (minor units)`);
  if (c.invoicesChanged) parts.push('the paid invoices or their payments changed');
  return parts.join('; ') || 'the customer history changed';
}

/**
 * THE status a freshly computed plan puts a record in, once its cancellation has landed. ONE rule for every writer
 * that promotes a plan (refund review 2026-09-22, M3): the hold decision derived it from the total alone, so a
 * decision whose re-plan came back held again was recorded as `none` — "nothing refundable", terminal — over money
 * still owed. `held` must come first because a held plan has total 0 by construction.
 *
 * Not for the INITIAL write at cancel time, which is `planned` until the cancel is known to have landed.
 */
export function refundStatusForPlan(plan: Pick<RefundPlan, 'hold' | 'total'>): 'held' | 'pending' | 'none' {
  return plan.hold ? 'held' : plan.total > 0 ? 'pending' : 'none';
}

/**
 * PURE refund planner for an IMMEDIATE cancel (owner rule 2026-07-19; codex money-model):
 *   refundable = clamp( Σ net cash − credit still held − Σ value delivered , 0 , … )
 * where net cash is signed per invoice, credit still held is the signed balance movement clamped once (D7), and value
 * delivered is the USED fraction of every service line WHATEVER ITS SIGN (F02 — a credit for time not served is
 * negative delivered value). A line or invoice that cannot be read HOLDS for a person instead. The refund is
 * ALLOCATED to the actual funding payments, newest invoice first, capped by what each can still return.
 */
export function refundPlanFromInvoices(
  invoices: RefundableInvoice[],
  now: Date,
  /** A person's decision on a HELD refund: how to treat the unlabelled earlier refunds (D1). */
  opts: { unlabelledTreatment?: 'service' | 'goodwill'; decisions?: RefundLocalDecisionV1[] } = {},
): RefundPlan {
  // FAIL-CLOSED on mixed currencies (codex): minor units are dimensionless — summing USD cents with JPY yen
  // produces a financially meaningless plan. A multi-currency history goes to a human, never to auto-refund.
  const currencies = [...new Set(invoices.map((i) => i.currency).filter(Boolean))];
  if (currencies.length > 1) {
    /**
     * HELD, not closed (same-model falsification R7). This returned total 0 with no hold, which the status rule reads as
     * terminal `none` — "nothing refundable" — while its own reason said a manual refund is required. A value this code
     * cannot compute is held for a person (F02), and the invoices are named so they can settle it.
     */
    return {
      total: 0, currency: null, allocations: [],
      reason: 'held — the invoices are in more than one currency, so no single refund figure exists; a person settles it',
      hold: { reason: 'unclassified-invoice-line', lines: invoices.map((i) => ({ invoiceId: i.id, amount: i.amountPaid, description: `billed in ${i.currency.toUpperCase()} — this history mixes currencies` })) },
    };
  }
  const currency = currencies[0] ?? null;
  const paid = invoices;

  /**
   * CLASSIFY FIRST (F02). A line this code cannot read as service makes the base figure unknowable, so nothing is
   * computed from it: the refund is held and the lines are named. Guessing here is guessing with money, and the two
   * plausible guesses — "delivered" and "not delivered" — differ by the whole line.
   *
   * The same holds for a whole INVOICE that cannot be read at face value (refund review 2026-09-22): its lines do not
   * add up to its own total, a pre-payment or taxed credit note changed what was paid, or a field the arithmetic needs
   * is missing. Checked BEFORE the cash test, because an unreadable invoice can make the cash figure itself wrong.
   */
  const unclassified = [
    ...paid.filter((inv) => inv.unreadable).map((inv) => ({ invoiceId: inv.id, amount: inv.unreadable!.amount, description: inv.unreadable!.reason })),
    ...paid.flatMap((inv) =>
      inv.lines.filter((l) => l.kind !== 'service').map((l) => ({ invoiceId: inv.id, amount: l.amount, description: l.description ?? null }))),
  ];
  // SIGNED sum, clamped once: an invoice's net cash can legitimately be negative (a taxed invoice settled from the
  // balance) and clamping it per invoice would invent money.
  const cash = invoices.reduce((sum, i) => sum + i.amountPaid, 0);
  // With something unreadable the derived cash figure is not trusted, so only the PAYMENTS themselves can say that
  // nothing was paid — and when nothing was, there is nothing a person could decide to refund.
  const paymentsTotal = invoices.reduce((sum, i) => sum + i.payments.reduce((s, p) => s + Math.max(0, p.amount), 0), 0);
  if (cash <= 0 && (unclassified.length === 0 || paymentsTotal <= 0)) return { total: 0, currency, allocations: [], reason: 'no cash paid' };
  if (unclassified.length > 0) {
    return {
      total: 0, currency, allocations: [],
      reason: 'held — an invoice line could not be read as subscription service; a person decides what it was',
      hold: { reason: 'unclassified-invoice-line', lines: unclassified },
    };
  }

  /**
   * DELIVERED VALUE, EVERY SERVICE LINE, WHATEVER ITS SIGN (F02, the defect this fixes).
   *
   * The old version skipped negative lines with the comment "credits: value RETURNED, not delivered". That is true of
   * the CASH a credit settled, and false of the SERVICE it reverses: when an upgrade credits back the unserved half of
   * the old plan, that half is no longer delivered, yet the old positive line went on counting it as served. Measured
   * on the recorded matrix: 28 days at $10, upgraded to $20 on day 14, cancelled on day 21 — $5 was owed and $2.50 was
   * returned (`process/review-logs/2026-09-08-billing-corrections/baseline-f02-matrix.log`).
   *
   * EXACT RATIONAL ARITHMETIC, FLOORED ONCE. Each line's served fraction is a ratio, and flooring per line then summing
   * loses a cent per line in a direction nobody chose. The common denominator is carried in BigInt and the single net
   * figure is floored at the end — the same arithmetic the recorded matrix was verified with.
   */
  let numerator = 0n;
  let denominator = 1n;
  for (const inv of paid) {
    for (const line of inv.lines) {
      const total = BigInt(line.periodEnd.getTime() - line.periodStart.getTime());
      if (total <= 0n) continue; // a zero-length period delivers nothing and cannot be prorated
      const elapsedMs = Math.max(0, Math.min(Number(total), now.getTime() - line.periodStart.getTime()));
      numerator = numerator * total + BigInt(line.amount) * BigInt(elapsedMs) * denominator;
      denominator *= total;
      const factor = gcd(numerator, denominator);
      numerator /= factor;
      denominator /= factor;
    }
  }
  /**
   * WITHHOLD (owner decision D7, 2026-09-19): money this history moved into the customer's credit balance was returned
   * to them as credit, so it is not paid again as cash (see `balanceMovement` for exactly what is and is not counted). Subtracted from the cash basis rather than from the service
   * value, because that is what it is — a return of cash, made as credit.
   */
  const creditReturned = Math.max(0, invoices.reduce((sum, i) => sum + (i.balanceMovement ?? 0), 0));
  const owedScaled = BigInt(cash - creditReturned) * denominator - numerator;
  const valueOwed = Number(owedScaled <= 0n ? 0n : owedScaled / denominator);
  if (valueOwed <= 0) {
    return {
      total: 0, currency, allocations: [],
      reason: creditReturned > 0 ? 'the unused value was already returned as account credit' : 'period value fully delivered',
    };
  }

  /**
   * D1 = BYTYPE-HOLD. Only now, when something IS owed, do earlier refunds matter — they can only reduce it, so
   * holding a refund that is zero anyway would make a person decide nothing.
   *
   * Per PaymentIntent ONCE: the same payment can fund several invoices, and its refunds must not be counted twice.
   */
  const priorByPi = new Map<string, Array<{ amount: number; kind: PriorRefundKind; refundId?: string }>>();
  for (const inv of invoices) for (const p of inv.payments) if (!priorByPi.has(p.paymentIntent)) priorByPi.set(p.paymentIntent, p.priorRefunds ?? []);
  const prior = [...priorByPi.values()].flat().filter((r) => Number.isFinite(r.amount) && r.amount > 0).map(r => ({ ...r }));
  if (opts.decisions) {
    const unknown = prior.filter(r => r.kind === 'unlabelled');
    const choices = new Map(opts.decisions.map(d => [d.refundId, d.treatAs]));
    if (choices.size !== opts.decisions.length || choices.size !== unknown.length
      || unknown.some(r => !r.refundId || !choices.has(r.refundId))
      || opts.decisions.some(d => !['service', 'goodwill'].includes(d.treatAs))) throw new Error('refund choices do not match the current unlabelled sources');
    for (const r of unknown) r.kind = choices.get(r.refundId!)!;
  }
  const sum = (kind: PriorRefundKind) => prior.filter((r) => r.kind === kind).reduce((a, r) => a + r.amount, 0);
  const service = sum('service');
  const unlabelled = sum('unlabelled');
  const unlabelledCount = prior.filter((r) => r.kind === 'unlabelled').length;
  const owedIf = (unlabelledAsService: boolean) => Math.max(0, valueOwed - service - (unlabelledAsService ? unlabelled : 0));
  if (unlabelledCount > 0 && !opts.unlabelledTreatment) {
    /**
     * The two amounts a person chooses between are what would ACTUALLY be paid — through the same per-payment cap as
     * the real plan (refund review 2026-09-22, M8). Offering the uncapped entitlement showed "refund 5,000" on a button
     * that then paid 1,000, because an earlier refund had already used most of the payment.
     */
    return {
      total: 0, currency, allocations: [],
      reason: 'held — an earlier refund has no service/goodwill label; a person decides whether it is subtracted',
      hold: {
        reason: 'unlabelled-prior-refund', unlabelledAmount: unlabelled, unlabelledCount,
        ifService: allocateRefund(invoices, owedIf(true)).allocated,
        ifGoodwill: allocateRefund(invoices, owedIf(false)).allocated,
      },
    };
  }
  const deducted = service + (opts.unlabelledTreatment === 'service' ? unlabelled : 0);
  const total = owedIf(opts.unlabelledTreatment === 'service');
  const deduction = deducted > 0 ? { deductedServiceRefunds: deducted } : {};
  if (total <= 0) return { total: 0, currency, allocations: [], reason: 'earlier service refunds already returned the unused time', ...deduction };
  const { allocations, allocated } = allocateRefund(invoices, total);
  const remaining = total - allocated;
  if (remaining > 0) {
    // prior refunds (or missing payments) shrank what is actually recoverable — report the TRUE total, flagged
    return { total: allocated, currency, allocations, reason: 'allocation capped by refundable balance on funding payments', ...deduction };
  }
  return { total, currency, allocations, ...deduction };
}

/**
 * Spread `total` over the payments that funded the invoices, newest first, capped by what is STILL refundable on each.
 *
 * Pooled PER PaymentIntent (codex: the same PI may fund several invoices — never allocate it twice), capped by its
 * charge minus refunds already live on it, any origin. ONE function for the real plan and for the amounts a held
 * refund offers, so the two cannot disagree about what a payment can still return.
 */
function allocateRefund(invoices: RefundableInvoice[], total: number): { allocations: RefundPlan['allocations']; allocated: number } {
  const pool = new Map<string, { available: number; newestCreated: number; invoiceId: string }>();
  for (const inv of [...invoices].sort((a, b) => b.created - a.created)) {
    for (const p of inv.payments) {
      const cur = pool.get(p.paymentIntent);
      const contributed = Math.max(0, p.amount);
      if (cur) cur.available += contributed;
      else pool.set(p.paymentIntent, { available: contributed - Math.max(0, p.alreadyRefunded ?? 0), newestCreated: inv.created, invoiceId: inv.id });
    }
  }
  const allocations: RefundPlan['allocations'] = [];
  let remaining = total;
  for (const [pi, entry] of [...pool.entries()].sort((a, b) => b[1].newestCreated - a[1].newestCreated)) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Math.max(0, Math.floor(entry.available)));
    if (take > 0) {
      allocations.push({ paymentIntent: pi, amount: take, invoiceId: entry.invoiceId });
      remaining -= take;
    }
  }
  return { allocations, allocated: total - remaining };
}