import { START_OPERATOR_ACTIONS, type StartOperatorAction } from '../../../contracts/src/start-operator-action';
// Pure backoff policy for repeated FAILED spot starts (S6 safety). The worker would otherwise retry a
// capacity/quota-blocked VM every tick (~60s) forever — hammering Azure + risking ARM throttling. Backoff
// spaces the retries out by the failure COUNT and CLASS. Kept pure (no I/O, time injected) so it is
// trivially unit-testable and debuggable (§3.6). NOTE: backoff only SLOWS retries — spot-only means we never
// stop trying (no on-demand fallback), so the VM still recovers on its own once capacity returns.

import { isOnDemandStartBlock } from '../azure/azure-error';
import { readPriority } from '../org/vm-priority';

export type FailureClass = 'capacity' | 'quota' | 'transient' | 'spot_price_too_low' | 'sku_region_unavailable' | StartOperatorAction | null;

// Classes that won't clear by FAST retry — the operator must act (raise quota / raise max-price / change SKU).
// Flagged immediately (failures may be 0) and polled on a flat slow cadence, never the capacity exponential.
const FLAT_POLL_CLASSES: readonly FailureClass[] = ['quota', 'spot_price_too_low', 'sku_region_unavailable', ...Object.keys(START_OPERATOR_ACTIONS) as StartOperatorAction[]];

/** Suppress re-issuing the SAME action while Azure's instance view catches up (eventual consistency). Shared
 *  by the worker (reconcile.service) and the dry-run (reconcile-plan) so they can't drift. */
export const ACTION_COOLDOWN_MS = 3 * 60 * 1000;

const BASE_MS = 60_000; // one reconcile tick
const CAP_MS = 30 * 60_000; // ceiling for capacity/transient backoff — 30 min
const QUOTA_MS = 30 * 60_000; // quota won't clear by retrying (operator must raise it) → poll slowly

/**
 * How long to wait after `failures` consecutive failed starts of class `cls` before the next attempt.
 * capacity/transient: exponential 1m, 2m, 4m, 8m, 16m, capped at 30m. quota: a flat 30m (a subscription
 * limit; retrying sooner is pointless, but we still poll in case the operator raised it).
 */
export function backoffIntervalMs(failures: number, cls: FailureClass): number {
  if (failures <= 0) return 0;
  if (FLAT_POLL_CLASSES.includes(cls)) return QUOTA_MS; // operator-action classes: a flat slow poll, not exponential
  return Math.min(BASE_MS * 2 ** (failures - 1), CAP_MS);
}

/**
 * True ⇒ the VM is still inside its backoff window and a start should be SKIPPED this tick. False when there
 * are no prior failures, no recorded attempt, or enough time has elapsed for the current interval.
 */
export function startBackoffActive(
  failures: number,
  lastAttemptAt: Date | null | undefined,
  now: Date,
  cls: FailureClass,
): boolean {
  const ends = backoffWindowEndsAt(failures, lastAttemptAt, cls);
  return ends !== null && now.getTime() < ends.getTime();
}

/**
 * When the current backoff window ends — the ONE effective-interval calculation behind both `startBackoffActive` and
 * the countdown the API reports, so they cannot disagree (codex 2026-10-21 R5-1: the countdown used the raw count, so a
 * flagged quota/price/SKU block with a count of 0 reported a deadline already in the past while 29 minutes remained).
 * The operator-action classes are flagged WITHOUT bumping the capacity streak (failures can be 0), so a flagged state
 * counts as ≥1 and the flat 30-minute poll applies; capacity/transient need a real failure count. Null = no window.
 */
export function backoffWindowEndsAt(failures: number, lastAttemptAt: Date | null | undefined, cls: FailureClass): Date | null {
  if (!lastAttemptAt) return null;
  const effective = FLAT_POLL_CLASSES.includes(cls) ? Math.max(failures, 1) : failures;
  const interval = backoffIntervalMs(effective, cls);
  return interval > 0 ? new Date(lastAttemptAt.getTime() + interval) : null;
}

/** The operator-action start classes a SPOT box can carry (capacity included: it is a real, still-useful diagnosis). */
const SPOT_START_CLASSES: readonly string[] = ['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable', ...Object.keys(START_OPERATOR_ACTIONS)];

/**
 * A start failure that says nothing new about WHY (a timeout, DNS, throttling — or a start Azure accepted that never
 * came up) must not erase the diagnosis already on record. Returns the recorded class when it is valid for this box's
 * kind — spot: capacity | quota | spot_price_too_low | sku_region_unavailable; on-demand: the three classes that exist
 * without a bid (`isOnDemandStartBlock`) — else null, and the caller records 'transient'. An unreadable priority keeps
 * nothing (fail closed to the generic class).
 */
export function keptStartClassOnTransient(
  priority: string | null | undefined,
  recorded: string | null | undefined,
): Exclude<FailureClass, 'transient' | null> | null {
  if (recorded == null) return null;
  const kind = readPriority(priority);
  if (kind === 'spot') return SPOT_START_CLASSES.includes(recorded) ? (recorded as Exclude<FailureClass, 'transient' | null>) : null;
  if (kind === 'ondemand') return isOnDemandStartBlock(recorded) ? recorded : null;
  return null;
}
