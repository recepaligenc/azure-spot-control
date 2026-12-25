import type { SsoTenantAllowEntryV1 } from '@idlezero/contracts';
import { OidcError } from './oidc-provider.port';

/**
 * PURE multi-tenant tenant-pinning logic (AUTH-ARCHITECTURE §3b step 3, T3/T5). Multi-tenant SaaS: a validated
 * ID-token `tid` is accepted ONLY when it is on the per-org allow-list AND maps to an org. A `tid` NOT on the list
 * is REFUSED (no session, no side effect). This is the "allow-list alone is insufficient — the tid must MAP to the
 * org being accessed" rule (T5): the allow-list IS the tid→org map, so a resolved entry gives both the yes/no AND
 * the org the user lands in. No I/O — trivially unit-testable (§3.6).
 */

export interface ResolvedTenant {
  tid: string;
  orgId: string;
  jitPolicy: 'jit' | 'deny';
  jitRole: 'operator' | 'auditor' | 'finops';
}

/**
 * Resolve a token `tid` against the allow-list. Throws `oidc-tenant-not-allowed` (T3/T5) when the tid is absent —
 * fail-closed, never a default-allow. A duplicate tid in the list is a config error → also refuse (ambiguous org
 * mapping must never silently pick one). The default JIT role is the LEAST-privileged (`operator`, §5 fail-safe).
 */
export function resolveTenant(tid: string, allowList: SsoTenantAllowEntryV1[]): ResolvedTenant {
  const matches = allowList.filter((e) => e.tid === tid);
  if (matches.length === 0) {
    throw new OidcError('oidc-tenant-not-allowed', 'the sign-in tenant is not on this deployment\'s allow-list');
  }
  if (matches.length > 1) {
    // Ambiguous tid→org mapping is a misconfiguration; refuse rather than pick an arbitrary org (isolation, T5).
    throw new OidcError('oidc-tenant-not-allowed', 'the sign-in tenant maps to more than one org (config error) — refused');
  }
  const e = matches[0];
  if (!e.orgId) {
    throw new OidcError('oidc-tenant-not-allowed', 'the sign-in tenant has no org mapping (config error) — refused');
  }
  return {
    tid: e.tid,
    orgId: e.orgId,
    jitPolicy: e.jitPolicy,
    jitRole: e.jitRole ?? 'operator',
  };
}
