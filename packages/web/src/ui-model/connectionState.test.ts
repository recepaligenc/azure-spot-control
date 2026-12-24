import { describe, expect, it } from 'vitest';
import { RBAC_LAG_WINDOW_MS, connectionChip, costVerifiedNow, inRetryWindow, roleAtScope, rowAction, withPropagation } from './connectionState';

// AUDIT F3/F5: {broken · expiring · unverified} must NOT collapse into one state/action.
describe('connectionChip — one user-facing state vocabulary', () => {
  it('maps each healthStatus to a distinct chip', () => {
    expect(connectionChip({ health: 'healthy', healthStatus: 'ok', healthDetail: '' }).label).toBe('connected');
    expect(connectionChip({ health: 'down', healthStatus: 'token-error', healthDetail: '' }).label).toBe('broken: sign-in');
    expect(connectionChip({ health: 'down', healthStatus: 'secret-expired', healthDetail: '' }).label).toBe('broken: secret expired');
    expect(connectionChip({ health: 'degraded', healthStatus: 'secret-expiring', healthDetail: '' }).label).toBe('expires soon');
    expect(connectionChip({ health: 'down', healthStatus: 'role-blocked', healthDetail: '' }).label).toBe('broken: role');
    expect(connectionChip({ health: 'degraded', healthStatus: 'unchecked', healthDetail: '' }).label).toBe('unverified');
  });
  it('a status-less unhealthy row is a KNOWN problem, never "unverified" (AUDIT F5)', () => {
    expect(connectionChip({ health: 'healthy', healthStatus: undefined, healthDetail: '' }).label).toBe('connected');
    // WIF/legacy rows carry no categorical status — show the known problem, colored by severity
    expect(connectionChip({ health: 'degraded', healthStatus: undefined, healthDetail: 'Cost-reader missing' }))
      .toEqual({ label: 'Cost-reader missing', color: 'yellow' });
    expect(connectionChip({ health: 'down', healthStatus: undefined, healthDetail: '' }))
      .toEqual({ label: 'needs attention', color: 'red' });
    expect(rowAction({ health: 'degraded', healthStatus: undefined })).toBe('fix');
  });
});

describe('rowAction — repair ≠ verify ≠ administer (AUDIT F2/F3)', () => {
  it('broken states get Fix; unverified gets Verify; healthy AND expiring get Manage (maintenance, not repair)', () => {
    expect(rowAction({ health: 'down', healthStatus: 'token-error' })).toBe('fix');
    expect(rowAction({ health: 'down', healthStatus: 'secret-expired' })).toBe('fix');
    expect(rowAction({ health: 'down', healthStatus: 'role-blocked' })).toBe('fix');
    expect(rowAction({ health: 'degraded', healthStatus: 'unchecked' })).toBe('verify');
    expect(rowAction({ health: 'healthy', healthStatus: 'ok' })).toBe('manage');
    expect(rowAction({ health: 'degraded', healthStatus: 'secret-expiring' })).toBe('manage');
  });
});

describe('roleAtScope — the connection column (settled role@scope decision)', () => {
  it('renders the granted role at its scope — cloud-aware (Azure RBAC copy never leaks to AWS/GCP)', () => {
    expect(roleAtScope({ cloud: 'azure', scopeRg: 'spot-rg' })).toBe('VM Contributor @ rg “spot-rg”');
    expect(roleAtScope({ cloud: 'azure', scopeRg: null as unknown as undefined })).toBe('VM Contributor @ whole subscription');
    expect(roleAtScope({ cloud: 'aws', scopeRg: undefined })).toBe('Least-privilege role @ AWS account');
    expect(roleAtScope({ cloud: 'gcp', scopeRg: undefined })).toBe('Least-privilege role @ GCP project');
  });
});

describe('withPropagation — RBAC lag window as list-level state (AUDIT F4 build wave)', () => {
  const broken = { label: 'broken: role', color: 'orange' };
  it('inside the window a role-blocked chip reads propagation-in-progress', () => {
    expect(withPropagation(broken, 1_000, 1_000 + 60_000)).toEqual({ label: 'role blocked — propagating?', color: 'orange' });
  });
  it('past the window it times out into the honest broken chip (no fake hope)', () => {
    expect(withPropagation(broken, 1_000, 1_000 + RBAC_LAG_WINDOW_MS + 1)).toEqual(broken);
  });
  it('rows never seen blocked pass through untouched', () => {
    expect(withPropagation(broken, undefined, 5)).toEqual(broken);
  });
});


// BUG-2 (owner 2026-07-04): the propagation-retry window — pure membership rules.
describe('inRetryWindow (cost-grant + role-lag propagation windows)', () => {
  const now = 1_000_000_000;
  const costRow = { id: 'c1', healthStatus: 'cost-blocked' as const, lastCostErrorCategory: 'forbidden' as const };
  it('a cost wait stops cost retries but permits independent bounded role propagation checks', () => {
    const lastCostRetryAt = new Date(now + 60_000).toISOString();
    expect(inRetryWindow({ ...costRow, lastCostRetryAt }, undefined, now - 1000, now)).toBe(false);
    expect(inRetryWindow({ ...costRow, lastCostRetryAt, healthStatus: 'role-blocked' }, now - 1000, undefined, now)).toBe(true);
    expect(inRetryWindow({ ...costRow, lastCostRetryAt, healthStatus: 'role-blocked' }, now - RBAC_LAG_WINDOW_MS - 1, undefined, now)).toBe(false);
  });
  it('cost-blocked(forbidden) + a MANUAL verify inside the bound → in window', () => {
    expect(inRetryWindow(costRow, undefined, now - 1000, now)).toBe(true);
  });
  it('NO manual verify → never auto-hammers a never-granted account', () => {
    expect(inRetryWindow(costRow, undefined, undefined, now)).toBe(false);
  });
  it('unauthorized is not grantable → no window even after a manual verify', () => {
    expect(inRetryWindow({ ...costRow, lastCostErrorCategory: 'unauthorized' as const }, undefined, now - 1000, now)).toBe(false);
  });
  it('the window is BOUNDED (~5min) — fresh probes bypass the negative cache, so this bound is the hammer-guard', () => {
    expect(inRetryWindow(costRow, undefined, now - 6 * 60_000, now)).toBe(false);
  });
  it('role arc: requires the row to STILL be role-blocked (a stale map entry on a resolved row must not probe)', () => {
    const roleRow = { id: 'r1', healthStatus: 'role-blocked' as const };
    expect(inRetryWindow(roleRow, now - 1000, undefined, now)).toBe(true);
    expect(inRetryWindow({ id: 'r1', healthStatus: 'ok' as const }, now - 1000, undefined, now)).toBe(false);
  });
});

describe('current cost evidence during provider backoff', () => {
  it.each(['2099-01-01T00:00:00Z', '2000-01-01T00:00:00Z'])('retains an unverified verdict until a real probe clears retry metadata: %s', lastCostRetryAt => {
    const row = { healthStatus: 'ok' as const, lastTokenOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z', lastCostError: null };
    expect(costVerifiedNow({ ...row, lastCostRetryAt })).toBe(false);
    expect(costVerifiedNow({ ...row, lastCostRetryAt: null })).toBe(true);
  });
});
