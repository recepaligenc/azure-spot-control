// Billing plan catalog (V1) — the WIRE-SAFE tier table shared by the web UI (upgrade prompts,
// the Change-plan picker) and the mock layer (entitlement parity). `null` = unlimited: JSON has
// no Infinity, and the real API's JSON serialization turns the domain's Infinity into null on
// the wire — so null IS the wire truth for the enterprise tier.
//
// The api package's domain PLAN_CATALOG (packages/api/src/billing/plans.ts) remains the
// ENFORCEMENT source; a kept parity spec there asserts these values never drift from it
// (§4.0 cross-artifact capability parity — a pricing claim the UI shows must match the
// entitlement that fulfills it).

export type PlanTierV1 = 'free' | 'standard' | 'professional' | 'enterprise';

export const PLAN_TIER_ORDER_V1: readonly PlanTierV1[] = ['free', 'standard', 'professional', 'enterprise'] as const;

export interface PlanSpecV1 {
  tier: PlanTierV1;
  label: string;
  maxServers: number | null; // null = unlimited
  maxUsers: number | null; // null = unlimited
  paid: boolean; // requires a subscription (checkout offers paid tiers only)
}

export const PLAN_CATALOG_V1: Record<PlanTierV1, PlanSpecV1> = {
  free: { tier: 'free', label: 'Free', maxServers: 1, maxUsers: 2, paid: false },
  standard: { tier: 'standard', label: 'Standard', maxServers: 5, maxUsers: 10, paid: true },
  professional: { tier: 'professional', label: 'Professional', maxServers: 10, maxUsers: 25, paid: true },
  enterprise: { tier: 'enterprise', label: 'Enterprise', maxServers: null, maxUsers: null, paid: true },
};

/** The smallest tier whose server ceiling fits `needed` boxes (mirrors the api's smallestTierFor for UI/mock use). */
export function smallestTierForServersV1(needed: number): PlanTierV1 | null {
  return PLAN_TIER_ORDER_V1.find((t) => {
    const ms = PLAN_CATALOG_V1[t].maxServers;
    return ms === null || needed <= ms;
  }) ?? null;
}
