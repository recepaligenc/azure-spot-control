import type { VmPlan } from '@idlezero/contracts';
import { TAG, type PowerState, type DesiredState } from '../azure/vm-tags';
import { decideAction, effectiveOverride } from './desired-state';
import { onDemandStartBlockReason, startBlockReason } from '../azure/azure-error';
import { startBackoffActive, ACTION_COOLDOWN_MS, type FailureClass } from './reconcile-backoff';
import { readPriority } from '../org/vm-priority';

export interface PlanInput {
  desiredState: string | null;
  powerState: string;
  manualOverride: string | null;
  /** The `manualOverrideUntil` tag ('' / absent = sticky). Read WITH `manualOverride` through the one shared expiry rule
   *  (`effectiveOverride`): a bounded override that has passed is labelled by what governs now, the schedule. */
  manualOverrideUntil?: string | null;
  scheduleEnabled: boolean;
  capacityBlocked: boolean;
  quotaBlocked: boolean;
  spotStartFailures: number;
  lastStartError: string | null;
  lastAction: string | null; // 'start' | 'deallocate' | null — for the cooldown check (must match the worker)
  lastActionAt: Date | null;
  /** The last start Azure accepted while the box has not been observed running (absent/null otherwise). The worker
   *  counts such a box that is still down as a failed start instead of applying the backoff window (converge). */
  startAcceptedAt?: Date | null;
  evictedAt: Date | null;
  lastSeenAt: Date; // mirror freshness → disclosed as `asOf`
  /**
   * The box's pricing. An ON-DEMAND box has no spot capacity to wait for and no bid to raise, so its sentences come
   * from `onDemandStartBlockReason` (same-model falsification T7, 2026-09-22: an on-demand box was told "Azure could not
   * allocate spot capacity"). Absent is read as spot, the product's default. Read through `readPriority` — the mirror
   * spells an on-demand box 'on-demand' at create and 'ondemand' after the worker's first pass (domain pass DA2).
   */
  priority?: string | null;
  /**
   * Whether the worker will power this box at all (domain pass DA4; falsification F3/F4). `on` / `off` / `failing` /
   * `no-account` come from the ONE shared rule (org/capabilities/worker-power-gate.ts). `quarantined`: the box left the
   * org's managed set and the worker only walks the live managed list. `creating`: a reservation Azure has not created
   * yet. `unknown`: the account could not be read. REQUIRED, not optional: a caller that forgot it would otherwise be
   * told the worker will act on a box it never touches.
   */
  powerGate: 'on' | 'off' | 'failing' | 'no-account' | 'unknown' | 'quarantined' | 'creating';
}

/**
 * The operator sentence for a stored start-block class, in the box's own terms. A class that cannot happen to this
 * kind of box (a max-price bid on an on-demand box) has no sentence and returns null.
 */
function blockSentence(code: string | null, onDemand: boolean): string | null {
  return onDemand ? onDemandStartBlockReason(code) : startBlockReason(code);
}

/**
 * WHICH block a past-backoff retry is retrying, named by its class (T8). Only quota and capacity were ever named here;
 * a max-price or unavailable-size block showed no context, or was put down to an old eviction — DOMAIN §4 says the
 * four are distinct because their remedies are.
 */
const RETRY_CONTEXT: Record<string, string> = {
  quota: ' (retrying a quota-blocked start)',
  capacity: ' (retrying a capacity-blocked start)',
  spot_price_too_low: ' (retrying a start the max-price bid blocked — it will not succeed while the spot price stays above the bid)',
  sku_region_unavailable: ' (retrying a start this size is not offered for here — it will not succeed until the size or region changes)',
};

/**
 * DRY-RUN: what the worker would do for one VM on the next tick, purely from the mirror (no Azure call). It
 * mirrors the worker's EXACT order (reconcile.service.runOne): decideAction(desired,power) → inCooldown →
 * backoff → act. CRITICAL (codex): quota/capacity are FAILURE OUTCOMES of a past attempt, NOT pre-action
 * gates — the worker re-issues a start once its BACKOFF window expires, so a blocked VM past backoff has
 * willAct=true (the blocked class is shown only as CONTEXT in the reason). The result is `asOf` the mirror;
 * the live next tick can differ (stale power / changed tags / expired override / schedule rollover).
 */
export function explainPlan(vm: PlanInput, now: Date): VmPlan {
  const asOf = vm.lastSeenAt.toISOString();
  const desired: DesiredState | null = vm.desiredState === 'running' || vm.desiredState === 'stopped' ? vm.desiredState : null;
  const raw = desired ? decideAction(desired, vm.powerState as PowerState) : 'none';
  const action: VmPlan['action'] = raw === 'deallocate' ? 'stop' : raw;
  const override = effectiveOverride(
    { [TAG.manualOverride]: vm.manualOverride ?? '', [TAG.manualOverrideUntil]: vm.manualOverrideUntil ?? '' },
    now.getTime(),
  );
  const why =
    override === 'run'
      ? 'manual override: run'
      : override === 'stop'
        ? 'manual override: stop'
        : vm.scheduleEnabled
          ? 'schedule'
          : 'scale-to-zero default';
  const base = { desired, actual: vm.powerState, asOf };

  // Boxes the worker never visits at all — before any "steady" or "will" claim, which would both be about a box it
  // does not manage (falsification F3: a box still being created was told "will STOP").
  if (vm.powerGate === 'creating') return { ...base, action: 'none', willAct: false, reason: 'being created — the worker takes it over once Azure has created it' };
  if (vm.powerGate === 'quarantined') return { ...base, action: 'none', willAct: false, reason: 'not managed — this box left management (tag removed or deleted outside), so the worker neither starts nor stops it' };

  if (action === 'none') return { ...base, action, willAct: false, reason: `steady — ${why}` };

  /**
   * THE WORKER'S OTHER GATES, in its own order (mt-reconcile.service: an unknown priority, then the power capability,
   * then converge's cooldown and backoff). Until DA4 (2026-09-22) this dry-run knew only the last two, so a box the
   * worker only mirrors was shown "Start it" — a promise about a box that will not move.
   */
  const kind = vm.priority == null ? 'spot' : readPriority(vm.priority);
  if (kind === null) {
    return { ...base, action, willAct: false, reason: `held — this box's type (spot or on-demand) could not be read, so the worker mirrors it and never powers it` };
  }
  if (vm.powerGate === 'off') {
    return { ...base, action, willAct: false, reason: `held — power control is off for this box's cloud account (switched off, or Azure refused it), so the worker only mirrors it` };
  }
  if (vm.powerGate === 'no-account') {
    return { ...base, action, willAct: false, reason: `held — this box's cloud account is no longer in this organization, so the worker never reaches it` };
  }
  if (vm.powerGate === 'failing') {
    return { ...base, action, willAct: false, reason: `unknown — this box's cloud account failed its last sign-in or permission check, so the worker may skip it until that recovers` };
  }
  if (vm.powerGate !== 'on') {
    return { ...base, action, willAct: false, reason: `unknown — this box's cloud account could not be read, so whether the worker may power it cannot be said` };
  }

  // 1) cooldown — the worker skips re-issuing the SAME action within ~3min of lastActionAt (eventual consistency)
  const inCooldown = vm.lastAction === raw && vm.lastActionAt != null && now.getTime() - vm.lastActionAt.getTime() < ACTION_COOLDOWN_MS;
  if (inCooldown) return { ...base, action, willAct: false, reason: `cooldown — a recent ${action} is still settling` };

  if (action === 'start') {
    // 1b) an accepted start that left the box down: the worker does not apply the backoff window to it — it records
    // the start as failed (under the class on record, else 'transient') and the NEXT tick runs the backoff gate on
    // the new count. So the next step is that recording, not a backoff skip and not a fresh Azure start.
    if (vm.startAcceptedAt) {
      return {
        ...base,
        action,
        willAct: true,
        reason: `the last accepted start never brought the box up — the worker records it as a failed start next, then spaces the retries out`,
      };
    }
    // 2) backoff — THIS is the worker's actual start suppression (quota/capacity are just the failure class)
    if (vm.lastStartError && startBackoffActive(vm.spotStartFailures, vm.lastActionAt, now, vm.lastStartError as FailureClass)) {
      /**
       * NAME THE CLASS, because the remedy differs (DOMAIN §4: never collapse the failure modes).
       *
       * This read `vm.quotaBlocked ? 'quota — raise the limit' : 'no spot capacity'` until 2026-09-19, which told a
       * price-blocked or SKU-blocked operator to wait for capacity — the one action that cannot help them. It was
       * invisible because nothing rendered the dry-run; putting it on the box screen is what surfaced it.
       *
       * The wording is NOT written again here: `startBlockReason` is the canonical per-class operator sentence and
       * the box list already uses it, so a second copy beside it would be the next thing to drift out of step.
       * `quotaBlocked` stays as the fallback for a row whose class was never stored but whose quota flag was — and
       * even that fallback goes THROUGH the same function rather than repeating its sentence.
       */
      const onDemand = kind === 'ondemand';
      const ctx = blockSentence(vm.lastStartError, onDemand) ?? blockSentence(vm.quotaBlocked ? 'quota' : 'capacity', onDemand)!;
      return { ...base, action, willAct: false, reason: `backing off after ${vm.spotStartFailures} failed start(s) — ${ctx}` };
    }
    // past backoff (or never failed) ⇒ the worker WILL retry, even if it was previously blocked
    // The RECORDED class first — it says which of the four blocks this is; the flags are the fallback for a row whose
    // class was never stored; an old eviction is context only when no start block explains the retry.
    const recorded = vm.lastStartError && RETRY_CONTEXT[vm.lastStartError] && !(kind === 'ondemand' && vm.lastStartError === 'spot_price_too_low')
      ? RETRY_CONTEXT[vm.lastStartError] : null;
    const ctx = recorded ?? (vm.quotaBlocked ? RETRY_CONTEXT.quota : vm.capacityBlocked ? RETRY_CONTEXT.capacity : vm.evictedAt ? ' (recovering from an eviction)' : '');
    return { ...base, action, willAct: true, reason: `will START — ${why}${ctx}` };
  }

  return { ...base, action, willAct: true, reason: `will STOP — ${why}` };
}
