// Capability management (design/CAPABILITY-MANAGEMENT-DESIGN.md, GATE-B approved + codex-converged 5 rounds
// 2026-07-25). The per-account, admin-controlled OPTIONAL Azure capabilities and their derived, real-grant-driven
// status. Type-only; owned by neither api nor web/mock (§4.0 bidirectional isolation). Every shape is versioned
// (`v`) so an additive change is non-breaking.
//
// The model (see the design doc for the full rationale):
//   effective(capability) = intent(admin desire) ∧ grantState is usable (Azure reality) ∧ within the freshness age
// Declared first-use policy reuses the account markers; verification additionally requires current action,
// scope, credential-generation and expiry provenance. Existing optional checkAccess is read-only authorization
// evidence; no new provider permission or background probe is introduced by this contract.

import type { AzureCapabilityBundleKey } from './azure-permission-model';

/**
 * The OPTIONAL capabilities an org-admin may independently enable/disable per account. `observe` is the
 * non-toggleable floor (nothing renders without it) and `events` is install-time (not a standing account grant),
 * so neither appears here. `create` is the user-facing "Create box" capability — it implies `network` for grant +
 * detection (they are enabled/detected together; see the design §3).
 */
export type ToggleableCapabilityKey = 'power' | 'cost-billed' | 'monitoring' | 'create' | 'run-command' | 'governance';
export const TOGGLEABLE_CAPABILITIES: readonly ToggleableCapabilityKey[] = [
  'power',
  'cost-billed',
  'monitoring',
  'create',
  'run-command',
  // Its own capability, not folded into `power` or `create+network` (owner 2026-07-27; design §6b.1). Existing
  // accounts migrate to ON like the others (§7): intent alone is inert because `effective` also requires grant
  // evidence, while OFF would silently break `adopt` for every account already using it. (An earlier comment here
  // said OFF — it was written before the migration was checked against the code.)
  'governance',
] as const;

/** True iff `k` is a capability an admin may toggle (narrows an arbitrary bundle key). */
export function isToggleableCapability(k: string): k is ToggleableCapabilityKey {
  return (TOGGLEABLE_CAPABILITIES as readonly string[]).includes(k);
}

/**
 * The derived grant state for one capability, from the existing evidence markers (design §4). TOTAL — every
 * account/marker combination maps to exactly one state:
 *  - `granted`        every required action has fresh evidence at the current scope and credential generation.
 *  - `declared`       first-use is attemptable under existing declaration policy; evidence is partial, legacy or
 *                     operator-declared. Verification provenance distinguishes those cases; Azure gates real calls.
 *  - `partial`        create with some but not all pieces (e.g. scopeRg set, network declaration missing).
 *  - `denied`         a CONFIRMED live forbidden — fail-closed; recovered only via the audited one-shot retry.
 *  - `missing`        no evidence at all — the never-granted state.
 *  - `unknown`        retained evidence aged past CAP_EVIDENCE_MAX_AGE (a transient probe failure is `probeHealth`,
 *                     NOT this — the state is retained while within age).
 *  - `not-applicable` events (install-time) or a not-yet-implemented/other-provider capability.
 * effective = intent ∧ grantState ∈ {granted, declared} ∧ within age. Every other state fails closed.
 */
export type CapabilityGrantState =
  | 'granted'
  | 'declared'
  | 'partial'
  | 'denied'
  | 'missing'
  | 'unknown'
  | 'not-applicable';

/** Current health of the LATEST probe (distinct from the retained last-successful evidence — design §4/F4). */
export type CapabilityProbeHealth = 'ok' | 'failing' | 'unprobeable';

/** Non-secret, operation-scoped evidence. All dates are ISO strings in storage and on the wire. */
export interface CapabilityProofV1 {
  v: 1;
  source: 'authorization-check' | 'operation' | 'probe';
  actions: string[];
  scope: string;
  credentialGeneration: number | null;
  checkedAt: string;
  expiresAt: string;
  verdict: 'allowed' | 'denied';
}
export type CapabilityEvidenceMapV1 = Partial<Record<string, CapabilityProofV1>>;
export interface CapabilityVerificationV1 {
  complete: boolean;
  requiredActions: string[];
  verifiedActions: string[];
  scope: string | null;
  credentialGeneration: number | null;
  evidence: CapabilityProofV1[];
  basis: 'scoped-evidence' | 'legacy-unscoped' | 'declaration' | 'none';
  expiresAt: string | null;
}

/**
 * The unified per-account status of ONE capability. Powers the Permissions screen (intent toggle + state), the
 * sidebar capability gate (`navCapabilityState`), and the locked-feature guidance. The server derives it and every
 * consumer re-checks `effective` server-side (§5.2: UI is never the gate).
 */
export interface CapabilityStatusV1 {
  v: 1;
  key: AzureCapabilityBundleKey; // reuse the canonical bundle key
  title: string;
  toggleable: boolean; // observe / events → false
  intent: boolean; // admin desire (non-toggleable capabilities: always true, not settable)
  grantState: CapabilityGrantState;
  effective: boolean; // intent ∧ grantState ∈ {granted, declared} ∧ within age
  scopeLevel: 'rg' | 'subscription';
  requiredRole: string | null; // the assigned built-in role (GrantStepsV1 canon), null if none
  missing: string[]; // what's absent for partial/missing (e.g. ['scopeRg'] or specific actions)
  probeHealth: CapabilityProbeHealth; // CURRENT probe health
  lastSuccessAt: string | null; // ISO — retained last-successful evidence timestamp (freshness)
  reason: string | null; // disclosed why-not (never fabricated); null when effective
  /** Additive provenance; absent on legacy API snapshots must never be rendered as verified. */
  verification?: CapabilityVerificationV1;
}

/** A per-account admin intent map (the only new AccountDoc field of this design). Absent key ⇒ fail-closed (off)
 *  for reads AFTER rollout; the recommended-on default is written explicitly at account creation only (design §7). */
export type CapabilityIntentV1 = Partial<Record<ToggleableCapabilityKey, boolean>>;

/** Retained bounded freshness for a proven authorization fact (design §4). One env-tunable constant; default 7d. */
export const CAP_EVIDENCE_MAX_AGE_MS_DEFAULT = 7 * 24 * 60 * 60 * 1000;
