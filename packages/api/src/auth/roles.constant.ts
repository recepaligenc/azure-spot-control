// The closed set of roles. Single source of truth for validation (DTOs/services)
// and the RBAC matrix. Keep in sync with the web mock's roles.ts.
export const ROLES = ['admin', 'operator', 'finops', 'auditor'] as const;
export type Role = (typeof ROLES)[number];

export function isRole(v: string): v is Role {
  return (ROLES as readonly string[]).includes(v);
}
