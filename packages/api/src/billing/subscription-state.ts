/**
 * Subscription status → EFFECTIVE access (PURE, §3.6 — the DOMAIN-BILLING.md §4a table as code). Given a root
 * org's subscription and the current time, decide the entitlement AND whether the org may GROW (create/adopt/
 * invite). Billing state NEVER powers/deletes servers — it only changes entitlements + the ability to add.
 * Pure + time-injected so it is trivially testable.
 */
import { Entitlement, PlanTier, entitlementFor, requireEntitlement } from './plans';

// Stripe's subscription statuses we map (others like 'unpaid'/'paused' fold to past_due-readonly via default).
export type SubStatus = 'active' | 'trialing' | 'past_due' | 'canceled' | 'incomplete';

export interface SubscriptionState {
  planTier: PlanTier;
  status: SubStatus;
  currentPeriodEnd?: Date | null;
  endedAt?: Date | null; // Stripe's ACTUAL end instant (immediate cancels end before period end)
  pendingDowngradeTier?: PlanTier | null;
}

export interface EffectiveAccess {
  entitlement: Entitlement;
  canGrow: boolean; // may create/adopt/clone/invite (subject to the entitlement cap)
  reason: string; // diagnosability — why this access (§3.7)
}

const FREE: () => Entitlement = () => entitlementFor('free');
const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);

/**
 * @param sub the root org's subscription, or null for a Free org with no Stripe object
 * @param now injected current time
 * @param graceDays past_due grace window after currentPeriodEnd before read-only (default 3)
 */
export function effectiveAccess(sub: SubscriptionState | null | undefined, now: Date, graceDays = 3): EffectiveAccess {
  if (!sub) return { entitlement: FREE(), canGrow: true, reason: 'free-no-subscription' };
  switch (sub.status) {
    case 'active':
    case 'trialing':
      // requireEntitlement throws on a corrupt stored tier (caught + alerted upstream — never silent-Free)
      return { entitlement: requireEntitlement(sub.planTier), canGrow: true, reason: sub.status };
    case 'incomplete':
      // never confirmed payment → Free cap only
      return { entitlement: FREE(), canGrow: true, reason: 'incomplete-never-confirmed' };
    case 'past_due': {
      // no period end → no grace window → immediate read-only; otherwise grace runs graceDays past period end
      const graceEnd = sub.currentPeriodEnd ? addDays(sub.currentPeriodEnd, graceDays) : null;
      const inGrace = graceEnd !== null && now <= graceEnd; // keep the paid cap during grace, then read-only
      return { entitlement: requireEntitlement(sub.planTier), canGrow: inGrace, reason: inGrace ? 'past_due-grace' : 'past_due-readonly' };
    }
    case 'canceled': {
      // ended_at is Stripe's ACTUAL end: an IMMEDIATE (admin force-)cancel ends now → Free now (owner rule
      // 2026-07-19); a scheduled death carries ended_at == period end, so the customer flow is unchanged.
      const ended = (sub.endedAt != null && now >= sub.endedAt) || !sub.currentPeriodEnd || now >= sub.currentPeriodEnd;
      return ended
        ? { entitlement: FREE(), canGrow: true, reason: 'canceled-reverted-free' }
        : { entitlement: requireEntitlement(sub.planTier), canGrow: true, reason: 'canceled-until-period-end' };
    }
    default:
      // unknown/unhandled Stripe status → fail closed to read-only Free (never silently grant)
      return { entitlement: FREE(), canGrow: false, reason: `unknown-status:${String((sub as SubscriptionState).status)}` };
  }
}
