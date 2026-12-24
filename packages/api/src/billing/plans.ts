/**
 * The plan catalog + entitlements (PURE domain logic, §3.6 — no I/O). The ORG is the billing subject; its plan
 * tier resolves to an Entitlement that gates server-create/adopt and user-invite everywhere (UI, API, worker).
 * Confirmed GATE-A (docs/DOMAIN-BILLING.md): Free 1 / Standard 2–5 / Professional 6–10 / Enterprise 11+.
 */

export type PlanTier = 'free' | 'standard' | 'professional' | 'enterprise';
export const PLAN_TIERS: readonly PlanTier[] = ['free', 'standard', 'professional', 'enterprise'] as const;

export interface PlanSpec {
  tier: PlanTier;
  label: string;
  maxServers: number; // ceiling on managed spot servers (Infinity = unlimited)
  maxUsers: number; // ceiling on org members (Infinity = unlimited)
  paid: boolean; // requires a Stripe subscription
}

/** Single source of truth for tier limits — the non-overlapping bands from the domain doc. */
export const PLAN_CATALOG: Record<PlanTier, PlanSpec> = {
  free: { tier: 'free', label: 'Free', maxServers: 1, maxUsers: 2, paid: false },
  standard: { tier: 'standard', label: 'Standard', maxServers: 5, maxUsers: 10, paid: true },
  professional: { tier: 'professional', label: 'Professional', maxServers: 10, maxUsers: 25, paid: true },
  enterprise: { tier: 'enterprise', label: 'Enterprise', maxServers: Infinity, maxUsers: Infinity, paid: true },
};

export interface Entitlement {
  maxServers: number;
  maxUsers: number;
}

export function isPlanTier(value: unknown): value is PlanTier {
  return typeof value === 'string' && (PLAN_TIERS as readonly string[]).includes(value);
}

/** Normalize a usage count to a non-negative integer (negative/NaN/∞-garbage → 0). Shared by every gate. */
function normCount(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * The entitlement for a tier. LENIENT + fail-closed: an unknown/blank tier resolves to the most restrictive
 * (Free). Use this only where a missing tier SHOULD mean Free (e.g. an org with no subscription yet). Do NOT
 * feed it the result of a DB/Stripe read that may have FAILED — a transient read error collapsed to undefined
 * would silently mask a PAID org as Free and wrongly block it. For a value that came from a successful read,
 * use requireEntitlement (which throws on a corrupt stored value instead of silently downgrading).
 */
export function entitlementFor(tier: PlanTier | string | null | undefined): Entitlement {
  const spec = isPlanTier(tier) ? PLAN_CATALOG[tier] : PLAN_CATALOG.free;
  return { maxServers: spec.maxServers, maxUsers: spec.maxUsers };
}

/**
 * STRICT entitlement: the org's plan was read successfully, so the value MUST be a known tier. A corrupt stored
 * tier throws loudly (caught + alerted) rather than silently masking a paid org as Free. The resolver layer is
 * responsible for the read itself: a read FAILURE must surface as an error/503 (no side effect), never be
 * collapsed to undefined and passed here or to entitlementFor (codex).
 */
export function requireEntitlement(tier: PlanTier): Entitlement {
  if (!isPlanTier(tier)) throw new Error(`corrupt plan tier: ${JSON.stringify(tier)}`);
  const spec = PLAN_CATALOG[tier];
  return { maxServers: spec.maxServers, maxUsers: spec.maxUsers };
}

export type LimitKind = 'servers' | 'users';
export interface LimitCheck {
  allowed: boolean;
  limit: number;
  current: number;
  remaining: number; // Infinity when unlimited
}

/**
 * Can the org add `count` more of `kind` given it currently has `current`? Pure, fail-closed. Used identically
 * by the create/adopt/invite gates and the UI (so the button and the API agree). A negative/NaN current is
 * treated as 0-or-worse defensively.
 */
export function checkLimit(tier: PlanTier | string | null | undefined, kind: LimitKind, current: number, count = 1): LimitCheck {
  const ent = entitlementFor(tier);
  const limit = kind === 'servers' ? ent.maxServers : ent.maxUsers;
  const cur = normCount(current);
  const want = Math.max(1, normCount(count));
  const allowed = cur + want <= limit;
  return { allowed, limit, current: cur, remaining: limit === Infinity ? Infinity : Math.max(0, limit - cur) };
}

/**
 * The smallest tier that fits `servers` AND `users`, or null if nothing fits (≥ Enterprise always fits). Drives
 * "you need to upgrade to X" prompts and blocks a downgrade below what the org already uses.
 */
export function smallestTierFor(servers: number, users: number): PlanTier | null {
  const s = normCount(servers);
  const u = normCount(users);
  for (const tier of PLAN_TIERS) {
    const ent = entitlementFor(tier);
    if (s <= ent.maxServers && u <= ent.maxUsers) return tier;
  }
  return null;
}

/** A downgrade is allowed only if the org's CURRENT usage already fits the target tier (never orphan resources). */
export function canDowngradeTo(target: PlanTier, currentServers: number, currentUsers: number): boolean {
  const ent = entitlementFor(target);
  return normCount(currentServers) <= ent.maxServers && normCount(currentUsers) <= ent.maxUsers;
}
