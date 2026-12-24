/**
 * M9 — the EXTENDED pure idle decision (the workload-aware, spot-state-aware kernel for multi-tenant idle-stop).
 *
 * This EXTENDS the single-tenant kernel `reconcile-shared/idle-policy.ts` (it reuses its `WorkloadType` so the ubiquitous
 * language stays identical) without mutating that file or its callers — the extra precedence steps the M9 design
 * (§3.0/§3.1) requires live here:
 *   - a SPOT/POWER-STATE guard that runs FIRST (finding #4): idle-stop NEVER fights a spot lifecycle — an
 *     evicted / recovering / capacity-blocked / start-failing / off box gets a DISTINCT skip reason and is never
 *     "idle". Each spot failure mode stays a separate operator concern (DOMAIN §4), never collapsed into idle;
 *   - BOOT GRACE (finding #6): a freshly-woken box is not re-stopped on a pre-wake fact (anti-flap), and a stop
 *     additionally requires a FRESH post-wake signal;
 *   - SUPPRESSED (keep-awake): a user "keep awake" fact defers the stop — read from the store, passed in (the
 *     kernel stays pure, no store access);
 *   - a protected-job LEASE with TTL (finding #8): an expired lease is ignored so a crashed agent cannot pin a
 *     box running forever (fail-open);
 *   - serving/k8s HEALTH agreement (round-2 #3): a non-interactive box is idle only when it is healthy-but-quiet
 *     (`health:'up'` AND no traffic) — a `down`/`unknown` box is a HEALTH problem, never idle-stopped;
 *   - SIGNAL FRESHNESS (finding #7/#8): a fact older than the freshness window is treated as null/false
 *     (fail-open) — a stale `trafficPresent:true` can't pin a box up, a stale `lastActiveAtMs` can't justify a stop.
 *
 * PURE (§3.6): no I/O, no mutation — a pure function of (spot, intent, facts, policy, now). Same inputs ⇒ same
 * decision; any "it stopped my box wrongly / didn't stop" reproduces as a unit test at this layer (§3.7).
 *
 * The actual deallocate a `'stop'` decision implies is the existing reconcile-worker power action — owner-gated
 * (GATE-D) for a live run. This module decides; it never acts.
 */
import type { EffectiveDesired, Now } from '../../reconcile-shared/desired-state';
import type { WorkloadType } from '../../reconcile-shared/idle-policy';

export type { WorkloadType };

/** Provenance of the freshest fact. `none` = no data (→ fail-open). */
export type M9SignalSource = 'agent' | 'coarse' | 'none';

/**
 * The live spot/power state the worker derives from the FRESH `powerState` + the spot failure class it already
 * tracks (eviction / capacity-blocked / start-failure backoff). Idle-stop is considered ONLY for `running`.
 */
export type IdleSpotState = 'running' | 'evicted-or-recovering' | 'capacity-blocked' | 'start-failing' | 'off';

/** A protected-workload LEASE (build / test / training): active + within its TTL → never stop (finding #8). */
export interface ProtectedJobLease {
  active: boolean;
  leaseUntilMs: number;
}

export interface M9Facts {
  /** Last human/traffic activity (epoch ms); `null` = unknown (no agent / no data) → fail-open. */
  lastActiveAtMs: number | null;
  /** Live traffic / session right now (freshness-bounded; a stale value is treated `false`). */
  trafficPresent: boolean;
  workload: WorkloadType;
  signalSource: M9SignalSource;
  /** "keep awake" deferral — suppress idle-stop until this instant (a USER fact, never worker-authored). */
  idleSuppressedUntilMs: number | null;
  /** Workload-health probe — serving/k8s idle REQUIRES `up` agreement (finding #8). */
  health: 'up' | 'down' | 'unknown';
  /** Protected-job LEASE with TTL — a stale lease is ignored (fail-open, finding #8). */
  protectedJob: ProtectedJobLease | null;
  /** SERVER receive time of the freshest accepted fact (drives staleness; finding #7). `null` = none yet. */
  lastSignalReceivedAtMs: number | null;
  /** When the box was last observed to become live `running` (boot-grace anchor; finding #6). `null` = unknown. */
  lastBecameRunningAtMs: number | null;
}

export interface M9Policy {
  enabled: boolean;
  /** Sustained idle (minutes) before the box becomes a stop candidate. */
  idleThresholdMin: number;
  /** Grace/notify window (minutes) after the threshold before actually stopping. */
  graceMin: number;
  /** Min runtime after a wake before idle-stop may fire (anti-flap; finding #6). */
  bootGraceMin: number;
  /** A fact older than this is treated as null/false (fail-open; finding #7/#8). */
  signalFreshnessSec: number;
  /** Budget backstop: idle may stop even an active manual RUN override (DOMAIN §2 footgun guard). */
  idleOverridesSticky: boolean;
  /** Which workload types may be idle-stopped. Default-safe = interactive only. */
  enabledWorkloads: ReadonlySet<WorkloadType>;
  /** Permit acting on a coarse (agentless host-metric) signal. */
  allowCoarse: boolean;
}

export type IdleDecision =
  | { idle: false; reason: M9SkipReason }
  | { idle: true; phase: 'grace'; stopAtMs: number; reason: 'idle-grace' }
  | { idle: true; phase: 'stop'; reason: 'idle-stop' };

export type M9SkipReason =
  // §3.0 spot/power-state guard (finding #4) — DISTINCT operator concerns, never "idle"
  | 'evicted-or-recovering'
  | 'capacity-blocked'
  | 'start-failing'
  | 'not-running'
  // policy / facts
  | 'policy-disabled'
  | 'manual-override'
  | 'workload-not-enabled'
  | 'coarse-signal-disallowed'
  | 'boot-grace'
  | 'suppressed'
  | 'active-workload'
  | 'signal-stale'
  | 'unknown-activity'
  | 'within-threshold';

/** Normative launch constants (system-wide, NOT per-policy — design §9). */
export const BOOT_GRACE_DEFAULT_MIN = 5; // a box must be up ≥5 min + have a fresh post-wake signal before idle-stop
export const SIGNAL_FRESHNESS_DEFAULT_SEC = 900; // 15 min — a fact older than this is treated null/false (fail-open)
export const SKEW_MAX_MS = 5 * 60_000; // accept agent `emittedAtMs` only within ±5 min of server time (finding #7)

/** Default-safe M9 policy: disabled, interactive-only, agent-only, boot-grace 5 min, freshness 15 min, no backstop. */
export function defaultM9Policy(overrides: Partial<M9Policy> = {}): M9Policy {
  return {
    enabled: false,
    idleThresholdMin: 30,
    graceMin: 5,
    bootGraceMin: BOOT_GRACE_DEFAULT_MIN,
    signalFreshnessSec: SIGNAL_FRESHNESS_DEFAULT_SEC,
    idleOverridesSticky: false,
    enabledWorkloads: new Set<WorkloadType>(['interactive']),
    allowCoarse: false,
    ...overrides,
  };
}

/** Is the freshest fact still within the policy freshness window? (`null` receive-time = never reported → not fresh.) */
function signalIsFresh(facts: M9Facts, policy: M9Policy, now: Now): boolean {
  if (facts.lastSignalReceivedAtMs === null) return false;
  return now.epochMs - facts.lastSignalReceivedAtMs <= policy.signalFreshnessSec * 1000;
}

/**
 * Decide whether an idle box should be scaled to zero — the M9 precedence (spot guard FIRST, then intent, then
 * policy/facts). See the module doc for each step's rationale.
 *
 * @param spot  the live spot/power-state guard input (finding #4), derived by the worker from the FRESH powerState
 * @param base  the intent resolution from `effectiveDesired(tags, now)`
 * @param facts measured activity facts (agent or coarse host metrics) + the keep-awake / boot anchors
 */
export function decideVmIdle(
  spot: IdleSpotState,
  base: EffectiveDesired,
  facts: M9Facts,
  policy: M9Policy,
  now: Now,
): IdleDecision {
  // §3.0 — the spot/power-state guard runs FIRST: idle-stop never fights a spot lifecycle. Each state is a
  // distinct operator concern (raise quota / adjust max-price / wait for capacity / recover an eviction), NEVER idle.
  switch (spot) {
    case 'evicted-or-recovering':
      return { idle: false, reason: 'evicted-or-recovering' };
    case 'capacity-blocked':
      return { idle: false, reason: 'capacity-blocked' };
    case 'start-failing':
      return { idle: false, reason: 'start-failing' };
    case 'off':
      return { idle: false, reason: 'not-running' };
    case 'running':
      break; // the only state idle-stop considers — continue
  }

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

  // Boot grace (anti-flap, finding #6): right after a wake the box must run ≥ bootGraceMin AND have a fresh
  // post-wake signal before any idle-stop, so an old pre-wake `lastActiveAtMs` can't immediately re-stop it.
  if (facts.lastBecameRunningAtMs !== null) {
    const upForMs = now.epochMs - facts.lastBecameRunningAtMs;
    if (upForMs < policy.bootGraceMin * 60_000) {
      return { idle: false, reason: 'boot-grace' };
    }
    // past boot grace, but if the freshest signal predates the wake we have no post-wake evidence → fail-open
    if (facts.lastSignalReceivedAtMs === null || facts.lastSignalReceivedAtMs <= facts.lastBecameRunningAtMs) {
      return { idle: false, reason: 'unknown-activity' };
    }
  }

  // Suppressed: a "keep awake" user fact defers the stop (the kernel reads it as an input — the worker stays
  // read-only on intent; the store holds the fact).
  if (facts.idleSuppressedUntilMs !== null && facts.idleSuppressedUntilMs > now.epochMs) {
    return { idle: false, reason: 'suppressed' };
  }

  // A protected-job LEASE pins the box up ONLY while active AND within its TTL — an expired/crashed-agent lease is
  // ignored (fail-open) so it can't pin a box running forever.
  if (facts.protectedJob && facts.protectedJob.active && facts.protectedJob.leaseUntilMs > now.epochMs) {
    return { idle: false, reason: 'active-workload' };
  }

  // Serving/k8s HEALTH agreement (round-2 #3, finding #8): a non-interactive box is "idle" only when it is
  // healthy-but-quiet (independent-signal agreement), never on human-absence alone. A down/unknown box is a
  // HEALTH problem (an operator concern), never idle-stopped.
  if (facts.workload !== 'interactive' && facts.health !== 'up') {
    return { idle: false, reason: 'active-workload' };
  }

  // Freshness-bounded traffic: a STALE trafficPresent does not pin a box up (treated false past the window).
  const fresh = signalIsFresh(facts, policy, now);
  if (facts.trafficPresent && fresh) {
    return { idle: false, reason: 'active-workload' };
  }

  // Fail open: no activity data does NOT mean idle (network blip / agent down / clock skew).
  if (facts.lastActiveAtMs === null) {
    return { idle: false, reason: 'unknown-activity' };
  }

  // A stale fact never JUSTIFIES a stop: past the freshness ceiling the activity fact is treated null (fail-open).
  if (!fresh) {
    return { idle: false, reason: 'signal-stale' };
  }

  const idleForMs = now.epochMs - facts.lastActiveAtMs;
  const thresholdMs = policy.idleThresholdMin * 60_000;
  if (idleForMs < thresholdMs) {
    return { idle: false, reason: 'within-threshold' };
  }

  // Past the threshold: a grace/notify window before the box is actually stopped (derived stopAt — never stored,
  // so it can't drift from the facts).
  const graceMs = policy.graceMin * 60_000;
  const stopAtMs = facts.lastActiveAtMs + thresholdMs + graceMs;
  if (idleForMs < thresholdMs + graceMs) {
    return { idle: true, phase: 'grace', stopAtMs, reason: 'idle-grace' };
  }
  return { idle: true, phase: 'stop', reason: 'idle-stop' };
}
