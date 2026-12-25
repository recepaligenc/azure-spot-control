import { Injectable } from '@nestjs/common';
import type { SsoConfigV1, SsoTenantAllowEntryV1 } from '@idlezero/contracts';
import { personalSignInEnabled } from './personal-sign-in';

/**
 * The per-deployment SSO config source (AUTH-ARCHITECTURE §7-W3). Reversible + coexisting with local login:
 * `AUTH_SSO_ENABLED=true` turns SSO on; anything else ⇒ disabled ⇒ local-only (§3b step 6). This is OPERATOR
 * config, read from env (a settings-doc source can replace this service later without touching callers — §3.6
 * small named seam). Everything here is NON-SECRET (client id / authority / redirect / the tid→org allow-list);
 * the Entra client SECRET (a confidential-client secret, W3-live) is NOT part of W3 and never read here.
 *
 * The tenant allow-list is env-encoded as `tid:orgId[:jitPolicy[:jitRole]]` entries, comma/semicolon separated —
 * e.g. `AUTH_SSO_TENANT_ALLOWLIST="t-aaa:o-eng:jit:operator,t-bbb:o-fin:deny"`. Malformed entries are DROPPED (a
 * bad row must never widen access), so an empty/garbage list ⇒ no tenant may sign in (fail-closed, T5).
 */
@Injectable()
export class SsoConfigService {
  /** Personal Microsoft sign-in (decision D14). Delegates to the ONE pure rule so the session guard, which cannot take
   *  a new constructor dependency, reads exactly the same answer. */
  personalSignInEnabled(): boolean {
    return personalSignInEnabled();
  }

  /** True when SSO is enabled for this deployment (the reversible master switch). */
  enabled(): boolean {
    const v = process.env.AUTH_SSO_ENABLED;
    return v === 'true' || v === '1';
  }

  /** The full resolved config. `enabled:false` ⇒ callers must refuse SSO (`oidc-disabled`) → local-only. */
  config(): SsoConfigV1 {
    return {
      v: 1,
      enabled: this.enabled(),
      clientId: process.env.AUTH_SSO_CLIENT_ID ?? '',
      authority: process.env.AUTH_SSO_AUTHORITY ?? 'https://login.microsoftonline.com/organizations',
      redirectUri: process.env.AUTH_SSO_REDIRECT_URI ?? '',
      scopes: this.scopes(),
      tenantAllowList: this.tenantAllowList(),
    };
  }

  /**
   * The issuer TEMPLATE the ID-token validator pins against (multi-tenant → tenant-templated). Overridable for
   * sovereign clouds via `AUTH_SSO_ISSUER_TEMPLATE`; default is Entra's v2.0 public-cloud issuer with the
   * `{tenantid}` placeholder the validator substitutes with the token's own `tid` (T3/T5).
   */
  issuerTemplate(): string {
    return process.env.AUTH_SSO_ISSUER_TEMPLATE ?? 'https://login.microsoftonline.com/{tenantid}/v2.0';
  }

  /** The backend-API scope requested at /authorize so the code exchange yields an OBO-ready access token (§3b step 1
   *  — an ID token can NOT be an OBO subject). REQUIRED when SSO is enabled (the exchange must yield this token). */
  apiScope(): string | undefined {
    return process.env.AUTH_SSO_API_SCOPE || undefined;
  }

  private scopes(): string[] {
    // openid+profile+email for the login identity; PLUS the backend-API scope so the exchange yields an OBO-ready
    // access token (§3b step 1 — an ID token can NOT be an OBO subject). The API scope is deployment-specific.
    const base = ['openid', 'profile', 'email'];
    const apiScope = this.apiScope();
    return apiScope ? [...base, apiScope] : base;
  }

  private tenantAllowList(): SsoTenantAllowEntryV1[] {
    const raw = process.env.AUTH_SSO_TENANT_ALLOWLIST;
    if (!raw) return [];
    const out: SsoTenantAllowEntryV1[] = [];
    for (const part of raw.split(/[,;]/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const [tid, orgId, jitPolicyRaw, jitRoleRaw] = trimmed.split(':').map((s) => s.trim());
      if (!tid || !orgId) continue; // a row without both tid AND org is dropped (never widen access, T5)
      const jitPolicy = jitPolicyRaw === 'jit' ? 'jit' : 'deny'; // default DENY (safest — explicit opt-in to JIT)
      const jitRole =
        jitRoleRaw === 'operator' || jitRoleRaw === 'auditor' || jitRoleRaw === 'finops' ? jitRoleRaw : 'operator';
      out.push({ tid, orgId, jitPolicy, jitRole });
    }
    return out;
  }
}
