import type { AccountDoc } from '../repos/accounts.repo';
import { capabilityEvidenceFromAccount } from './capability-evidence';
import { isCapabilityEffective } from './capability-status';

/**
 * ONE rule for "will the reconcile worker power this account's boxes?" (2026-09-22). Three places ask it — the worker
 * itself, the box's "next tick" dry-run and the month-end forecast — and before this each answered it differently:
 * the dry-run first did not ask at all (domain pass DA4), then asked while discarding the evidence the worker would
 * run into (falsification F4); the forecast did not ask (F2). One function, so the three cannot drift apart again.
 */

/**
 * Power is effective for this account AFTER a list that succeeded this pass: that list proves read access now, so
 * the evidence gains a fresh `lastRoleOkAt` and loses any stale stored role rejection — exactly what the worker
 * evaluates (it only reaches this point when its sign-in check and list did not throw). Still honours an admin
 * switch-off (intent) and a confirmed denial (deniedAt).
 */
export function powerEffectiveAfterSuccessfulList(account: AccountDoc, now: Date = new Date()): boolean {
  return isCapabilityEffective({ ...capabilityEvidenceFromAccount(account), lastRoleOkAt: now, lastRoleErrorCategory: null }, 'power');
}

/**
 * What the worker will do with this account's boxes on its NEXT pass, judged from the stored record alone:
 *  - `no-account`: the box names no account in this organization — the worker walks accounts, so it never reaches it;
 *  - `failing`: the account's last sign-in or permission check failed (`lastError`, or a stored role rejection) — the
 *    worker's sign-in check or list is likely to throw and it abandons the account for that pass. Not a certainty (the
 *    grant may have been restored since), which is why it is its own state rather than `off`;
 *  - `on` / `off`: the power capability as the worker evaluates it after a successful list.
 */
export type WorkerPowerGate = 'on' | 'off' | 'failing' | 'no-account';

export function workerPowerGate(account: AccountDoc | null | undefined, now: Date = new Date()): WorkerPowerGate {
  if (!account) return 'no-account';
  if (account.lastError || account.lastRoleErrorCategory === 'forbidden' || account.lastRoleErrorCategory === 'unauthorized') return 'failing';
  return powerEffectiveAfterSuccessfulList(account, now) ? 'on' : 'off';
}
