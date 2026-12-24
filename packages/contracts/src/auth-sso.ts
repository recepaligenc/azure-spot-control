// W3 — Entra/Azure-AD SSO for USER LOGIN (AUTH-ARCHITECTURE §3b, §4.3, §7-W3). The ONE definition of the SSO
// start/callback + identity-link shapes both the API and the mock/web layer agree on (global §4.0 — bidirectional
// isolation via this shared, dependency-light module; owned by neither api nor web). Type-only; NO runtime code.
//
// Build authority: docs/AUTH-ARCHITECTURE.md §3b (the OIDC auth-code+PKCE flow), §4.3 (SSO callback + identity
// mapping + the oidc_identities link), §6 (dual-layer RBAC), §7-W3, threat model T3/T5.
//
// Owner: the AUTH EDGE (auth/*). Boundary: the platform user store (a GLOBAL registry collection) — the identity
// link NEVER crosses into org/tenant data (§4.3). MULTI-TENANT SaaS (owner GATE-B fork = VENDOR-SaaS): login is
// open to MULTIPLE customer tenants gated by a per-org/allow-list `tid → org` mapping (§3b step 3, T5). Every shape
// is versioned (`v: 1`) so an additive change is non-breaking (§3.8). ALL fields are NON-SECRET (no token, no code
// verifier ever crosses this boundary to a client — those live server-side only, §4.3).

/** The SSO protocol we speak — OpenID Connect authorization-code with PKCE (the only user-login flow, §3b). */
export const SSO_PROTOCOL = 'oidc-authcode-pkce' as const;

/**
 * A single tenant→org allow-list entry (the per-org tenant pinning, T5). Multi-tenant SaaS: a presented ID-token
 * `tid` is accepted ONLY when it is on this list AND maps to an org — a `tid` not on the list is REFUSED with no
 * session (§3b step 3). One tenant maps to exactly one org (the org whose members sign in from that Entra tenant);
 * a tenant with no entry is not allowed (fail-closed).
 */
export interface SsoTenantAllowEntryV1 {
  /** Entra tenant id (the token's `tid` claim) — the customer's Azure-AD/Entra directory. */
  tid: string;
  /** The org this tenant's users belong to (the `tid → org` mapping — T5: allow-list alone is insufficient). */
  orgId: string;
  /**
   * JIT-provisioning policy for a first-time sign-in from this tenant with NO existing (tid,oid) link:
   *  - 'jit'  → provision a new app user at the least-privileged role + add them to `orgId` (mirrors local self-serve);
   *  - 'deny' → refuse ("no account — ask an admin"); an admin must pre-provision + link (explicit ceremony, §4.3).
   * NEVER an email auto-link to an existing local user (T5 — linking is keyed on (tid,oid) ONLY).
   */
  jitPolicy: 'jit' | 'deny';
  /** The org role a JIT-provisioned member receives (least-privileged default; NEVER org-admin — §5 fail-safe). */
  jitRole?: 'operator' | 'auditor' | 'finops';
}

/**
 * The deployment-level SSO config (a per-deployment flag + the tenant allow-list, §3b step 6 / §7-W3). Reversible:
 * `enabled:false` ⇒ local-only (SSO paths 404/disabled), no behaviour change for password+OTP login. This is
 * OPERATOR config (env / a settings doc), not tenant data.
 */
export interface SsoConfigV1 {
  v: 1;
  /** Master switch — false ⇒ SSO disabled entirely (coexists with, never replaces, local password+OTP). */
  enabled: boolean;
  /** The Entra app registration (client) id this backend authenticates as (the ID-token `aud` we require). */
  clientId: string;
  /** The multi-tenant `/authorize` + `/token` + JWKS base — Entra `common`/`organizations` for multi-tenant SaaS. */
  authority: string;
  /** The redirect URI Entra calls back (must exactly match the app registration — pinned, W3-live/GATE-D). */
  redirectUri: string;
  /**
   * OIDC scopes. `openid profile email` for the login identity; when OBO (W4) is enabled, ALSO the backend-API's
   * own scope so the code exchange yields a BACKEND-API access token (the OBO subject-token — §3b step 1, an
   * ID token can NOT be an OBO subject). W3 requests the API scope so the exchange is OBO-ready (design + codex).
   */
  scopes: string[];
  /** The per-org tenant allow-list + `tid→org` mapping + JIT policy (T5). Empty ⇒ no tenant may sign in (fail-closed). */
  tenantAllowList: SsoTenantAllowEntryV1[];
}

/**
 * The persisted identity LINK (`oidc_identities`, §4.3). A GLOBAL registry collection keyed UNIQUELY on `(tid, oid)`
 * — the ONLY join key (T5: email is display/contact metadata and NEVER auto-links). Owner: the auth edge. One link
 * per Entra identity → one app user. Created by an explicit linking ceremony (existing user) or JIT-provision (new).
 */
export interface OidcIdentityLinkV1 {
  v: 1;
  /** Entra `tid` — the customer tenant. Half of the unique key. */
  tid: string;
  /** Entra `oid` — the stable per-tenant object id of the user. Half of the unique key (NOT the email/UPN, T5). */
  oid: string;
  /** The app user this Entra identity resolves to (the platform `users._id`). */
  userId: string;
  /** Display/contact email from the verified token — metadata ONLY, never a link key (T5). */
  email?: string;
  linkedAt: string; // ISO
}

/** POST-free START response — the SPA redirects the browser here (Entra `/authorize`). Non-secret (public URL). */
export interface SsoStartResultV1 {
  v: 1;
  /** The fully-built Entra `/authorize` URL (response_type=code, PKCE code_challenge, state, nonce, scopes). */
  authorizeUrl: string;
}

/** The public SSO status the SPA reads to decide whether to render the "Sign in with Microsoft" button. */
export interface SsoStatusV1 {
  v: 1;
  enabled: boolean;
  personalEnabled?: boolean;
}
