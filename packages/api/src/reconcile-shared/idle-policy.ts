/**
 * Pure idle-policy decision — the "scale-to-zero on idle" fact layer.
 *
 * Idle is a MEASURED FACT, never an intent tag. The reconciler stays read-only on
 * intent (`effectiveDesired`, see desired-state.ts): manual override IS the manual
 * intent and is never written by the worker. This function is a SEPARATE layer that
 * can pull an otherwise-`running` box toward `stopped` when it is genuinely idle —
 * without touching intent tags. (Design: design/MULTI-CLOUD-DATAPLANE-DESIGN.md §4;
 * the codex "option C" fact-layer.)
 *
 * Conservative by construction (a false positive must be recoverable, not destructive):
 *  - idle ≠ low CPU: requires sustained inactivity AND no traffic AND no protected job;
 *  - WORKLOAD-AWARE: a serving box / k8s node is NOT idle just because no human is
 *    logged in — auto-stop is OFF for them unless explicitly enabled per workload;
 *  - HYSTERESIS + GRACE: after the idle threshold there is a grace/notify window
 *    ("stopping in N min — keep alive?") before the box is actually stopped;
 *  - FAIL-OPEN on unknown: missing activity data (e.g. no in-VM agent) is NOT treated
 *    as idle;
 *  - manual RUN override is respected unless the policy opts into a budget BACKSTOP
 *    (the DOMAIN §2 "sticky override is a cost footgun" guard);
 *  - a COARSE (agentless host-metric) signal is only acted on when explicitly allowed.
 *
 * This module performs NO I/O and NO mutation. The actual deallocate that a `'stop'`
 * decision implies is the existing reconciler power action (owner-gated for a live run).
 */
import type { EffectiveDesired, Now } from './desired-state';

/** What the box is for — distinct idle/health/eviction semantics per type (DOMAIN §10). */
/**
 * RE-EXPORTED from `@idlezero/contracts` (2026-08-31) — it was declared here AND there, identically. Two
 * declarations of one shape drift by construction, and this codebase paid for that twice in a week. The
 * name still imports from here, so no consumer moves; there is simply one definition.
 */
import type { WorkloadType } from '@idlezero/contracts';
export type { WorkloadType };

/** Where the activity signal came from. `agent` = high-fidelity in-VM; `coarse` = host metrics. */
/**
 * RENAMED from `IdleSignalSource` (2026-08-31). `@idlezero/contracts` exports `IdleSignalSource`, meaning something
 * DIFFERENT — it includes `'none'`, because the wire has to REPORT that no signal existed. This one is the
 * policy's input, where a signal that does not exist is not a kind of signal; the absence is handled before the
 * decision is reached. Two different things wearing one name is worse than either name being ugly: a reader who
 * finds the contract's definition and applies it here concludes the policy handles a case it deliberately cannot.
 */
export type IdlePolicySignal = 'agent' | 'coarse';

export interface IdleFacts {
  /** Last human/traffic activity (epoch ms); `null` = unknown (no agent / no data). */
  lastActiveAtMs: number | null;
  /** Live traffic or an interactive session right now. */
  trafficPresent: boolean;
  /** A protected workload is running (build/test/training/important container) → never stop. */
  protectedJobRunning: boolean;
  workload: WorkloadType;
  signalSource: IdlePolicySignal;
}

export interface IdlePolicy {
  enabled: boolean;
  /** Sustained idle (minutes) before the box becomes a stop candidate. */
  idleThresholdMin: number;
  /** Grace/notify window (minutes) after the threshold before actually stopping. */
  graceMin: number;
  /** Budget backstop: idle may stop even an active manual RUN override (DOMAIN §2 footgun guard). */
  idleOverridesSticky: boolean;
  /** Which workload types may be idle-stopped. Default-safe = interactive only. */
  enabledWorkloads: ReadonlySet<WorkloadType>;
  /** Permit acting on a coarse (agentless host-metric) signal. */
  allowCoarse: boolean;
}

export type IdleDecision =
  | { idle: false; reason: IdlePolicySkipReason }
  | { idle: true; phase: 'grace'; stopAtMs: number; reason: 'idle-grace' }
  | { idle: true; phase: 'stop'; reason: 'idle-stop' };

/**
 * RENAMED from `IdleSkipReason` (2026-08-31), for the same reason as the signal above: the contract's `IdleSkipReason` is a SUPERSET reporting states this policy never decides — evicted-or-recovering, capacity-blocked,
 * start-failing, boot-grace. Those are facts about the box that other code establishes; this is the set of reasons
 * the idle POLICY itself declines to act.
 */
export type IdlePolicySkipReason =
  | 'policy-disabled'
  | 'not-running' // base intent is not 'running' → nothing to idle-stop
  | 'manual-override' // active manual run override and no backstop
  | 'workload-not-enabled' // serving/k8s not opted in
  | 'coarse-signal-disallowed'
  | 'active-workload' // traffic or a protected job is running
  | 'unknown-activity' // no activity data → fail open
  | 'within-threshold'; // not idle long enough yet

/** Default-safe policy: interactive boxes only, agent signal required, 30-min idle + 5-min grace. */
export function defaultIdlePolicy(overrides: Partial<IdlePolicy> = {}): IdlePolicy {
  return {
    enabled: false,
    idleThresholdMin: 30,
    graceMin: 5,
    idleOverridesSticky: false,
    enabledWorkloads: new Set<WorkloadType>(['interactive']),
    allowCoarse: false,
    ...overrides,
  };
}

/**
 * Decide whether an idle box should be scaled to zero.
 *
 * @param base  the intent resolution from `effectiveDesired(tags, now)`
 * @param facts measured activity facts (from the in-VM agent or coarse host metrics)
 */
export function decideIdle(
  base: EffectiveDesired,
  facts: IdleFacts,
  policy: IdlePolicy,
  now: Now,
): IdleDecision {
  if (!policy.enabled) return { idle: false, reason: 'policy-disabled' };

  // Only a box that intent says should be RUNNING can be idle-stopped.
  if (base.desired !== 'running') return { idle: false, reason: 'not-running' };

  // Respect an explicit manual RUN override unless the policy opts into a budget backstop.
  if (base.overrideActive && !policy.idleOverridesSticky) {
    return { idle: false, reason: 'manual-override' };
  }

  // Workload-aware: serving boxes / k8s nodes are not idle-stopped unless explicitly enabled.
  if (!policy.enabledWorkloads.has(facts.workload)) {
    return { idle: false, reason: 'workload-not-enabled' };
  }

  // A coarse (agentless) signal is low-fidelity; only act on it when allowed.
  if (facts.signalSource === 'coarse' && !policy.allowCoarse) {
    return { idle: false, reason: 'coarse-signal-disallowed' };
  }

  // Anything actively in use is never idle.
  if (facts.trafficPresent || facts.protectedJobRunning) {
    return { idle: false, reason: 'active-workload' };
  }

  // Fail open: no activity data does NOT mean idle (network blip / agent down / clock skew).
  if (facts.lastActiveAtMs === null) {
    return { idle: false, reason: 'unknown-activity' };
  }

  const idleForMs = now.epochMs - facts.lastActiveAtMs;
  const thresholdMs = policy.idleThresholdMin * 60_000;
  if (idleForMs < thresholdMs) {
    return { idle: false, reason: 'within-threshold' };
  }

  // Past the threshold: a grace/notify window before the box is actually stopped.
  const graceMs = policy.graceMin * 60_000;
  const stopAtMs = facts.lastActiveAtMs + thresholdMs + graceMs;
  if (idleForMs < thresholdMs + graceMs) {
    return { idle: true, phase: 'grace', stopAtMs, reason: 'idle-grace' };
  }
  return { idle: true, phase: 'stop', reason: 'idle-stop' };
}
