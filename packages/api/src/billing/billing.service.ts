import { randomUUID } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { Document } from 'mongodb';
import { MongoService } from '../mongo/mongo.service';
import type { OrgDoc } from '../org/org.service';
import { PlanTier } from './plans';
import { effectiveAccess, type EffectiveAccess, type SubStatus, type SubscriptionState } from './subscription-state';

/** The root org's subscription (registry collection, keyed by rootOrgId). Free orgs have no doc. */
export interface SubscriptionDoc extends Document {
  _id: string; // rootOrgId — the billing subject
  planTier: PlanTier;
  status: SubStatus;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  currentPeriodEnd?: Date | null;
  /** Stripe's own period START. Preferred over deriving it from the end (finding 9); null when the event had none. */
  currentPeriodStart?: Date | null;
  endedAt?: Date | null; // Stripe's actual end instant (immediate cancels end NOW — §4a refinement)
  pendingDowngradeTier?: PlanTier | null;
  billingInterval?: 'month' | 'year' | null; // derived from the subscription's price (platform reporting)
  lastStripeEventTs?: Date | null; // freshness guard against out-of-order webhook delivery (codex)
  needsReconcile?: boolean; // a same-second/ambiguous webhook burst happened — resolve from Stripe truth (codex R3)
  updatedAt: Date;
}

export interface StripeSubscriptionUpdate {
  planTier: PlanTier;
  status: SubStatus;
  billingInterval?: 'month' | 'year' | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  currentPeriodEnd?: Date | null;
  /** Stripe's own period START. Preferred over deriving it from the end (finding 9); null when the event had none. */
  currentPeriodStart?: Date | null;
  endedAt?: Date | null; // Stripe's actual end instant (immediate cancels end NOW — §4a refinement)
  pendingDowngradeTier?: PlanTier | null;
  /** Stripe's cancel_at_period_end: true/false as told by the event; null = event carried no signal. */
  cancelAtPeriodEnd?: boolean | null;
}

const MAX_ORG_DEPTH = 64; // cycle/abuse guard while walking parentId to the root

/**
 * Resolves an org's EFFECTIVE billing access (DOMAIN-BILLING.md §2a): the billing subject is the ROOT org, so
 * any org's entitlement comes from its root's subscription. The Stripe webhook is the only writer of `status`/
 * `planTier` (§4b). Read failures must surface as errors (never a silent Free downgrade) — this service throws
 * rather than defaulting on a failed read.
 */
@Injectable()
export class BillingService {
  constructor(private readonly mongo: MongoService) {}

  private subs() {
    return this.mongo.registryCollection<SubscriptionDoc>('subscriptions');
  }
  private orgs() {
    return this.mongo.registryCollection<OrgDoc>('orgs');
  }
  private events() {
    return this.mongo.registryCollection<{ _id: string; rootOrgId: string; processedAt: Date }>('stripe_events');
  }

  /**
   * Walk parentId to the billing root (the ancestor with parentId === null). Throws on a missing org or a cycle.
   * Correctness-sound (bounded + throws). PERF (codex, optional): if gates call this hot, denormalize `rootOrgId`
   * onto the org doc at create or add request-scope caching — a tradeoff, not required now.
   */
  async billingRootId(orgId: string): Promise<string> {
    let current = orgId;
    for (let i = 0; i < MAX_ORG_DEPTH; i++) {
      const org = await this.orgs().findOne({ _id: current });
      if (!org) throw new Error(`org not found while resolving billing root: ${current}`);
      if (!org.parentId) return org._id; // a root org is its own billing subject
      current = org.parentId;
    }
    throw new Error(`org hierarchy too deep or cyclic resolving billing root from ${orgId}`);
  }

  async getSubscription(rootOrgId: string): Promise<SubscriptionDoc | null> {
    return this.subs().findOne({ _id: rootOrgId });
  }

  /** The effective access for ANY org in a subtree — resolves the root, reads its subscription, applies §4a. */
  async resolveAccess(orgId: string, now: Date = new Date()): Promise<EffectiveAccess> {
    const rootId = await this.billingRootId(orgId);
    const sub = await this.getSubscription(rootId);
    return effectiveAccess(sub as SubscriptionState | null, now);
  }

  /**
   * Apply a verified Stripe webhook's subscription state to the root (the ONLY entitlement writer). The caller
   * has verified the signature; `eventId`/`eventTs` are the Stripe event's id + created time.
   * - **Root-org validated (codex):** a signed event for a non-existent / non-root org is skipped (no orphan sub).
   * - **Event-id idempotency (codex):** an atomic insert into a unique `stripe_events` ledger dedupes exact
   *   replays + concurrent same-second deliveries (Stripe timestamps are seconds; eventTs alone can't dedupe those).
   * - **Out-of-order safe:** a stale event (eventTs ≤ the last applied) is SKIPPED.
   * - **No stale field retention:** `replaceOne` with a fully-normalized doc (every nullable field explicit).
   */
  async applyStripeSubscription(rootOrgId: string, update: StripeSubscriptionUpdate, eventId: string, eventTs: Date, now: Date = new Date()): Promise<{ applied: boolean; reason?: string; equalTs?: boolean }> {
    const org = await this.orgs().findOne({ _id: rootOrgId });
    if (!org) return { applied: false, reason: 'unknown-org' };
    if (org.parentId) return { applied: false, reason: 'not-a-root-org' }; // billing subject is the ROOT only
    // Dedupe CHECK up front (cheap short-circuit) — but the ledger is only WRITTEN after a successful state
    // write (codex R2-F5: recording first + a transient write failure would poison Stripe's retry into a
    // "duplicate"). A rare concurrent double-apply of the SAME event is harmless: identical doc, atomic filter.
    if (await this.events().findOne({ _id: eventId })) return { applied: false, reason: 'duplicate-event' };
    const existing = await this.subs().findOne({ _id: rootOrgId });
    const baseDoc: SubscriptionDoc = {
      _id: rootOrgId,
      planTier: update.planTier,
      status: update.status,
      stripeCustomerId: update.stripeCustomerId ?? null,
      stripeSubscriptionId: update.stripeSubscriptionId ?? null,
      currentPeriodEnd: update.currentPeriodEnd ?? null,
      currentPeriodStart: update.currentPeriodStart ?? null,
      // preserve endedAt only for the SAME Stripe subscription — a NEW sub (re-subscribe) must not inherit
      // the old one's end instant (latent dirt that could prematurely Free a later cancel — codex)
      endedAt: update.endedAt ?? (existing?.stripeSubscriptionId === (update.stripeSubscriptionId ?? null) ? (existing?.endedAt ?? null) : null),
      pendingDowngradeTier: resolvePendingDowngrade(existing?.pendingDowngradeTier ?? null, update),
      billingInterval: update.billingInterval ?? existing?.billingInterval ?? null,
      lastStripeEventTs: eventTs,
      needsReconcile: existing?.needsReconcile ?? false, // persists until a reconcile SUCCEEDS (codex R3)
      updatedAt: now,
    };
    const finish = async (equalTs: boolean) => {
      try {
        await this.events().insertOne({ _id: eventId, rootOrgId, processedAt: now });
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err; // duplicate ledger row after apply is fine
      }
      this.checkoutReservations().deleteOne({ _id: rootOrgId }).catch(() => {}); // best-effort: the sub arrived, free the slot
      return { applied: true, equalTs };
    };
    // TWO-STEP ATOMIC WRITE (codex R4): equal-second detection must live IN the write, not in a pre-read —
    // two concurrent same-second events both reading the OLD timestamp would otherwise each apply cleanly
    // and neither would flag the ambiguity.
    // Step 1 — STRICTLY newer: a clean apply (out-of-order is impossible for a strictly newer event).
    try {
      const strict = await this.subs().replaceOne(
        { _id: rootOrgId, $or: [{ lastStripeEventTs: null }, { lastStripeEventTs: { $exists: false } }, { lastStripeEventTs: { $lt: eventTs } }] } as never,
        baseDoc,
        { upsert: true },
      );
      if (strict.matchedCount > 0 || strict.upsertedCount > 0) return finish(false);
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err; // upsert raced a concurrent writer -> try equality
    }
    // Step 2 — EQUAL second: apply (arrival order is unknowable) AND set needsReconcile ATOMICALLY, so the
    // burst is guaranteed to be resolved from Stripe truth afterwards. This filter can only match after a
    // same-second event already landed — exactly the ambiguous case.
    const equal = await this.subs().replaceOne(
      { _id: rootOrgId, lastStripeEventTs: eventTs } as never,
      { ...baseDoc, needsReconcile: true },
    );
    if (equal.matchedCount > 0) return finish(true);
    // Neither matched -> a strictly NEWER doc exists: this event is stale. Flag reconciliation (persisted).
    await this.subs().updateOne({ _id: rootOrgId } as never, { $set: { needsReconcile: true } });
    return { applied: false, reason: 'stale-event', equalTs: false };
  }

  /**
   * Write Stripe's CURRENT retrieved truth (reconciliation after an ambiguous webhook burst). CAS-guarded
   * on the CALLER-captured baseline (read BEFORE the Stripe retrieve, codex R4): a webhook landing between
   * capture and this write invalidates the reconcile — the newer webhook wins and the flag persists.
   */
  async applyReconciled(rootOrgId: string, update: StripeSubscriptionUpdate, expectedTs: Date | null, now: Date = new Date()): Promise<{ applied: boolean }> {
    const existing = await this.subs().findOne({ _id: rootOrgId });
    const doc: SubscriptionDoc = {
      _id: rootOrgId,
      planTier: update.planTier,
      status: update.status,
      stripeCustomerId: update.stripeCustomerId ?? null,
      stripeSubscriptionId: update.stripeSubscriptionId ?? null,
      currentPeriodEnd: update.currentPeriodEnd ?? null,
      currentPeriodStart: update.currentPeriodStart ?? null,
      // preserve endedAt only for the SAME Stripe subscription — a NEW sub (re-subscribe) must not inherit
      // the old one's end instant (latent dirt that could prematurely Free a later cancel — codex)
      endedAt: update.endedAt ?? (existing?.stripeSubscriptionId === (update.stripeSubscriptionId ?? null) ? (existing?.endedAt ?? null) : null),
      pendingDowngradeTier: resolvePendingDowngrade(existing?.pendingDowngradeTier ?? null, update),
      billingInterval: update.billingInterval ?? existing?.billingInterval ?? null,
      lastStripeEventTs: now,
      needsReconcile: false,
      updatedAt: now,
    };
    const res = await this.subs().replaceOne(
      { _id: rootOrgId, lastStripeEventTs: expectedTs } as never,
      doc,
      { upsert: false },
    );
    return { applied: res.matchedCount > 0 };
  }

  private checkoutReservations() {
    return this.mongo.registryCollection<{ _id: string; reservedAt: Date; token: string; sessionId?: string | null; intent?: { tier: string; interval: string; key: string } | null }>('checkout_reservations');
  }

  /**
   * Per-root single-flight guard for Checkout (codex): two tabs/requests racing before any webhook lands
   * would EACH create a valid Checkout Session → two Stripe subscriptions. The unique-_id insert is atomic;
   * a fresh reservation (< 10 min) → ConflictException; a stale one is taken over atomically.
   */
  async reserveCheckout(rootOrgId: string, now: Date = new Date()): Promise<{ token: string; supersededSessionId: string | null; supersededIntent: { tier: string; interval: string; key: string } | null }> {
    const token = randomUUID(); // ownership: only the holder may release/attach (codex R2 — an old request must not delete a new one's slot)
    try {
      await this.checkoutReservations().insertOne({ _id: rootOrgId, reservedAt: now, token, sessionId: null, intent: null });
      return { token, supersededSessionId: null, supersededIntent: null };
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
    // TAKEOVER ALWAYS (owner UX report 2026-07-19: an abandoned checkout must not lock the org out for 10min).
    // Safety is preserved WITHOUT any wait: the atomically superseded reservation hands back its sessionId and
    // the caller NEUTRALIZES it at Stripe (expire; a COMPLETED one 409s) — so at most ONE completable session
    // ever exists, which is the invariant the old stale-window was protecting.
    // bounded loop (codex): takeover ↔ reinsert can each lose a race to a third writer — retry the pair
    for (let attempt = 0; attempt < 3; attempt++) {
      // ATOMIC takeover that PRESERVES the superseded session reference on the doc itself (codex R3): only
      // ownership fields change — sessionId stays until the new owner neutralizes it and attaches its own,
      // so a crash at ANY point leaves a durable pointer for the next attempt to retry the expiry.
      const taken = await this.checkoutReservations().findOneAndUpdate(
        { _id: rootOrgId } as never,
        { $set: { reservedAt: now, token } },
      );
      if (taken) {
        const t = taken as { sessionId?: string | null; intent?: { tier: string; interval: string; key: string } | null };
        // sessionId beats intent: an attached id is the strongest pointer; the intent covers the
        // created-but-not-yet-attached crash window (codex R4 — replayable via the idempotency key)
        return { token, supersededSessionId: t.sessionId ?? null, supersededIntent: t.sessionId ? null : (t.intent ?? null) };
      }
      try {
        // the doc vanished between conflict and takeover (webhook cleared it) — claim the free slot
        await this.checkoutReservations().insertOne({ _id: rootOrgId, reservedAt: now, token, sessionId: null, intent: null });
        return { token, supersededSessionId: null, supersededIntent: null };
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err; // a third writer won the insert — loop takes THEIRS over
      }
    }
    throw new ServiceUnavailableException('checkout reservation contention — please retry'); // 3 lost races: explicit 503, never a masked 500
  }

  /** Record the checkout INTENT (tier/interval + Stripe idempotency key) BEFORE creating the session —
   *  the durable pointer for the created-but-unattached crash window (holder-only, codex R4). */
  async recordCheckoutIntent(rootOrgId: string, token: string, intent: { tier: string; interval: string; key: string }): Promise<boolean> {
    const res = await this.checkoutReservations().updateOne({ _id: rootOrgId, token } as never, { $set: { intent } });
    return res.matchedCount > 0;
  }

  /**
   * Record the created session on the reservation (holder-only). Returns FALSE when the token no longer owns
   * the reservation (a stale takeover superseded this request mid-flight) — the caller must then neutralize
   * the session it just created and abort instead of handing out a second completable checkout (codex R4).
   */
  async attachCheckoutSession(rootOrgId: string, token: string, sessionId: string): Promise<boolean> {
    const res = await this.checkoutReservations().updateOne({ _id: rootOrgId, token } as never, { $set: { sessionId } });
    return res.matchedCount > 0;
  }

  /** Free the reservation when a started Checkout fails/aborts server-side — HOLDER-ONLY (token-matched). */
  async releaseCheckoutReservation(rootOrgId: string, token: string): Promise<void> {
    await this.checkoutReservations().deleteOne({ _id: rootOrgId, token } as never);
  }

  /**
   * Record (or clear, tier=null) a SCHEDULED downgrade marker (§4b) after Stripe accepted the schedule/cancel.
   * Touches ONLY the marker — planTier/status stay webhook-written (the single-entitlement-writer rule).
   */
  async recordPendingDowngrade(rootOrgId: string, tier: PlanTier | null, now: Date = new Date()): Promise<void> {
    await this.subs().updateOne({ _id: rootOrgId } as never, { $set: { pendingDowngradeTier: tier, updatedAt: now } });
  }

  /**
   * Record the period an upgrade JUST applied, without waiting for the webhook (cross-model review, 2026-09-25,
   * finding 1).
   *
   * The period rule (D16) reads `billingInterval` from this mirror, and the mirror was only ever written by the
   * webhook. So between a month→year upgrade and that webhook arriving, the mirror still said `month` — and a
   * second upgrade in that window, with no explicit interval, resolved to `month` and moved a customer who had
   * just paid for a year onto monthly billing. That is precisely the outcome D16 exists to make impossible,
   * reached around the rule rather than through it.
   *
   * This is not a guess about Stripe's state: it is the interval of the price we just successfully told Stripe to
   * apply. The webhook still arrives and still wins — it carries the whole subscription; this only closes the gap.
   * The same hazard is already handled one method over, where `effectiveAt` is taken from Stripe truth rather than
   * from the mirror; this is that fix applied to the sibling it had not reached.
   */
  async recordBillingInterval(rootOrgId: string, interval: 'month' | 'year', now: Date = new Date()): Promise<void> {
    /**
     * THE INTERVAL AND THE PERIOD DATES ARE ONE FACT, so this writes them as one (round-2 review, 2026-09-25).
     *
     * The first version of this method set `billingInterval` alone, and the reviewer reproduced the regression that
     * follows from it: the record then held `year` beside the OLD MONTHLY `currentPeriodEnd`, and the refund window
     * — measured as end-minus-one-interval where Stripe gave us no start — derived a start a YEAR before an end a
     * month away. 340 days "elapsed", and a customer inside their window was refused. Writing half of a coupled
     * fact produced a state that cannot exist at Stripe, which is worse than the staleness it was fixing.
     *
     * SO THE MARKER MOVES, AND THE SHARED DATES DO NOT. My first repair for that regression cleared
     * `currentPeriodEnd` and `currentPeriodStart`, and a §1.4 consumer sweep — which is what the field deserved and
     * what I had not done — showed it was worse than the bug: `subscription-state.ts` reads a MISSING period end as
     * "no grace window" for a `past_due` subscription and as "already ended" for a `canceled` one. The likeliest
     * path is the upgrade's own proration invoice failing, which is exactly `past_due`, so the customer would have
     * been put read-only instead of given their grace days. The UI's renewal date goes too.
     *
     * The staleness only ever concerned ONE reader — the refund window, which derives a start from the end — so it
     * is handled at that call site, where `needsReconcile` makes the derivation refuse rather than guess. A record
     * saying "I am not sure" is the fix; deleting the parts other people depend on is not.
     *
     * What is also deliberately NOT done: advancing `lastStripeEventTs`. That stamp belongs to real Stripe events,
     * and moving it here would suppress the very event we are waiting for.
     */
    await this.subs().updateOne({ _id: rootOrgId } as never, {
      $set: { billingInterval: interval, needsReconcile: true, updatedAt: now },
    });
  }
}

/**
 * PURE §4b marker resolution for a webhook update — keeps the scheduled-downgrade marker truthful across
 * events that don't know about it:
 * - Stripe says cancel_at_period_end=true → the pending target IS Free (overrides a paid schedule marker).
 * - cancel_at_period_end=false clears a pending FREE marker (an un-cancel) but PRESERVES a paid one (schedule
 *   events keep cancel_at_period_end=false).
 * - The update landing ON the pending tier (the schedule phase applied) or a terminal status clears it.
 */
export function resolvePendingDowngrade(existing: PlanTier | null, update: StripeSubscriptionUpdate): PlanTier | null {
  let pending: PlanTier | null = update.pendingDowngradeTier !== undefined ? update.pendingDowngradeTier : existing;
  if (update.cancelAtPeriodEnd === true) pending = 'free';
  else if (update.cancelAtPeriodEnd === false && pending === 'free') pending = null;
  if (pending !== null && update.planTier === pending) pending = null; // the scheduled phase has applied
  if (update.status === 'canceled' || update.status === 'incomplete') pending = null; // sub is gone/never-confirmed
  return pending;
}
