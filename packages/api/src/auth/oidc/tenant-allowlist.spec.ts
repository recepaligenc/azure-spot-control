import { resolveTenant } from './tenant-allowlist';
import { OidcError } from './oidc-provider.port';
import type { SsoTenantAllowEntryV1 } from '@idlezero/contracts';

const list: SsoTenantAllowEntryV1[] = [
  { tid: 't-eng', orgId: 'o-eng', jitPolicy: 'jit', jitRole: 'operator' },
  { tid: 't-fin', orgId: 'o-fin', jitPolicy: 'deny' },
];

describe('resolveTenant (multi-tenant tenant pin — T3/T5)', () => {
  it('resolves an allowed tid → its org + JIT policy + role', () => {
    expect(resolveTenant('t-eng', list)).toEqual({ tid: 't-eng', orgId: 'o-eng', jitPolicy: 'jit', jitRole: 'operator' });
  });

  it('defaults the JIT role to the least-privileged operator when omitted', () => {
    expect(resolveTenant('t-fin', list)).toEqual({ tid: 't-fin', orgId: 'o-fin', jitPolicy: 'deny', jitRole: 'operator' });
  });

  it('REFUSES a tid NOT on the allow-list → oidc-tenant-not-allowed (fail-closed, no default-allow)', () => {
    try { resolveTenant('t-attacker', list); fail('should throw'); }
    catch (e) { expect((e as OidcError).code).toBe('oidc-tenant-not-allowed'); }
  });

  it('REFUSES against an EMPTY allow-list (no tenant may sign in)', () => {
    try { resolveTenant('t-eng', []); fail('should throw'); }
    catch (e) { expect((e as OidcError).code).toBe('oidc-tenant-not-allowed'); }
  });

  it('REFUSES an AMBIGUOUS tid mapping to two orgs (config error, never picks one — isolation)', () => {
    const ambiguous: SsoTenantAllowEntryV1[] = [
      { tid: 't-dup', orgId: 'o-a', jitPolicy: 'jit' },
      { tid: 't-dup', orgId: 'o-b', jitPolicy: 'jit' },
    ];
    try { resolveTenant('t-dup', ambiguous); fail('should throw'); }
    catch (e) { expect((e as OidcError).code).toBe('oidc-tenant-not-allowed'); }
  });
});
