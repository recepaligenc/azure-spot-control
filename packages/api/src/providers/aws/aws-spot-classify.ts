/**
 * PURE domain — the AWS spot-lifecycle classifier (design §4.1; DOMAIN §4 — DO NOT collapse the spot taxonomy).
 * Zero I/O: given a normalized AWS lifecycle fact it returns ONE distinct `LifecycleKind`. Mirrors the Azure
 * `classifyAzureLifecycle` CARDINAL rule and reuses the SAME `LifecycleKind` enum so the kinds can never diverge.
 *
 * THE CARDINAL RULE (design §4 / event-classify.ts:91): `evicted` is emitted ONLY with POSITIVE spot-interruption
 * evidence — never inferred from a bare `stopped`. A Rebalance Recommendation is NOT an eviction (it is an advisory
 * risk signal, earlier than the 2-min warning). A plain stop with no interruption evidence and an unknown caller is
 * `unknown-platform-deallocate` (needs-review, never alarmed). `tool-stopped` vs `externally-stopped` requires the
 * CloudTrail caller event (design §3.2 codex F4) — absent it, attribution degrades to `unknown-platform-deallocate`,
 * NEVER guessed as externally-stopped.
 */
import type { LifecycleKind } from '../../../../contracts/src/m5-event-ingestion';
import type { CallerKind } from '../../mt-events/event-classify';

/**
 * The allowlist of AWS signals that POSITIVELY mean a SPOT INTERRUPTION (vs a plain stop vs a rebalance advisory).
 *
 * ⚠️ BUILD-GATE (design §4.1 / GATE-B Q1, the AWS analog of `SPOT_PREEMPTION_REASONS`): the EXACT EventBridge
 * detail-type / interruption-reason strings are repo-external AWS facts confirmed at GATE-B (live AWS / official
 * docs). Until confirmed, an ambiguous stop classifies `unknown-platform-deallocate` (needs-review, never alarmed).
 * This named, fixture-tested allowlist is the seam — EXTEND/CORRECT it at GATE-B, never guess silently. The
 * `spot-interruption-warning` reason is what the AWS event adapter stamps for the 2-min interruption warning.
 */
export const AWS_SPOT_INTERRUPTION_REASONS: readonly string[] = [
  'spot-interruption-warning', // the EventBridge "EC2 Spot Instance Interruption Warning" → adapter reason
  'spot-interruption',
  'instance-action-terminate', // the IMDS/EventBridge interruption instance-action annotations
  'instance-action-stop',
  'instance-action-hibernate',
] as const;

const INTERRUPTION_SET = new Set(AWS_SPOT_INTERRUPTION_REASONS.map((r) => r.toLowerCase()));

/** The Rebalance Recommendation reason — explicitly NOT an eviction (advisory only). */
export const AWS_REBALANCE_REASON = 'rebalance-recommendation';

/** True iff `reason` is in the confirmed spot-interruption allowlist (case-insensitive, fail-closed on blank). */
export function isSpotInterruptionReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return INTERRUPTION_SET.has(reason.trim().toLowerCase());
}

/**
 * The adapter-normalized AWS lifecycle fact — the classifier's PURE input. The AwsEventAdapter maps the raw
 * EventBridge payload (state-change + spot-interruption + rebalance + CloudTrail caller) into this shape; the
 * classifier never sees raw payload.
 */
export interface NormalizedAwsLifecycle {
  /** The EC2 state after the event — running | stopped | stopping | pending | terminated | shutting-down. */
  ec2State: string;
  /** The interruption / rebalance reason annotation (null if none). `spot-interruption-warning` → eviction gate. */
  interruptionReason: string | null;
  /** Who triggered a stop, resolved from the CloudTrail caller event — null/unknown when CloudTrail is absent. */
  callerKind: CallerKind;
  /** The live instance lifecycle ('spot' | 'regular') re-read from DescribeInstances — eviction is spot-only. */
  instanceLifecycle: string;
  /** The canonical power state re-read from the live DescribeInstances (deallocated == EC2 stopped). */
  livePowerState: string;
}

/** Normalize an EC2 `State.Name` to the canonical power state (design §3.1). Hostile-safe (unknown → 'unknown'). */
export function normalizeEc2PowerState(
  ec2State: string | null | undefined,
): 'running' | 'deallocated' | 'stopping' | 'starting' | 'unknown' {
  switch ((ec2State ?? '').trim().toLowerCase()) {
    case 'running':
      return 'running';
    case 'stopped':
      return 'deallocated'; // the canonical scaled-to-zero state (M6 treats deallocated == stopped)
    case 'stopping':
      return 'stopping';
    case 'pending':
      return 'starting';
    // shutting-down | terminated are out of the managed lifecycle → unknown (terminated handled as `deleted`)
    default:
      return 'unknown';
  }
}

/**
 * Classify a normalized AWS lifecycle fact into ONE distinct kind. NEVER throws on hostile input — an
 * unrecognized state falls through to `unknown` (surfaced, never silently dropped).
 */
export function classifyAwsLifecycle(e: NormalizedAwsLifecycle): LifecycleKind {
  const state = (e.ec2State ?? '').trim().toLowerCase();

  if (state === 'terminated') return 'deleted'; // terminate is irreversible (root EBS gone)
  if (state === 'running') return 'started'; // start success → clears evictedAt, audited recovered

  // A stop transition (stopped / shutting-down treated as a stop for classification).
  if (state === 'stopped') {
    const isSpot = (e.instanceLifecycle ?? '').trim().toLowerCase() === 'spot';
    const isDeallocated = (e.livePowerState ?? '').trim().toLowerCase() === 'deallocated';

    // EVICTION — ONLY with POSITIVE interruption evidence AND a spot instance AND actually stopped (CARDINAL).
    if (isSpot && isDeallocated && isSpotInterruptionReason(e.interruptionReason)) return 'evicted';

    // split the remaining stop by WHO did it (from the correlated CloudTrail caller event)
    if (e.callerKind === 'tool-sp') return 'tool-stopped';
    if (e.callerKind === 'customer') return 'externally-stopped';

    // a stop with NO interruption evidence and an unknown/absent caller — needs review, NEVER alarmed (§1.2,
    // design §3.2 codex F4: attribution is impossible without CloudTrail, so we fail closed, not guess).
    return 'unknown-platform-deallocate';
  }

  return 'unknown';
}
