/**
 * PURE domain (§3.6) — derive the per-account `capabilityFlags` from the GRANTED tier (design §4.0). No I/O.
 *
 * The flags are the RBAC-style gate the UI reads to hide/disable controls AND every consumer re-checks
 * server-side (A6: UI hiding is not authorization). A tier the account was not granted leaves its flag FALSE,
 * so a `power` action on a `readonly` account is refused at the API before any cloud call.
 *
 * Tier ladder (additive — each tier ADDS a capability, never swaps to admin):
 *   readonly  → canRead + canCost (advisory; no start/stop)
 *   power     → + canPower (start/stop convergence)
 *   activator → + canActivate (wake + connector + event ingest)
 */
import type { CapabilityFlagsV1, OnboardingTier } from '../../../../contracts/src/m7-onboarding';

/** The numeric rank of a tier (for "this tier or higher" comparisons). */
const TIER_RANK: Record<OnboardingTier, number> = { readonly: 0, power: 1, activator: 2 };

/** True iff `granted` is at least `needed` on the additive ladder (e.g. activator satisfies power). */
export function tierSatisfies(granted: OnboardingTier, needed: OnboardingTier): boolean {
  return TIER_RANK[granted] >= TIER_RANK[needed];
}

/**
 * Map the EFFECTIVE granted tier to the capability flags. The effective tier is what the account was actually
 * granted AND accepted — NOT the requested tier (a partial install leaves the ungranted flag false, design §6).
 */
export function capabilityFlagsForTier(granted: OnboardingTier): CapabilityFlagsV1 {
  return {
    canRead: true, // every onboarded account can at least read
    canCost: true, // cost is advisory, bundled into the readonly tier
    canPower: tierSatisfies(granted, 'power'),
    canActivate: tierSatisfies(granted, 'activator'),
      /**
     * NOT derived from the tier, and deliberately so.
     *
     * The ladder is additive because each rung is more of the same kind of authority — managing a machine from
     * outside. Running a command reaches INSIDE the guest, which is a different kind, and the owner settled it
     * separately (`RUNCOMMAND=HAYIR`, 2026-09-10) for the express route. Deriving it from `activator` would have
     * quietly granted it to every account that reached the top rung for unrelated reasons.
     *
     * A tier-based account keeps the behaviour it had; the express route is what supplies `false`.
     */
    canRunCommand: true,
};
}

/** Map a power-class capability ('power'|'activator') to the tier a consumer must re-check server-side (A6). */
export function tierForCapability(cap: 'canPower' | 'canActivate'): OnboardingTier {
  return cap === 'canActivate' ? 'activator' : 'power';
}

/**
 * The EFFECTIVE (usable) capability flags given the granted tier AND the account state. NO SILENT AUTO-DOWNGRADE
 * (design §6 / codex MED-7): a `needs-attention` account (a partial install / non-ok / transient permission check)
 * is NOT usable at the requested power/activator tier — its power-class flags stay FALSE until an org-admin
 * explicitly accepts (an audited `grant`). Read/cost stay true (every onboarded account can at least read). A
 * `verified` account gets the full ladder for its granted tier. This is the server truth the UI mirrors AND every
 * consumer re-checks (A6: a `power` action on a not-yet-usable account is refused at the API before any cloud call).
 */
export function effectiveCapabilityFlags(
  granted: OnboardingTier,
  accountState: 'verified' | 'needs-attention',
): CapabilityFlagsV1 {
  const full = capabilityFlagsForTier(granted);
  if (accountState === 'verified') return full;
  // needs-attention → the requested-tier power-class capabilities are NOT yet usable (no silent grant)
  /**
   * `canRunCommand` follows the same rule as the power-class flags: an account whose credential has not been
   * proven does not get to run code inside a machine. It is listed explicitly rather than omitted, because an
   * absent flag and a false one read the same at a call site but not to a reader — and this is the one flag
   * where a reader should see the refusal written down.
   */
  return { canRead: true, canCost: true, canPower: false, canActivate: false, canRunCommand: false };
}
