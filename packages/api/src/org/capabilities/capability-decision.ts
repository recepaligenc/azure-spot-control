/**
 * PURE (§3.6) — the capability GATE's decision logic. No I/O, no Nest, no Azure. The service that owns credentials
 * and audit rows composes these; everything decidable without touching the network is decided here so it can be
 * exhaustively tested (design §6a.2 / §6b.3).
 *
 * THE SHAPE IS A DECISION, NEVER A BOOLEAN. `isCapabilityEffective` already answers "may this proceed?" — and that
 * is precisely what a mutation gate must NOT rely on, because it returns `false` for `denied` even when a one-shot
 * `retryGrant` exists, and because a caller needs the CAUSE to map it to the right outcome. §6a.3: a route turns
 * `disabled` into a typed 403, the worker logs and skips, the finalizer records a capability-skipped month — and a
 * capability refusal may never be expressed as an empty list, null, zero cost or a generic "unavailable".
 *
 * THE FOUR-STEP ORDER (§6b.3), which exists because three rules would otherwise contradict each other — §6a.2
 * requires refusal before credential mint, the live recheck NEEDS a credential, and the permit is taken lazily at
 * the first real mutation:
 *
 *   1. PRELIMINARY GATE — recorded state only. This module. Refuses before any credential mint or reservation.
 *   2. CREDENTIAL MINT + RECHECK — the owning service. Once per logical operation, single-flight.
 *   3. FINAL DECISION + TOKEN CONSUMPTION — this module (`decideAfterRecheck`), then the service consumes.
 *   4. MUTATION.
 *
 * What §6a.2 still guarantees after that amendment: no credential is minted for an operation the RECORDED state
 * already refuses, and a denial found at step 2 still refuses before any mutation, reservation, or audit row
 * claiming the operation happened.
 */
import type { AzureCapabilityBundleKey } from '../../../../contracts/src/azure-permission-model';
import { capabilityStatus, type CapabilityEvidence } from './capability-status';

/**
 * Why a capability refused. TOTAL and closed — every caller must map all five with no default branch, so a new
 * cause can never fall through to someone's "else" and be silently treated as an existing one.
 */
export type CapabilityRefusalCause = 'disabled' | 'missing' | 'partial' | 'denied' | 'unknown';

/** The binding a permit is fenced on (§6b.0). Identifies the REQUESTER — not the throttle budget, not the ceiling. */
export interface CapabilityBinding {
  readonly orgId: string;
  readonly accountId: string;
  readonly capability: AzureCapabilityBundleKey;
  /** Bumped on credential rotation. A permit may never stamp evidence onto a generation it was not issued against. */
  readonly credentialGeneration: number;
  /** The Azure scope the grant was issued at (RG or subscription id). */
  readonly scope: string;
}

export interface CapabilityPermit {
  readonly binding: CapabilityBinding;
  /** True when this permit rode a one-shot `retryGrant` that the service must consume before mutating. */
  readonly consumesRetryGrant: boolean;
}

export type CapabilityDecision =
  | { readonly allowed: true; readonly permit: CapabilityPermit }
  | { readonly allowed: false; readonly cause: CapabilityRefusalCause };

/** Does a recorded state permit proceeding to the credential step? */
type GateState = 'proceed' | { refuse: CapabilityRefusalCause };

/**
 * STEP 1 — the preliminary gate, over RECORDED evidence only.
 *
 * TOTAL over all five causes (§6b.3). `unknown` fails CLOSED: evidence aged past its max age means "re-verify",
 * never "probably fine". The one conditional pass is a runtime `deniedAt` carrying a `retryGrant` — and note which
 * denial that is:
 *
 * **`writeCheckDenied` is NOT retry-overridable** (§6a.2/§15R). It is an authoritative checkAccess denial and clears
 * only on a complete `Allowed` recheck, so a token does not buy past it. Conflating the two denial markers would
 * make an authoritative denial token-clearable, which is exactly the semantics §15R protects.
 */
export function preliminaryGate(
  ev: CapabilityEvidence,
  capability: AzureCapabilityBundleKey,
  now?: number,
  maxAgeMs?: number,
): GateState {
  const row = capabilityStatus(ev, now, maxAgeMs).find((s) => s.key === capability);
  // A capability with no row is not "fine by default" — it is not modelled here, so it cannot be authorised.
  if (!row) return { refuse: 'missing' };
  if (!row.intent) return { refuse: 'disabled' };

  switch (row.grantState) {
    case 'granted':
    case 'declared':
      return 'proceed';
    case 'partial':
      return { refuse: 'partial' };
    case 'unknown':
      return { refuse: 'unknown' }; // fail-closed: aged-out evidence is "re-verify", not "proceed"
    case 'missing':
      return { refuse: 'missing' };
    case 'not-applicable':
      /**
       * A capability that does not apply to this account at all (e.g. `events`, which is install-time IaC rather
       * than a standing grant). A mutation gate must still REFUSE — "does not apply" is never "go ahead".
       *
       * It maps to `missing` rather than getting a sixth cause, and that is a deliberate trade: the five causes are
       * a CLOSED enum every caller maps totally with no default branch (§6a.2), so adding one silently breaks every
       * one of those mappings. `missing` is also truthful here — there is no grant, because there is nothing to
       * grant. The alternative, inventing a cause, would be a contract change with real blast radius to describe a
       * state a mutation gate should never be asked about in the first place.
       */
      return { refuse: 'missing' };
    case 'denied': {
      // Only a RUNTIME denial is retry-escapable, and only with a token whose binding still matches.
      const key = capability as keyof NonNullable<CapabilityEvidence['writeCheckDenied']>;
      if (ev.writeCheckDenied?.[key]) return { refuse: 'denied' };
      return ev.retryGrant?.[key] ? 'proceed' : { refuse: 'denied' };
    }
    default: {
      // Exhaustiveness. A new grant state must be handled EXPLICITLY above; if one is added and forgotten, this
      // line stops compiling. It still fails CLOSED at runtime rather than throwing, because a gate that crashes on
      // an unmodelled state is worse than one that refuses it.
      const _exhaustive: never = row.grantState;
      void _exhaustive;
      return { refuse: 'unknown' };
    }
  }
}

/** The recheck's verdict, in §15R's vocabulary rather than a boolean. */
export type RecheckOutcome =
  /** A complete, strictly-bijective all-`Allowed` response. */
  | 'allowed'
  /** A complete response containing any `NotAllowed` — authoritative, and NOT retry-overridable. */
  | 'not-allowed'
  /** Partial, duplicate, unknown-decision, malformed, non-2xx, timeout, token failure — proves nothing either way. */
  | 'inconclusive'
  /** No recheck was performed (the capability has no checkAccess coverage, or it was not due). */
  | 'skipped';

/**
 * STEP 3 — the final decision, after the credential exists and the recheck (if any) has run.
 *
 * An inconclusive response never DENIES — §15R gives it no power to grant or deny, and mapping it to `denied` would
 * make an Azure hiccup indistinguishable from a revocation (the collapse §6a.3 forbids). But it does CHANGE the
 * evidence (it clears `writeCheckAt`), so it may not proceed unconditionally either; see the body.
 *
 * A `not-allowed` refuses WITHOUT consuming the retry grant: the token buys a retry of the OPERATION, and no
 * operation was attempted (§6b.3).
 */
export function decideAfterRecheck(
  gate: GateState,
  recheck: RecheckOutcome,
  binding: CapabilityBinding,
  gateUsedRetryGrant: boolean,
  /**
   * The gate RE-EVALUATED over post-transition evidence. Required when `recheck` is `inconclusive`, because that
   * outcome MUTATES the evidence: §15R/F3 clears `writeCheckAt`. Ignored otherwise.
   */
  postTransitionGate?: GateState,
): CapabilityDecision {
  if (gate !== 'proceed') return { allowed: false, cause: gate.refuse };
  if (recheck === 'not-allowed') return { allowed: false, cause: 'denied' };

  /**
   * INCONCLUSIVE IS NOT A FREE PASS — the first version proceeded unconditionally and could FAIL OPEN (codex).
   * The hole: if the preliminary gate passed on `writeCheckAt` ALONE, an inconclusive response clears exactly that
   * marker, so by the time we mutate there is no positive evidence left — no `provenAt`, no declaration — and we
   * proceed anyway on a gate decision computed against evidence that no longer exists.
   *
   * So the rule is narrower than "an Azure hiccup is not a revocation" (which remains true, and is why this does
   * NOT map to `denied`): an inconclusive recheck may proceed only while the POST-TRANSITION evidence still stands
   * on its own. `skipped` needs no re-evaluation — nothing was written, so nothing changed.
   */
  if (recheck === 'inconclusive') {
    // Fail closed if the caller did not supply the re-evaluation it is required to compute.
    if (postTransitionGate === undefined) return { allowed: false, cause: 'unknown' };
    if (postTransitionGate !== 'proceed') return { allowed: false, cause: postTransitionGate.refuse };
  }
  return { allowed: true, permit: { binding, consumesRetryGrant: gateUsedRetryGrant } };
}

/** Did the preliminary gate pass only because a one-shot retry token was present? The service must then consume it. */
export function gatePassedOnRetryGrant(
  ev: CapabilityEvidence,
  capability: AzureCapabilityBundleKey,
  now?: number,
  maxAgeMs?: number,
): boolean {
  const row = capabilityStatus(ev, now, maxAgeMs).find((s) => s.key === capability);
  if (!row || row.grantState !== 'denied') return false;
  const key = capability as keyof NonNullable<CapabilityEvidence['retryGrant']>;
  return !ev.writeCheckDenied?.[key] && !!ev.retryGrant?.[key];
}

/**
 * Is a permit still valid for the binding the caller is about to mutate under?
 *
 * A permit outliving a credential rotation or a scope change could stamp proof onto the NEW generation (§6a.2's
 * fencing). Checked again at credential acquisition and before every terminal evidence write, not once at issue.
 */
export function permitMatchesBinding(permit: CapabilityPermit, current: CapabilityBinding): boolean {
  const b = permit.binding;
  return (
    b.orgId === current.orgId &&
    b.accountId === current.accountId &&
    b.capability === current.capability &&
    b.credentialGeneration === current.credentialGeneration &&
    b.scope === current.scope
  );
}
