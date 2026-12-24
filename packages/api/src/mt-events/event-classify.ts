/**
 * PURE domain — the Azure spot lifecycle classifier (design §6.2; DOMAIN §4 — DO NOT collapse the spot taxonomy).
 * Zero I/O: given a normalized provider event it returns ONE distinct LifecycleKind. Trivially unit-testable and
 * trivially debuggable (a reported misclassification reproduces with a fixture, no infra — §3.7 reproduce-by-test).
 *
 * The CARDINAL rule (codex M5/R2-M4): `evicted` is emitted ONLY with POSITIVE spot-preemption evidence — never
 * inferred from caller identity or a bare deallocate. A maintenance reboot, a host failure, an automation stop, or
 * the tool's own SP stopping the VM are each a DISTINCT kind, never relabeled "evicted" (which would false-alarm the
 * operator and pollute the per-SKU eviction-rate advisory, a spot decision input).
 */
// Imported from the contract's OWN file (relative) so this module compiles + unit-tests BEFORE the integration
// stage adds the re-export to packages/contracts/src/index.ts (avoids an index edit-collision — see the build report).
import type { LifecycleKind } from '../../../contracts/src/m5-event-ingestion';

/**
 * The allowlist of Azure reason strings that POSITIVELY mean a SPOT PREEMPTION (vs maintenance vs host-failure).
 *
 * ⚠️ BUILD-GATE (codex R2-M4 / GATE-A-adjacent): the EXACT authoritative reason strings are repo-external Azure
 * facts (Resource Health / Scheduled-Events / Activity-Log) that must be CONFIRMED by the domain expert / live
 * Azure (design §12 Q4) — they are NOT inferable from this repo. This named, fixture-tested allowlist is the seam:
 * until the owner confirms it, an ambiguous platform deallocate classifies as `unknown-platform-deallocate`
 * (needs-review, never alarmed). The rest of the pipeline (auth, dedupe, gate, the other kinds, the feed) is
 * independent of this list and fully buildable now. EXTEND/CORRECT this list at GATE-B, do not guess silently.
 */
export const SPOT_PREEMPTION_REASONS: readonly string[] = [
  'preempted',
  'spoteviction',
  'spot eviction',
  'virtualmachinepreempted',
] as const;

const PREEMPTION_SET = new Set(SPOT_PREEMPTION_REASONS.map((r) => r.toLowerCase()));

/** Maintenance/redeploy/repair reasons — distinct from preemption (NOT an eviction). */
const MAINTENANCE_REASONS = new Set(['platformmaintenance', 'maintenance', 'redeploy', 'repair', 'hostreboot']);

/** Host hardware-failure reasons — distinct from preemption (NOT an eviction). */
const HOST_FAILURE_REASONS = new Set(['hostfailure', 'unexpectedhostfailure', 'nodefailure']);

/** True iff `reason` is in the confirmed spot-preemption allowlist (case-insensitive, fail-closed on blank/nullish). */
export function isSpotPreemptionReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return PREEMPTION_SET.has(reason.trim().toLowerCase());
}

/** Who deallocated the VM, as resolved by the adapter from the Activity-Log caller (used to split deallocate kinds). */
export type CallerKind = 'platform' | 'tool-sp' | 'customer' | 'unknown';

/**
 * The adapter-normalized Azure event — the classifier's PURE input. The ProviderEventAdapter maps the raw provider
 * payload (Activity-Log / Resource-Health / Scheduled-Events) into this; the classifier never sees raw payload.
 */
export interface NormalizedAzureEvent {
  operation: string; // e.g. Microsoft.Compute/virtualMachines/deallocate/action
  status: string; // Succeeded | Failed | Started | ...
  resourceHealthReason: string | null; // the Resource-Health / Scheduled-Events reason annotation (null if none)
  callerKind: CallerKind; // who triggered it (platform | tool-sp | customer | unknown)
  vmPriority: string; // the live VM priority ('spot' | 'regular') — eviction is spot-only
  vmEvictionPolicy?: string | null; // Deallocate | Delete
  livePowerState: string; // the live power state read back from ARM (deallocated | running | ...)
}

/** Map an Azure operation name to its action verb (deallocate | start | delete | unknown). Hostile-safe. */
function operationVerb(operation: string): 'deallocate' | 'start' | 'delete' | 'unknown' {
  const op = (operation ?? '').toLowerCase();
  if (op.includes('/deallocate/')) return 'deallocate';
  if (op.includes('/start/')) return 'start';
  if (op.includes('/delete/') || op.endsWith('/delete')) return 'delete';
  // a bare power-off (stop) is treated like a deallocate transition for classification purposes
  if (op.includes('/poweroff/')) return 'deallocate';
  return 'unknown';
}

/**
 * Classify a normalized Azure lifecycle event into ONE distinct kind. NEVER throws on hostile input — an
 * unrecognized/garbage operation or a failed action falls through to `unknown` (surfaced, never silently dropped).
 */
export function classifyAzureLifecycle(e: NormalizedAzureEvent): LifecycleKind {
  const verb = operationVerb(e.operation);
  const ok = (e.status ?? '').toLowerCase() === 'succeeded';

  if (verb === 'delete' && ok) return 'deleted';
  if (verb === 'start' && ok) return 'started';

  if (verb === 'deallocate' && ok) {
    const reason = e.resourceHealthReason;
    const reasonLc = reason ? reason.trim().toLowerCase() : '';
    const isSpot = (e.vmPriority ?? '').toLowerCase() === 'spot';
    const isDeallocated = (e.livePowerState ?? '').toLowerCase() === 'deallocated';

    // EVICTION — only with POSITIVE preemption evidence AND a spot VM AND actually deallocated (codex M5/R2-M4).
    if (isSpot && isDeallocated && isSpotPreemptionReason(reason)) return 'evicted';

    // distinct platform reasons that are NOT eviction
    if (MAINTENANCE_REASONS.has(reasonLc)) return 'platform-maintenance';
    if (HOST_FAILURE_REASONS.has(reasonLc)) return 'host-failure';

    // split the remaining deallocate by WHO did it
    if (e.callerKind === 'tool-sp') return 'tool-stopped';
    if (e.callerKind === 'customer') return 'externally-stopped';

    // a platform-caller deallocate with NO recognized reason — needs review, NEVER alarmed as eviction (§1.2)
    if (e.callerKind === 'platform') return 'unknown-platform-deallocate';

    return 'deallocated';
  }

  return 'unknown';
}
