/**
 * PURE evaluator transition decision (§3.6, O12 — zero I/O). The evaluator (§3.1) emits a notification on a
 * TRANSITION ONLY, with PER-SUBJECT hysteresis (a verdict / a box's drift kind must hold for N consecutive evals)
 * + dedupe (a re-eval of the same settled verdict/box-kind is a no-op). State is PER SUBJECT — an SLO row per
 * kind, a drift row per (accountId, boxAzureId) — NEVER a fleet fingerprint (codex MAJOR #5), so an A→A+B→B
 * churn yields exactly "A" then "B", never a re-alarm of the unchanged box, and one box's recovery is never
 * masked by another's drift. Reproducible offline (§3.7).
 */
import type { DriftKind, ObservabilityTransition, SloVerdict } from '../../../../contracts/src/m11-observability';

/** N consecutive evals a subject's new state must hold before it flips the notification state (anti-flap). */
export const HYSTERESIS_N = 2;

/** The dedupe/hysteresis state for ONE subject (an SLO kind | a per-box drift). `last` = the last SETTLED value. */
export interface SubjectState {
  last: string | null; // the last verdict (SLO) / drift kind (drift) we NOTIFIED on — null before the first settle
  consecutive: number; // how many consecutive evals the CURRENT pending observation has held
  pending?: string | null; // the candidate value being counted toward hysteresis (codex MAJOR #6 — must be tracked
                           // per OBSERVED value, so healthy→breaching→degraded never settles degraded on tick 2)
}

export interface TransitionDecision {
  emit: ObservabilityTransition | null; // the notification to fire (null = no-op this eval)
  nextState: SubjectState;
}

/** SLO verdicts that count as a "problem" (a crossing INTO one fires; a crossing OUT recovers). */
const SLO_ALARM: Record<SloVerdict, boolean> = { healthy: false, degraded: true, breaching: true, unknown: false };

/** Drift kinds that count as a surfaced external mutation (a crossing INTO one fires; OUT recovers). */
function driftAlarms(kind: DriftKind): boolean {
  return kind === 'left-managed' || kind === 'power-drift' || kind === 'external-resize' || kind === 'tag-intent-drift' || kind === 'unknown';
}

/**
 * Generic transition core: an observation that DIFFERS from the last-settled value must hold for N evals before
 * it settles + (maybe) emits. `isAlarm(obs)` decides whether settling INTO `obs` fires (and which transition) or
 * RECOVERS; a settle into a non-alarm value from an alarm value is a recovery. A no-change observation resets the
 * hysteresis counter and never re-emits (dedupe).
 */
function decide(
  obs: string,
  prev: SubjectState,
  isAlarm: (v: string) => boolean,
  alarmTransition: (v: string) => ObservabilityTransition | null,
): TransitionDecision {
  if (obs === prev.last) {
    // already settled on this value → dedupe no-op; clear any pending candidate (no change in flight)
    return { emit: null, nextState: { last: prev.last, consecutive: 0, pending: null } };
  }
  // Track the hysteresis counter PER OBSERVED candidate (codex MAJOR #6): a DIFFERENT candidate than the one we
  // were counting restarts the count at 1, so healthy→breaching→degraded never settles `degraded` on tick 2 —
  // each candidate must hold N consecutive evals on its OWN before it settles.
  const samePending = prev.pending != null && prev.pending === obs;
  const consecutive = samePending ? prev.consecutive + 1 : 1;
  if (consecutive < HYSTERESIS_N) {
    return { emit: null, nextState: { last: prev.last, consecutive, pending: obs } };
  }
  // the candidate has held N consecutive evals → settle on it
  const settled: SubjectState = { last: obs, consecutive: 0, pending: null };
  const wasAlarming = prev.last != null && isAlarm(prev.last);
  if (isAlarm(obs)) {
    return { emit: alarmTransition(obs), nextState: settled };
  }
  // settled into a NON-alarm value: a recovery iff we were previously alarming; else silent (e.g. first healthy)
  return { emit: wasAlarming ? 'recovered' : null, nextState: settled };
}

export function decideSloTransition(verdict: SloVerdict, prev: SubjectState): TransitionDecision {
  return decide(
    verdict,
    prev,
    (v) => SLO_ALARM[v as SloVerdict] ?? false,
    (v) => (v === 'breaching' ? 'breaching' : v === 'degraded' ? 'degraded' : null),
  );
}

export function decideDriftTransition(kind: DriftKind, prev: SubjectState): TransitionDecision {
  return decide(
    kind,
    prev,
    (v) => driftAlarms(v as DriftKind),
    () => 'external-mutation',
  );
}
