/**
 * PURE per-VM reconcile plan for the MULTI-TENANT worker (§3.6 — no I/O). Composes the three existing pure
 * pieces in one place so the worker orchestration carries no decision logic of its own:
 *
 *   1. the ORG-ISOLATION gate  (vmBelongsToOrgAccount) — does this VM belong to the reconciling account's org?
 *   2. effective INTENT        (effectiveDesired)      — override > schedule > default(stopped)
 *   3. the power ACTION         (decideAction)          — converge powerState toward the intent
 *
 * The gate is authoritative and FAILS CLOSED: only a VM that passes the org+name gate gets an intent/action;
 * everything else is rejected with a reason (diagnosability §3.7), and the worker leaves it untouched. This is
 * the safety core of the worker cut-over — in a shared subscription it is the ONLY thing standing between one
 * org's worker and another org's VM.
 */
import { Action, Now, decideAction, effectiveDesired, type EffectiveDesired } from '../../reconcile-shared/desired-state';
import { OrgGateResult, vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import type { ManagedVm } from '../../azure/vm-tags';

export interface VmReconcilePlan {
  /** The org-isolation gate verdict — `ok:false` ⇒ the worker MUST NOT mirror or power this VM. */
  gate: OrgGateResult;
  /** Effective intent — present only when the gate passed. */
  eff?: EffectiveDesired;
  /** The power action to converge toward the intent — present only when the gate passed. */
  action?: Action;
}

/**
 * Decide what the org's worker should do with a single freshly-read VM.
 * @param vm           a fresh ManagedVm (tags + powerState) read for the reconciling account
 * @param accountNonce the reconciling account's spOrgNonce (the per-org isolation key)
 * @param namePrefix   optional MANAGED_NAME_PREFIX gate (applied only after the org checks pass)
 * @param now          current time in the schedule timezone (drives schedule/override intent)
 */
export function planVmReconcile(vm: ManagedVm, accountNonce: string, namePrefix: string | undefined, now: Now): VmReconcilePlan {
  const gate = vmBelongsToOrgAccount({ name: vm.name, tags: vm.tags }, accountNonce, namePrefix || undefined);
  if (!gate.ok) return { gate };
  const eff = effectiveDesired(vm.tags, now);
  const action = decideAction(eff.desired, vm.powerState);
  return { gate, eff, action };
}
