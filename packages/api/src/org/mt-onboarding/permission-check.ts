/**
 * PURE domain (§3.6) — the permission-check CLASSIFIER + golden-digest compare (design §4.5, §5 A5). No I/O.
 *
 * TWO orthogonal checks, because a presence-probe CANNOT prove absence (codex HIGH-4):
 *   - SUFFICIENCY: a dry probe (AWS DryRun=true + Describe; Azure checkAccess; GCP testIamPermissions — all the
 *     LIVE side is GATE-D, mocked here) confirms every least-priv action the tier needs is PRESENT, else
 *     `insufficient` + the precise `missing:[…]`.
 *   - CONFORMANCE (no excess): provable ONLY by INSPECTING the actual granted policy document and comparing to the
 *     pinned golden set — any action OUTSIDE the golden set ⇒ `excessive` + `excess:[…]`. Where the cloud will not
 *     expose the effective policy, we DOWNGRADE to `conformance-unverifiable` (NOT a false `ok`).
 *   - `unavailable`: a transient probe error (throttled/network) — distinguished from `insufficient` so a transient
 *     failure is NEVER collapsed into "no permission" (DOMAIN §4 anti-collapse, applied to onboarding).
 *
 * The classifier is fed by a narrow `ProbeResult` the cloud seam produces (mocked in tests; live = GATE-D).
 */
import type { OnboardingProvider, OnboardingTier, PermissionCheckResultV1 } from '../../../../contracts/src/m7-onboarding';
import { expectedActions, isForbiddenAction } from './role-catalog';

/**
 * The narrow result a (mocked) cloud probe returns to the classifier.
 *  - `transientError` true  → the probe could not run (throttled/network) → `unavailable` (retry; prior state kept).
 *  - `presentActions`       → the actions the dry probe CONFIRMED are present (the sufficiency evidence).
 *  - `grantedPolicyActions` → the FULL effective policy's actions when readable (the conformance evidence); when
 *                             `null`, the cloud did not expose it → `conformance-unverifiable`, never a false `ok`.
 */
export interface ProbeResult {
  transientError: boolean;
  presentActions: string[];
  grantedPolicyActions: string[] | null;
}

/**
 * Classify a probe result for one (provider, tier) against the golden least-priv set. PURE — same inputs ⇒ same
 * `PermissionCheckResultV1`. Precedence: transient (unavailable) → insufficient → excessive →
 * conformance-unverifiable → ok.
 */
export function classifyPermissionCheck(
  provider: OnboardingProvider,
  tier: OnboardingTier,
  probe: ProbeResult,
): PermissionCheckResultV1 {
  // 1) Transient — NEVER collapsed into "no permission". The account keeps its prior state and is retried.
  if (probe.transientError) {
    return { status: 'unavailable', missing: [], excess: [] };
  }

  const expected = expectedActions(provider, tier);
  const present = new Set(probe.presentActions);

  // 2) Sufficiency — every least-priv action the tier needs must be CONFIRMED present.
  const missing = expected.filter((a) => !present.has(a));
  if (missing.length > 0) {
    return { status: 'insufficient', missing, excess: [] };
  }

  // 3) Conformance (no excess) — provable ONLY when the effective policy is readable.
  if (probe.grantedPolicyActions === null) {
    // sufficient, but we cannot prove absence-of-excess → NOT a false `ok` (codex HIGH-4)
    return { status: 'conformance-unverifiable', missing: [], excess: [] };
  }
  const golden = new Set(expected);
  // any granted action OUTSIDE the golden set is excess; a forbidden action is ALWAYS excess (even if golden drift).
  const excess = probe.grantedPolicyActions.filter((a) => !golden.has(a) || isForbiddenAction(a));
  if (excess.length > 0) {
    return { status: 'excessive', missing: [], excess: [...new Set(excess)] };
  }

  // 4) Sufficient AND conformant.
  return { status: 'ok', missing: [], excess: [] };
}

/** True iff the result lets the account be marked `verified` at the requested tier (ok only). Else needs-attention. */
export function isVerifiable(result: PermissionCheckResultV1): boolean {
  return result.status === 'ok';
}
