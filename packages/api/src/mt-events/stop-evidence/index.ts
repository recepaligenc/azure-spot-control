/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * The pure eviction-evidence core: `deriveStops(input, policy, asOf)` turns one group of evidence (one VM
 * incarnation, already bound by the caller) into its stops, each with a reason, a state and its revision history.
 * No I/O, no clock, no Nest provider. Nothing in the running product imports this module; slice 2 is a separate
 * design and approval. The rule it keeps: an eviction is reported only on positive evidence; a provisional match is
 * shown as provisional; an unexplained stop stays unexplained; a stop by a person or by the app is never relabelled.
 */
import { SPOT_PREEMPTION_REASONS } from '../event-classify';
import { canonicalJson, toIso } from './canonical';
import { runPipeline } from './pipeline';
import { compareSnapshots, replay } from './replay';
import type { DeriveError, GroupProjection, Policy, ProjectedStop } from './types';

export type { DeriveError, EvidenceItem, GroupInput, GroupProjection, Policy, ProjectedStop, StopSnapshot } from './types';

/**
 * The default policy (design §12). Every value is an ASSUMPTION until the costed live observation (§11) measures
 * Azure's real timing and wording; every allow-list entry starts unconfirmed, so a match is `evicted-provisional`.
 */
export function defaultPolicy(reconcileIntervalMs = 60_000): Policy {
  return {
    policyVersion: 'v1-assumed-2026-10-22',
    mergeGapMs: 10 * 60_000,
    healthBeforeOperationMs: 2 * 60_000,
    healthBeforeWorkerMs: reconcileIntervalMs + 2 * 60_000,
    healthAfterMs: 10 * 60_000,
    latenessMs: 30 * 60_000,
    allowList: SPOT_PREEMPTION_REASONS.map((reason) => ({ reason, confirmed: false })),
  };
}

export function isDeriveError(value: GroupProjection | DeriveError): value is DeriveError {
  return Object.hasOwn(value, 'error'); // own property: an inherited `error` must not turn a projection into an error
}

export function deriveStops(input: unknown, policy: unknown, asOf: unknown): GroupProjection | DeriveError {
  const piped = runPipeline(input, policy, asOf);
  if (!piped.ok) return piped.error;
  const { records, structure } = replay(piped.arrived, piped.identity, piped.policy, piped.asOfMs);
  const stops: ProjectedStop[] = records
    .map((rec) => ({ ...rec.revisions[rec.revisions.length - 1].snapshot, revisions: rec.revisions }))
    .sort(compareSnapshots);
  return {
    groupKey: piped.groupKey,
    policyVersion: piped.policy.policyVersion,
    asOf: toIso(piped.asOfMs),
    stops,
    unassociated: structure.unassociated.map((i) => i.evidenceKey),
    context: structure.context.map((i) => i.evidenceKey),
    notYetArrived: piped.notYetArrived,
    conflicts: piped.conflicts,
    rejected: piped.rejected,
  };
}

/** The byte-identical form (§3.3 step 8): canonical JSON of a projection or an error. */
export function serializeProjection(result: GroupProjection | DeriveError): string {
  return canonicalJson(result);
}
