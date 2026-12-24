// Mock RBAC (PROTOTYPE-PLAN §3): a role switcher drives what the UI can view/edit.
export type Role = 'admin' | 'operator' | 'finops' | 'auditor';

export const ROLES: Role[] = ['admin', 'operator', 'finops', 'auditor'];

export type Capability =
  | 'vm.power' // start/stop/schedule
  | 'vm.lifecycle' // create/delete/resize (gated)
  | 'accounts.manage'
  | 'budget.edit'
  | 'finance.view' // see per-account real financial overview (sensitive)
  | 'settings.edit'
  | 'users.manage'
  | 'audit.view' // read the global activity log (oversight only — exposes all actors' actions)
  | 'governance.read'; // see the unmanaged/existing-VM report (GAP-CONN A1: admin + finops + auditor; adopt stays vm.lifecycle)

const MATRIX: Record<Role, Capability[]> = {
  admin: ['vm.power', 'vm.lifecycle', 'accounts.manage', 'budget.edit', 'finance.view', 'settings.edit', 'users.manage', 'audit.view', 'governance.read'],
  operator: ['vm.power'],
  finops: ['budget.edit', 'finance.view', 'governance.read'],
  auditor: ['finance.view', 'audit.view', 'governance.read'], // read-only oversight of spend + activity + fleet
};

let current: Role = (localStorage.getItem('mock.role') as Role) || 'admin';

export function getRole(): Role {
  return current;
}
export function setRole(r: Role): void {
  current = r;
  localStorage.setItem('mock.role', r);
}
/**
 * The PLATFORM admin — the host operator — is a GLOBAL role, separate from the org role above, exactly as in the real
 * system (`users.role` is 'admin' | 'operator'; the org role comes from the org context). The mock used to return the
 * ORG role from /auth/me, so every mock "admin" was silently also the platform operator and saw the Platform console,
 * while the platform reads answered 403 for every role. Its own switch, off by default, removes both halves of that
 * contradiction: no host data reaches an org admin, and the console is demoable (and auditable) when asked for.
 */
let platformAdmin = localStorage.getItem('mock.platformAdmin') === '1';
export function getPlatformAdmin(): boolean {
  return platformAdmin;
}
export function setPlatformAdmin(on: boolean): void {
  platformAdmin = on;
  localStorage.setItem('mock.platformAdmin', on ? '1' : '0');
}

export function can(cap: Capability, role: Role = current): boolean {
  return MATRIX[role].includes(cap);
}
