import type { MtAccount } from '../api';

/**
 * Connection state chips (concept A, GATE-B1 2026-07-04 — AUDIT F3/F5): ONE user-facing
 * state vocabulary derived from healthStatus, replacing the coarse tri-color that collapsed
 * {broken · expiring · unverified} into one orange "Fix". Pure — kept unit-testable (§3.6).
 */
export type ConnectionChip = { label: string; color: string };

export function connectionChip(a: Pick<MtAccount, 'health' | 'healthStatus' | 'healthDetail'>): ConnectionChip {
  switch (a.healthStatus) {
    case 'ok': return { label: 'connected', color: 'green' };
    case 'token-error': return { label: 'broken: sign-in', color: 'red' };
    case 'secret-expired': return { label: 'broken: secret expired', color: 'red' };
    case 'secret-expiring': return { label: 'expires soon', color: 'yellow' };
    case 'role-blocked': return { label: 'broken: role', color: 'orange' };
    // D4 (owner 2026-07-04): untracked spend is an ATTENTION state — yellow, never red (VMs stay manageable).
    case 'cost-blocked': return { label: 'attention: cost untracked', color: 'yellow' };
    case 'unchecked': return { label: 'unverified', color: 'blue' };
    default:
      // No categorical status (WIF / legacy rows): these ARE checked — a degraded row is a
      // KNOWN problem, never "unverified" (that conflation is exactly AUDIT F5).
      if (a.health === 'healthy') return { label: 'connected', color: 'green' };
      return { label: a.healthDetail || 'needs attention', color: a.health === 'down' ? 'red' : 'yellow' };
  }
}

/** State-matched row action (AUDIT F2/F3): repair ≠ verify ≠ administer. */
export type RowAction = 'fix' | 'verify' | 'manage';

export function rowAction(a: Pick<MtAccount, 'health' | 'healthStatus'>): RowAction {
  // Only an EXPLICIT 'unchecked' is "unverified"; a status-less unhealthy row is a known problem.
  const hs = a.healthStatus ?? (a.health === 'healthy' ? 'ok' : 'token-error');
  if (hs === 'token-error' || hs === 'secret-expired' || hs === 'role-blocked') return 'fix';
  if (hs === 'unchecked') return 'verify';
  // cost-blocked deliberately lands on MANAGE (design D4): VMs work — the affordance is the grant/ack
  // inside Manage → Verify access, not the credential-repair fix flow.
  return 'manage'; // ok + secret-expiring + cost-blocked: still works — maintenance, not repair
}

/**
 * The connection column (settled GATE-B decision: the granted role AT a scope IS the
 * connection). Cloud-aware: "VM Contributor" is Azure RBAC vocabulary — AWS/GCP rows get
 * cloud-neutral least-privilege wording (codex round-2: never Azure copy on foreign clouds).
 */
export function roleAtScope(a: Pick<MtAccount, 'cloud' | 'scopeRg' | 'source'>): string {
  if (a.cloud === 'azure' && a.source === 'express-app') return `Machine permissions @ ${a.scopeRg ? `rg “${a.scopeRg}”` : 'whole subscription'}`;
  if (a.cloud === 'azure') return `VM Contributor @ ${a.scopeRg ? `rg “${a.scopeRg}”` : 'whole subscription'}`;
  if (a.cloud === 'aws') return 'Least-privilege role @ AWS account';
  return 'Least-privilege role @ GCP project';
}

/** RBAC propagation window (wizard-v2 Round-3): a fresh role-block may be assignment lag. */
export const RBAC_LAG_WINDOW_MS = 5 * 60_000;

/**
 * List-level propagation state (AUDIT F4, GATE-B build wave): a role-blocked row FIRST SEEN
 * inside the lag window reads as propagation-in-progress, not a hard break. Session-scoped
 * (first-seen tracked client-side; the server-side blocked-at timestamp is the backend wave's
 * item) — never claims distinguishability, it times out into the honest "broken: role".
 */
/**
 * Propagation-retry window membership (pure — §3.6): which rows should the list auto re-probe every 30s?
 * - role-blocked rows: window opens AUTOMATICALLY at first sight (RBAC lag arc) — pre-existing behavior.
 * - cost-blocked rows: window opens ONLY after a MANUAL verify left the row cost-blocked with a GRANTABLE
 *   (forbidden) category (owner bug 2026-07-04 "verify hata alınca tekrar verify etmiyor": a just-granted
 *   cost role was never picked up). Auto-opening would hammer never-granted accounts forever; `unauthorized`
 *   is not grantable, so no window. Both windows share the RBAC lag bound.
 */
/**
 * Honest live-evidence predicates (design D9/codex): a probe marker counts ONLY under a CURRENT sign-in —
 * a failed sign-in preserves old OK stamps by omission, and that stale green may never pass as verified.
 */
export function signInOkNow(a: Pick<MtAccount, 'lastTokenOkAt' | 'healthStatus'>): boolean {
  return a.lastTokenOkAt != null && a.healthStatus !== 'token-error' && a.healthStatus !== 'secret-expired';
}
export function roleVerifiedNow(a: Pick<MtAccount, 'lastTokenOkAt' | 'healthStatus' | 'lastRoleOkAt' | 'lastRoleError'>): boolean {
  return signInOkNow(a) && a.lastRoleError == null && a.lastRoleOkAt != null;
}
export function costVerifiedNow(a: Pick<MtAccount, 'lastTokenOkAt' | 'healthStatus' | 'lastCostOkAt' | 'lastCostError' | 'lastCostRetryAt'>): boolean {
  return signInOkNow(a) && a.lastCostError == null && a.lastCostOkAt != null && a.lastCostRetryAt == null;
}

export function costRetryPending(a: Pick<MtAccount, 'lastCostRetryAt'>, nowMs = Date.now()): boolean {
  return a.lastCostRetryAt != null && Date.parse(a.lastCostRetryAt) > nowMs;
}

export function inRetryWindow(
  a: Pick<MtAccount, 'id' | 'healthStatus' | 'lastCostErrorCategory' | 'lastCostRetryAt'>,
  roleSinceMs: number | undefined,
  manualVerifyAtMs: number | undefined,
  nowMs: number,
): boolean {
  // the role arc applies only while the row IS role-blocked (a stale map entry on a resolved row must not probe)
  if (a.healthStatus === 'role-blocked' && roleSinceMs !== undefined && nowMs - roleSinceMs < RBAC_LAG_WINDOW_MS) return true;
  // The server skips only Cost Management during its deadline. Independent
  // machine-permission propagation can still be checked in its bounded window.
  if (costRetryPending(a, nowMs)) return false;
  return (
    a.healthStatus === 'cost-blocked' &&
    a.lastCostErrorCategory === 'forbidden' &&
    manualVerifyAtMs !== undefined &&
    nowMs - manualVerifyAtMs < RBAC_LAG_WINDOW_MS
  );
}

export function withPropagation(chip: ConnectionChip, blockedSinceMs: number | undefined, nowMs: number): ConnectionChip {
  if (blockedSinceMs === undefined) return chip;
  if (nowMs - blockedSinceMs < RBAC_LAG_WINDOW_MS) return { label: 'role blocked — propagating?', color: 'orange' };
  return chip;
}
