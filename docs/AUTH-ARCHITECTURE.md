# Auth & Identity Architecture — Azure Spot Control

## 2026-09-27 — automatic continuation for one known resource directory

After verified consumer identity discovery, the same server-side OAuth reservation may continue directly to a sole known resource directory. The candidate set combines complete, bounded metadata from the current org's accounts collection with current same-user/org/session connection hints. The repository projects only org/tenant/provider fields, checks org stamps, caps at 1000 rows with a 1001 sentinel and a two-second client query budget. Missing, multiple, truncated or failed discovery retains explicit directory recovery. Work identities and explicit directory starts keep their existing routes. A selected directory is a routing hint, never a grant or a claim that cross-tenant object IDs match. Actor, original deadline and metric identity remain bound; state/nonce/PKCE rotate, and Microsoft may reuse its sign-in session. Resource authorization and ARM discovery still validate actual access. Only a verified identity callback triggers this transition; a browser query flag cannot. This supersedes the older mandatory second application click for a sole known personal-account directory.

## 2026-09-27 — session-bound Azure renewal amendment

The owner requested visible Microsoft connection rows and longer usable access. The Azure connector now opts into `offline_access` only for its resource-authorization phase. Access and rotating refresh credentials stay in backend memory, bound to the same application user/org/session, with an absolute eight-hour retention limit. Authenticated ARM demand and visible connection UI can renew against the stored resource tenant and fixed ARM scope. Refresh does not extend the retention window. Acknowledged disconnect, API session eviction and process restart remove credentials; normal UI logout requests disconnect before ending the session. A lost cleanup request or natural session expiry may leave inaccessible memory until the retention deadline, but cannot authorize another session. Expired access is never sent to Azure. A terminal provider refusal requires explicit Microsoft reauthorization, pinned to the same tenant and Azure object ID before preserving connection ID/name/scope. Provider-default application OIDC behavior still discards refresh material. No unattended worker grant or durable secret storage is introduced. Older one-hour/no-renewal descriptions below are historical for this connector; OBO/Express retain their own boundaries. [Verification and release](reviews/2026-09-27-azure-account-list-renewal-results-tr.md).

## Approved amendment — AZ-OAUTH-FIX-2026-09-10-v1

The owner approved the [interactive Azure implementation plan](reviews/azure-oauth-duzeltme-plani-2026-09-10.md)
with “evet onaylıyorum”. All 206 existing-file hashes and 11 absent create targets matched the approved manifest
before this edit. This amendment is the first implementation mutation; the historical design below is not a
statement that its old stubs still describe the resulting implementation.

For interactive Azure connection and VM operations, the backend may acquire short-lived, session-bound user
access tokens, including when the user is an Azure administrator. This supersedes EXPRESS-TOKEN-CUSTODY=KORU
only for that purpose. No refresh tokens or user bearer tokens are persisted, returned to the browser, or logged.
Expiry, logout and process restart require reauthorization. There is no automatic role assignment, app-fleet
provisioning or user-token access from autonomous workers. Existing SP/WIF account authority remains separate.

An interactive connection belongs to the authenticated application user, org and session; Azure tenant and
subscription selection must be verified using that user's actual Azure access. A common consumer tenant or
email address must never grant membership in another customer's workspace. The existing enterprise tenant
allowlist remains enforced on the enterprise SSO route. Gateway identity tokens are not Entra OBO assertions.
Discovery and supported Spot VM power operations must work without a pre-existing workload account. Unsupported
VM types remain read-only, and management enrollment requires an explicit action. Live Azure/Entra changes and
deployment remain outside this local implementation approval. Independent review and live validation status
must be reported separately from local tests.

## Historical baseline (superseded where the approved amendment differs)

> **§8 Phase-1 backend DESIGN document.** This is design only — it changes **no** app
> code, tests, or config. Everything in the AS-IS section (§0) is grounded against the
> code with `file:line` citations; everything in the TO-BE sections is marked
> **PROPOSED** and does not exist yet. This document is authored for an **adversarial
> second-model review** (§1.6) and an **owner GATE-B sign-off** before any build.
>
> **Diagrams** (self-contained SVG, under `docs/auth/`):
> - Component model — [`docs/auth/component.svg`](auth/component.svg)
> - Onboarding → WIF provision (sequence) — [`docs/auth/seq-onboarding-wif.svg`](auth/seq-onboarding-wif.svg)
> - Dual-identity runtime (sequence) — [`docs/auth/seq-dual-identity.svg`](auth/seq-dual-identity.svg)
>
> Status legend for TO-BE elements: **PROPOSED** = designed here, not built · **PROPOSED (GATE-D)** =
> requires a live Azure mutation (owner-run, un-verifiable in this environment — no `az`).

---

## 0. AS-IS — the current identity model (grounded)

There are **three distinct identity planes** in the system today. Conflating them is the
root of the owner's question, so name them up front:

| Plane | "Who/what authenticates" | Mechanism today | Authoritative code |
|---|---|---|---|
| **P-USER** | a human operator → the control plane | local username + argon2id password + email-OTP 2FA + session cookie + CSRF | `auth/*` |
| **P-APP-RBAC** | that user's *authority inside an org* | roles org-admin/operator/auditor/finops, re-resolved live each request | `org/org-roles.guard.ts`, `org/org-context.guard.ts`, `auth/session-auth.guard.ts` |
| **P-CLOUD** | the control plane → the customer's Azure | a per-org "account" credential minted from a stored SP secret/cert | `azure/azure-credential.ts`, `org/mt-reconcile/mt-azure-credential.factory.ts` |

### 0.1 P-USER — how a human logs into the control plane

- **Local accounts only. No SSO/OIDC.** Login is username + password. `AuthService.validate`
  looks the user up and `argon2.verify`s the password, with a dummy-hash path on an unknown
  username to kill the timing oracle — `auth/auth.service.ts:26-40`.
- **Passwords** are argon2id — `auth/auth.service.ts:61-63`.
- **Email-OTP 2FA** (second factor, gated by `REQUIRE_2FA`): after the password passes, a
  6-digit code is emailed and a *pending* challenge is stashed in the session; the session is
  only authenticated once the OTP verifies — `auth/auth.controller.ts:114-157`, pure OTP core
  in `auth/otp.ts` (hashed at rest, single-use, attempt-capped, constant-time compare —
  `otp.ts:41-49`).
- **Session** cookie `spot.sid`, id rotated on every privilege transition (anti-fixation) —
  `auth/auth.controller.ts:75-82,121,154`; absolute 7-day lifetime + a 2FA-completion gate in
  `auth/session-auth.guard.ts:8,30-37`.
- **Admin bootstrap**: on first boot with an empty user store, one `admin` is seeded from
  `ADMIN_PASSWORD_HASH`/`ADMIN_PASSWORD`; thereafter the env is ignored — `auth/admin-seeder.service.ts:19-50`.
- **Self-serve registration** creates a user at the least-privileged role (`operator`, never admin)
  and provisions their first org — `auth/auth.service.ts:48-59`, `auth/auth.controller.ts:54-68`.

### 0.2 P-APP-RBAC — application-level authorization

- Closed role set `admin · operator · finops · auditor` — `auth/roles.constant.ts:3`. In the
  multi-tenant path the org roles are `org-admin/operator/auditor/finops` gated by `@OrgRoles` +
  `OrgRolesGuard` on `req.orgContext.role` — `org/org-roles.guard.ts:12-30`.
- **Enforced at the edge AND re-checked live.** `SessionAuthGuard` re-loads the user from the DB
  **every request** — a demoted/deleted user loses power immediately, never trusting the
  login-time snapshot — `auth/session-auth.guard.ts:45-58`. `OrgContextGuard` re-resolves the
  active org + role every request and fails closed for a non-member/suspended org, plus a per-org
  IP allowlist — `org/org-context.guard.ts:22-45`.
- This is **app-level** authorization: it decides *which control-plane routes* a user may call. It
  does **not** consult the user's Azure RBAC — that gap is §0.5.

### 0.3 P-CLOUD — how the control plane connects to Azure (the runtime credential)

- An org "account" carries a credential `source` enum: **`wif | sp-cert | sp-secret`** —
  `org/repos/accounts.repo.ts:20`. The stored doc holds `spClientId`, encrypted `spSecretEnc`/
  `spCertEnc`, an optional `wifConfig`, `azureTenantId`, `subscriptionId`, and a per-account
  `spOrgNonce` (stamped into the Azure `spotOrg` isolation tag) — `accounts.repo.ts:14-29,46`.
- The **runtime credential factory** decrypts the stored account and delegates to the single
  credential seam — `org/mt-reconcile/mt-azure-credential.factory.ts:19-35`. The seam
  (`credentialFor`) mints:
  - `sp-secret` → `ClientSecretCredential` — `azure/azure-credential.ts:48-51`;
  - `sp-cert` → `ClientCertificateCredential` — `azure/azure-credential.ts:45-47`;
  - (`source:'cli'` → `AzureCliCredential` also exists in the *lower-level* seam —
    `azure/azure-credential.ts:53` — but the multi-tenant factory no longer emits `cli` refs, so in
    the MT path only SP-backed refs reach the seam — `mt-azure-credential.factory.ts:13`).
- **The secret is decrypted only here**, lives for the credential object's lifetime, and is never
  logged/returned — `mt-azure-credential.factory.ts:10-13,28-32`. The Azure adapter mints the
  credential *inside* itself from a **secretless** `AccountRefV1` and never puts a decrypted secret
  on the ref that crosses the seam — `providers/azure/azure-identity.ts:56-81`,
  `azure/azure-credential.ts:11-22,32-39`.

### 0.4 Onboarding (M7) — how an account is provisioned

A consent/OAuth-style flow exists as **metadata orchestration** (it never runs a live install —
that is GATE-D). **Be precise about how far Azure specifically is built** (the AWS/GCP arms are the
completed reference; Azure's completion is deliberately *unbuilt* pending its callback):

- The org-admin mints a non-secret **bind** (`POST /binds`), pinned to their org (the sole
  registration authority) with a 1h TTL — `org/mt-onboarding/mt-onboarding.service.ts:55-87`.
- For an Azure bind, `azureTenantId` is **required**, and the bind material mints an
  admin-consent URL + a **single-use state nonce** and pins `expectedAzureTenantId` —
  `mt-onboarding.service.ts:59-62,343-346`. The `consent_state_invalid` category + the intended A4
  checks (state nonce · returned tenant == expected · `admin_consent==True` · pinned redirect-uri)
  are **designed** — taxonomy `mt-onboarding/onboarding-events.ts:48`.
- **The Azure admin-consent CALLBACK that would run those A4 checks and provision/locate the scoped
  SP does NOT exist yet.** The human `complete` path for Azure **always throws**
  `consent_state_invalid` — "azure completes via the admin-consent callback … not the complete
  body" — precisely so no account is registered with a fabricated `pending-consent` identity that
  bypassed the consent checks — `mt-onboarding.service.ts:384-395`. So Azure onboarding today is
  **bind + material scaffolding only**; the callback + live provisioning are unbuilt (and the live
  steps are GATE-D).
- The **least-privilege custom role** shape (managed RG only — never subscription-wide, never
  Owner/Contributor, never IAM-admin, never DNS) is defined by the golden role catalog and asserted
  by golden-file tests — `mt-onboarding/role-catalog.ts:33-49,83-95`. `provisionAzureScopedSp`
  exists **only as a port** (mock/GATE-D) and is not invoked by an Azure completion today —
  `cloud-probe.port.ts:49-53`.
- The **first identity exchange** (`confirmAssumable`) is wired for the AWS/GCP completion arms
  (AWS `sts:AssumeRole` + ExternalId · GCP WIF token-exchange) — `cloud-probe.port.ts:8-12,42-47`,
  `mt-onboarding.service.ts:160-165`; every live cloud touch is behind a mocked port whose default
  live binding **throws** `not wired live (GATE-D)` — `cloud-probe.port.ts:64-82`.
- On a **completed AWS/GCP** onboarding the account is registered **`source: 'wif'`** with a
  **non-secret** `wifConfig` and NO secret at rest — `mt-onboarding.service.ts:186-193,409-418`.
  For Azure the equivalent register is reached only via the (unbuilt) callback arm.

### 0.5 The honest gaps (this is what §1–§8 address)

1. **WIF is enum'd + onboarding-designed but NOT minted at runtime.** Onboarding writes a
   `source:'wif'` account whose descriptor is only `AzureWifConfigV1 = { spClientId, azureTenantId }`
   — `contracts/src/m7-onboarding.ts:74-78` (explicitly "*NEVER a credential, only authorization
   identifiers*"). But the runtime factory **throws** for `wif`:
   `account source "wif" is not supported (wif arrives in P1)` —
   `mt-azure-credential.factory.ts:34`. The seam's SP branch handles secret/cert
   (`azure/azure-credential.ts:40-53`), but nothing mints a *federated* credential from a `wif`
   account. **Consequence: a WIF-onboarded account cannot actually drive the worker today** —
   production runs on a scoped SP secret/cert.
2. **No SSO for users.** Users authenticate with local password + OTP only (§0.1). There is no
   Entra/Azure-AD sign-in path.
3. **App-RBAC only — no per-user Azure RBAC.** Every Azure op (interactive or autonomous) runs
   under the *account's* SP identity. A user's own Azure RBAC is never consulted (`DOMAIN.md` §7:
   "the Azure-side least-privilege RBAC matrix … not documented"; ownership not modeled). An
   operator who has the app-role `operator` can start any managed VM regardless of whether *they
   personally* have Azure permission on it.

### 0.6 The autonomy fact that shapes everything

The reconcile worker runs **24/7 with no user present**: a `setInterval` loop (default 60s) started
at bootstrap, doing scale-to-zero, scheduled start/stop, and eviction recovery —
`org/mt-reconcile/mt-reconcile.service.ts:204-217,151`; legacy single-tenant equivalent
`reconcile/reconcile.service.ts:41,71`. It is **read-only on intent** (settled design) — it reads
override/schedule tags and converges power; it never writes intent tags
(`mt-reconcile.service.ts:169-171`). It is injected a **narrow** power port + a **secretless**
`AccountRefV1`; it *structurally cannot* accept a user token — `mt-reconcile.service.ts:169-181`.

---

## 1. Core principle (the invariant everything respects)

> **A 24/7 autonomous control plane fundamentally needs a durable WORKLOAD identity.**
> A user's interactive Azure token (a ~1h `az`/OAuth access token, revocable, tied to a human
> session) **cannot** drive a background worker that must act while no user is present — at 03:00,
> across weekends, during an eviction storm. Therefore:
>
> - **The workload identity (WIF) is the identity of all AUTONOMOUS work.** It must be durable,
>   self-refreshing, and independent of any human session. A **secretless** workload identity
>   delivers this — either via **federated OIDC-trust (FIC + client-assertion, topology a)** or a
>   **customer-hosted managed identity with direct RBAC (topology b)** (§8 Q3). "WIF" throughout this
>   doc means "the secretless workload identity", which resolves to one of those two per §3a.
> - **Delegated OBO is an ADDITIVE layer for INTERACTIVE per-user authorization only.** For a
>   human-initiated start/stop/run-command we *additionally* authorize under the user's **own** Azure
>   RBAC. This never replaces the workload identity and never becomes a dependency of the worker.
> - **A background op NEVER depends on, waits for, or escalates to a user token.** If a user's
>   delegated token is unavailable, the *interactive* op degrades to a clear "needs Azure
>   consent/permission" message; the worker is entirely unaffected. If OBO is unavailable, autonomy
>   still works — the reverse is *not* true, which is exactly why the workload identity is primary.

This invariant is the acceptance test for every later section: any design element that would let a
background op hinge on a user token is wrong by construction.

---

## 2. TO-BE component model (PROPOSED)

See [`docs/auth/component.svg`](auth/component.svg). Respecting the §3.8 topology — **three
external edges only** (Gateway, Auth, Web):

**Edges (mostly built):**
- **API Gateway (Caddy)** — TLS, routing, rate-limit; the only ingress. *(built)*
- **Auth edge** (`auth/*`) — today local password + OTP + session + CSRF *(built)*; **PROPOSED**:
  add an Entra OIDC (auth-code + PKCE) login path and an Entra→user/org identity-mapping step,
  coexisting with local accounts.
- **Web edge** — the SPA served behind the gateway. *(built)*

**Identity components:**
- **User-authn** — `local` *(built)* and **Entra SSO** *(PROPOSED, §3b)*. Both terminate in the
  same session issuance + the same P-APP-RBAC.
- **App-level RBAC** — `OrgContextGuard`/`OrgRolesGuard`, re-resolved live. *(built, unchanged)*
- **Workload identity (WIF)** — **PROPOSED**: a **secretless** runtime identity for the worker/ops,
  minted per the §3a topology fork — either **FIC + `ClientAssertionCredential`** (topology a) or a
  **`ManagedIdentityCredential`** for a customer-hosted UAMI with direct RBAC (topology b). No stored
  secret in either case.
- **Delegated OBO** — **PROPOSED**: for interactive ops only, an On-Behalf-Of exchange off the
  user's Entra SSO token → a delegated ARM token carrying the user's own Azure RBAC; short-lived,
  per-user cache.
- **Credential seam** (`azure-credential.ts credentialFor`) — the single place a credential is
  minted *(built)*; **PROPOSED**: add the `wif` branch (§3c) alongside `sp-secret`/`sp-cert`.

**Ownership (who owns what data — §3.6/§3.8 bounded contexts):**

| Component | Owned data | Boundary |
|---|---|---|
| Auth edge | users, sessions, (PROPOSED) Entra-identity ↔ user links | `auth/*`, user store |
| Onboarding (M7) | onboarding binds, `source:'wif'` accounts + `wifConfig` | `org/mt-onboarding/*`, per-org accounts collection |
| Credential seam | none (stateless minting) | `azure/azure-credential.ts` (+ the one decrypt seam) |
| Workload identity | (PROPOSED) the federated-credential descriptor on the account | inside the credential seam / accounts store |
| Delegated OBO | (PROPOSED) per-user delegated-token cache (in-memory/short-TTL) | request-scoped service; **never** the worker's path |
| Worker | reconcile state, per-org status | `org/mt-reconcile/*` (secretless `AccountRefV1` only) |

---

## 3. Flows (each precise enough to be a sequence diagram)

### (a) Onboarding consent → WIF federated-credential provision + least-privilege role assign — **PROPOSED (GATE-D on the live steps)**

Diagram: [`docs/auth/seq-onboarding-wif.svg`](auth/seq-onboarding-wif.svg). Extends the *existing*
M7 flow (§0.4) so it produces a runnable federated identity:

1. Org-admin `POST /binds` (provider=azure, tenantId, tier) → bind pinned to org, 1h TTL,
   anti-forgery consent-state nonce. *(built — `mt-onboarding.service.ts:55-87`)*
2. Org-admin applies admin-consent + the IaC **in their own tenant**: create the scoped SP; assign
   the golden least-privilege custom role on the **managed RG only**. *(GATE-D — owner-run)*
3. **PROPOSED (federated-credential setup — the runnable piece today's `AzureWifConfigV1` omits).**
   The Azure Federated Identity Credential (FIC) is configured **on the identity that will
   authenticate at runtime** — it trusts an **external OIDC token** matched by
   `{issuer, subject, audience}`. The trust topology is an **explicit owner fork (§8 Q3)** —
   pick ONE, and this document does not silently assume it:
   - **(3a) Vendor multi-tenant app + customer SP (cross-tenant SaaS).** The *vendor's* runtime
     workload (a vendor UAMI or an external OIDC workload) authenticates as the **vendor app**; the
     **customer** grants admin consent, creating a *customer-tenant service principal* of that app
     and assigning the least-priv custom role on the managed RG. The FIC then lives on the object
     that presents the assertion. *Caveat (Microsoft): an Entra-issued token is generally NOT a
     valid FIC subject-token except the specific managed-identity trust pattern; if the vendor
     runtime is itself an Azure UAMI, use the UAMI→app FIC pattern; if it is a non-Azure OIDC
     workload (K8s/SPIRE/GitHub OIDC), the FIC issuer is that external issuer, NOT "customer
     Entra".* → so `issuer` is **the vendor-runtime's OIDC issuer**, not the customer's.
   - **(3b) Customer-hosted UAMI (self-hosted on Azure).** The customer's own UAMI is assigned RBAC
     on the RG directly; no cross-tenant WIF is needed. Simplest when the control plane runs *in the
     customer's* Azure.
   `audience` for the Azure token-exchange FIC is `api://AzureADTokenExchange`; `issuer`/`subject`
   are set by the chosen topology, **not** hard-coded to "customer Entra". **No client secret is
   created or stored** either way.
4. Consent callback → verify the state nonce + returned tenant + `admin_consent` + pinned redirect
   (`consent_state_invalid` on forgery/replay/mismatch — A4). *(callback is PROPOSED/unbuilt — §0.4;
   the nonce+tenant are pinned at bind time, `mt-onboarding.service.ts:343-346`)*
5. `provisionAzureScopedSp` locates the SP + reads effective policy. *(port only; live = GATE-D —
   `cloud-probe.port.ts:49-53`)*
6. `confirmAssumable` performs the **first identity exchange** — for **topology (a)** this is a
   **real client-assertion token exchange against the target tenant** (for **topology (b)** it is a
   test acquisition via the UAMI — no FIC). Note: it is **Entra** that validates the FIC against the
   incoming assertion during the exchange; `confirmAssumable` does not *independently* re-decide
   Azure's trust — it **attempts the acquisition and treats failure as unverified**
   (`audience_mismatch`/`external_id_mismatch`), logging only the sanitized error category. *(seam
   wired for AWS/GCP — `mt-onboarding.service.ts:160-165`; Azure via the PROPOSED callback)*
7. `probePermissions` → the pure permission classifier (excess ⇒ `needs-attention`). *(built —
   `mt-onboarding.service.ts:167-169`)*
8. Register the account **secretless** — `source:'wif'`, `AzureWifConfig` **+ (PROPOSED) the full
   federated-credential descriptor** (§4.1), at the granted tier. *(register built for AWS/GCP —
   `:186-193`; the Azure arm + the descriptor are the PROPOSED delta)*

### (b) User Entra SSO login (OIDC auth-code + PKCE) → session — **PROPOSED**

1. SPA hits `GET /auth/oidc/start` → server generates `state` + `nonce` + a **PKCE** verifier,
   stores them server-side keyed to the pre-auth session, redirects to Entra `/authorize`
   (response_type=code, code_challenge). **Scopes:** `openid profile email` for the *login* identity,
   **plus** — when OBO is enabled (§3d) — the **backend API's own scope** so the code exchange
   yields an **access token whose `aud` is this backend API**. That backend-API access token (NOT
   the ID token) is the required OBO assertion (§3d); an ID token cannot be an OBO subject-token.
2. Entra authenticates the user; redirects back with `code` + `state`.
3. `GET /auth/oidc/callback` verifies `state` (CSRF/replay), exchanges `code` + the PKCE verifier
   for tokens at Entra `/token`, and **validates the ID token**: signature (JWKS), `iss`, `aud`
   (the app's client id), `nonce`, `exp`, and the **tenant restriction** (`tid` ∈ allow-list).
4. **Identity mapping**: resolve the Entra identity (`oid`/`tid`, verified email) → an app user.
   - existing link → that user;
   - no link, matching provisioning policy → JIT-provision at the least-privileged role + first
     org (mirrors the local self-serve fail-safe, `auth.service.ts:48-56`);
   - no link, no policy → deny ("no account — ask an admin").
5. Issue the session exactly like local login: **regenerate the session id** (anti-fixation),
   set `userId/username/role/createdAt`. SSO satisfies the "strong auth" bar, so mark the session
   2FA-satisfied (mirrors `establishSession(..., twoFactorVerified=true)` —
   `auth.controller.ts:75-82`). From here P-APP-RBAC is identical to local.
6. **Coexistence**: a user may have a local password AND an Entra link; local accounts keep working
   (SSO is additive). An org policy may later *require* SSO for its members (an owner decision, §8).

### (c) Autonomous worker reconcile using the WIF workload identity — **PROPOSED (mint), NO user**

Diagram: lane A of [`docs/auth/seq-dual-identity.svg`](auth/seq-dual-identity.svg).

1. Worker ticks (60s `setInterval`) — *(built — `mt-reconcile.service.ts:213`)*.
2. For each `source:'wif'` account, mint the credential through the seam. **PROPOSED:** the `wif`
   branch mints the secretless credential — a `ClientAssertionCredential` (FIC/client-assertion,
   topology a) **or** a `ManagedIdentityCredential` (customer-hosted UAMI, topology b), selected by
   `assertionSource` (§4.2) — replacing today's throw at `mt-azure-credential.factory.ts:34`. The
   token is **durable** (auto-refreshed, minutes-TTL, re-mintable at will) and needs **no stored
   secret** either way.
3. Worker lists managed VMs, does a fresh per-box read, and converges power (start/deallocate) on
   the managed RG under the least-privilege role. *(built — `mt-reconcile.service.ts:161-181`)*
4. **Invariant preserved:** the worker holds only a secretless `AccountRefV1`, has no user context,
   and cannot accept a user token; a lane-B (OBO) failure can never stall it.

### (d) Interactive user op (start/stop/run-command) using OBO + the app-RBAC pre-check — **PROPOSED**

Diagram: lane B of [`docs/auth/seq-dual-identity.svg`](auth/seq-dual-identity.svg).

1. `POST /vms/:id/start` (session cookie + CSRF). *(routes built)*
2. **App-RBAC pre-check** — `OrgRolesGuard` requires operator+ (else 403, no side effect). *(built
   — `org/org-roles.guard.ts:18-30`)*
3. **PROPOSED:** obtain a **delegated ARM token via OBO**. Preconditions the flow REQUIRES (codex):
   the backend is a **confidential client**; the OBO **assertion is the backend-API access token**
   the user presented (`aud` = this backend API — §3b step 1), **not** the ID token and **not** a
   token minted for another resource; the exchange requests the **ARM delegated scope**
   (`https://management.azure.com/user_impersonation`). The result carries the **user's own** Azure
   RBAC. Cache per `(user, ARM-resource)`, short-lived; **do not persist** the delegated ARM token
   and avoid `offline_access` unless justified (§4.4). If Entra returns a **Conditional-Access claims
   challenge**, surface it to the client as a `401` with `WWW-Authenticate` so the SPA can re-consent
   — never swallow it.
4. Perform the op **under the user's delegated token** — so a user who lacks Azure permission on
   that VM is refused *by Azure*, not just by app-RBAC.
5. Success → optimistic UI update + audit with `actor = user`.

### (e) Degradation when a delegated token is unavailable — **PROPOSED**

If the user has not consented / their token expired / it was revoked / OBO is not configured:

- Return a clear **"needs Azure consent/permission"** (a re-consent or re-login prompt) — the
  app-RBAC pre-check passed, but **Azure-RBAC authorization is the user's and it is absent** ⇒
  refuse the op.
- **Do NOT** silently fall back to the workload identity to perform the op on the user's behalf —
  that would let a lower-Azure-RBAC user borrow the worker's higher privilege (privilege confusion,
  §6). *(Whether some ops MAY be worker-identity-performed after the app-RBAC gate is an explicit
  owner fork — §8.)*
- The **autonomous worker is unaffected** — it keeps converging on schedule under the workload
  identity.

---

## 4. Contract / data sketch (PROPOSED shapes)

Versioned where it crosses a service boundary; each notes its owner + boundary.

### 4.1 Account credential model gains a real WIF descriptor — **PROPOSED**

Today `AzureWifConfigV1 = { spClientId, azureTenantId }` (`contracts/src/m7-onboarding.ts:74-78`)
and `AccountRefV1` carries only `azureTenantId`/`azureSpClientId` (`provider-seam.ts:86,117`) —
enough to *identify* but not to *mint*. The descriptor must model the **full Azure object graph** so
the runtime mints the RIGHT identity in the RIGHT tenant/cloud (a partial descriptor risks a
non-runnable or wrong-tenant mint). All fields are **non-secret** (still NO credential at rest):

```ts
// PROPOSED — @spot/contracts, m7-onboarding.ts (additive, v1-compatible)
export interface AzureWifConfigV1 {
  spClientId: string;          // the appId used at token exchange (the client authenticating)
  azureTenantId: string;       // the CUSTOMER tenant the SP lives in + where RBAC is scoped
  // PROPOSED additions (all NON-SECRET authorization identifiers):
  wif?: {
    homeAppObjectId: string;   // the app registration/UAMI object that OWNS the federated credential
    servicePrincipalObjectId: string; // the customer-tenant SP object the RBAC is assigned to
    rbacScope: string;         // the managed-RG resource id the least-priv role is assigned on
    cloud: 'public' | 'usgov' | 'china'; // sovereign-cloud audience/endpoint variant
    assertionSource: 'azure-uami' | 'k8s-oidc' | 'external-oidc'; // selects the mint path (§4.2)
    // FIC block: present ONLY for the client-assertion branch (k8s-oidc/external-oidc — topology a).
    // ABSENT for assertionSource='azure-uami' (topology b: UAMI + direct RBAC, no FIC/token exchange).
    federatedCredential?: {
      credentialName: string;  // the FIC name on homeAppObjectId (for offboard/revoke)
      issuer: string;          // the OIDC issuer of the runtime workload (NOT hard-coded "customer Entra" — §3a)
      subject: string;         // the federated subject the runtime presents
      audience: string;        // 'api://AzureADTokenExchange'
    };
    validation: { status: 'verified' | 'needs-attention'; lastExchangeAt?: string };
  };
}
```

- **Owner:** onboarding (`org/mt-onboarding/*`); stored on the per-org account
  (`accounts.repo.ts:24 wifConfig`). **Boundary:** the accounts collection; read by the credential
  seam. **Versioned** (it is the M7 external contract). Field names are illustrative — the exact
  shape is settled against Microsoft's FIC field set at GATE-B and the topology fork (§8 Q3).

### 4.2 Credential seam gains a `wif` branch — **PROPOSED**

`AccountRef` (`azure/azure-credential.ts:4-22`) already carries an opaque `tokenCredential` handle,
so the branch fits the existing secretless-seam pattern. **Two distinct secretless paths** — the
mint depends on the §8 Q3 topology, so `assertionSource` (§4.1) selects it:

```ts
// PROPOSED — mt-azure-credential.factory.ts toAccountRef(): replace the throw at line 34
if (account.source === 'wif') {
  const wif = (account.wifConfig as AzureWifConfigV1).wif!;
  const cred =
    wif.assertionSource === 'azure-uami'
      // TOPOLOGY (b): customer-hosted UAMI with DIRECT RBAC — NO FIC, NO token exchange.
      ? new ManagedIdentityCredential({ clientId: account.spClientId })
      // TOPOLOGY (a): FIC / external-OIDC (k8s-oidc, external-oidc) → client-assertion exchange.
      : mintClientAssertionCredential(wif); // ClientAssertionCredential — no secret
  return { subscriptionId: account.subscriptionId, tenantId: account.azureTenantId, source: 'sp', tokenCredential: cred };
}
```

- The **UAMI-direct** branch has **no FIC and no `{issuer, subject, audience}`** — those fields are
  only meaningful for the FIC/client-assertion branch. §4.1's `federatedCredential` sub-object is
  therefore **optional per `assertionSource`** (absent for `azure-uami`).
- **Owner:** the credential seam. **Boundary:** stays the single mint point (`credentialFor`); the
  worker still receives only a secretless `AccountRefV1`. No secret is ever decrypted for a `wif`
  account (there is none). Both branches are secretless.

### 4.3 SSO callback + identity mapping — **PROPOSED**

- **Endpoints:** `GET /auth/oidc/start`, `GET /auth/oidc/callback` (both `@Public`, both
  rate-limited like `/auth/login`).
- **New store:** an `oidc_identities` link — `{ userId, tid, oid, email, linkedAt }`, unique on
  `(tid, oid)`. **Owner:** auth edge. **Boundary:** user store; never crosses into org data.
- **Transient state:** server-side `{ state, nonce, pkceVerifier }` keyed to the pre-auth session,
  short-TTL, single-use.

### 4.4 Delegated-token cache (OBO) — **PROPOSED**

```ts
// PROPOSED — an in-memory, short-TTL, per-user cache; NOT persisted, NEVER on the worker path
interface DelegatedTokenCacheKey { userId: string; scope: string; } // scope = ARM resource
interface DelegatedTokenEntry { token: string; expiresAt: number; }  // evicted on the user's logout
```

- **Owner:** a request-scoped OBO service in the interactive path. **Boundary:** never injected into
  `MtReconcileService`; the worker's constructor takes no OBO service (§6/T7 brands the credential
  types so this is enforced, not just conventional).
- **Not persisted, not versioned** (in-process, short-TTL, never serialized off-box). No refresh
  token is stored (avoid `offline_access`) unless an owner explicitly accepts it; any MSAL token
  cache is encrypted and bound to `(session, user, tid, org)`.
- **Conditional Access:** the OBO exchange can return a **claims challenge**; the service surfaces it
  as a `401` + `WWW-Authenticate` to the SPA (re-consent), never swallowed (§3d).

---

## 5. Dual-layer RBAC

Two independent authorization layers; **both** must pass for an interactive op:

- **App-level RBAC** (P-APP-RBAC) — *which control-plane route* the user may call. Roles
  org-admin/operator/auditor/finops, re-resolved live (`org/org-roles.guard.ts`,
  `org/org-context.guard.ts`). *(built)*
- **Azure-level RBAC** — *whether the acting identity may perform the Azure op*:
  - the **workload identity's** least-privilege custom role on the managed RG (autonomous work) —
    `role-catalog.ts:83-95`; *(role designed; runtime mint PROPOSED)*
  - the **user's own** Azure RBAC via OBO (interactive work) — *(PROPOSED)*.

**Capability × who-authorizes matrix.** The interactive rows are enumerated from the **real**
`mt-vmops.controller.ts` surface — start/stop, clear-override, `PUT schedule` (tag write, `:153`),
redeploy (`:166`), reimage (`:172`), resize (`:178`), max-price (`:184`), disks grow/attach/detach
(`:88-100`), snapshots create/restore/delete (`:110-125`), **network nsg / attach-ip / detach-ip /
bastion (`:204-226`)** — all `@OrgRoles('org-admin','operator')` **except run-command, which is
`@OrgRoles('org-admin')` ONLY (`:192-193`, "never a plain operator")** — plus the legacy
single-tenant `/vms/*` routes (`vms.controller.ts`). Today these run under the **account SP**
(`credRef` — `mt-vmops.service.ts:89`); this is exactly the per-user-RBAC gap. **Every** interactive
Azure mutation gets an explicit identity decision — OBO-required · workload-allowed · or
disabled-until-implemented — **no interactive mutation is left implicit**:

| Capability | Trigger | App-role gate | Identity performing (PROPOSED) | Azure RBAC applied |
|---|---|---|---|---|
| Scale-to-zero (deallocate) | autonomous (worker) | — (no user) | **WIF workload identity** (PROPOSED mint) | workload least-priv role on RG |
| Scheduled start/stop | autonomous (worker) | — | **WIF workload identity** | workload least-priv role on RG |
| Eviction recovery (restart) | autonomous (worker) | — | **WIF workload identity** | workload least-priv role on RG |
| Cost/inventory read | autonomous + display | — | **WIF workload identity** | read-only role on RG |
| Manual **start / stop** | interactive | operator+ (`OrgRolesGuard`) | **user delegated (OBO)** | **user's own** Azure RBAC |
| **clear-override** | interactive (tag write) | operator+ | **user delegated (OBO)** (tag write is a mutation) | user's own Azure RBAC (tags/write) |
| **PUT schedule** (tag write) | interactive (tag write) | operator+ | **user delegated (OBO)** · **GATE-D live tag write** | user's own Azure RBAC (tags/write) |
| **redeploy / reimage / resize** | interactive (disruptive) | operator+ | **user delegated (OBO)** · **GATE-D live** | user's own Azure RBAC |
| **max-price** change | interactive (needs deallocate) | operator+ | **user delegated (OBO)** · **GATE-D live** | user's own Azure RBAC |
| **disks** grow/attach/detach | interactive (billable) | operator+ | **user delegated (OBO)** · **GATE-D live** | user's own Azure RBAC (disk ops — beyond the read-only worker role) |
| **snapshots** create/restore/delete | interactive (billable/irreversible) | operator+ | **user delegated (OBO)** · **GATE-D live** | user's own Azure RBAC |
| **network** nsg / attach-ip / detach-ip / bastion (`:204-226`) | interactive (billable/security-sensitive) | operator+ | **user delegated (OBO)** · **GATE-D live** | user's own Azure RBAC (Network-Contributor track — not in the worker role) |
| **run-command** (`:192`) | interactive (in-guest ROOT exec) | **org-admin ONLY** (never a plain operator) | **user delegated (OBO)** · **GATE-D live** | user's own Azure RBAC |
| Account onboarding | interactive (org-admin) | org-admin | consent flow (no long-lived cred) | admin-consent (customer tenant) · GATE-D |
| Budget/finance read | interactive | finops/auditor/admin | WIF (read) | read-only role on RG |
| Cross-org platform ops | interactive (host op) | platform-operator (default-deny) | n/a (metadata) | n/a |

> **Least-privilege consequence:** the *workload* role is deliberately read+power only (`role-catalog.ts`);
> several interactive mutations above (disks, snapshots, resize, network/IP) need Azure actions the
> workload role does NOT carry — so OBO is not just about per-user authz, it is *also* how those ops
> get an identity with the right Azure permissions **without** widening the always-on worker role.

**Rule (from §1):** an *autonomous* row is authorized **only** by the workload identity; an
*interactive* mutating row requires **both** the app-role gate **and** the user's own Azure RBAC
(via OBO). No interactive row may be satisfied by escalating to the workload identity (§6/T4).

---

## 6. Threat model (per capability — §5.6)

| # | Abuse case | Mitigation (PROPOSED unless noted) |
|---|---|---|
| T1 | **Stored-secret compromise** (a leaked `spSecretEnc`). | WIF removes the secret-at-rest entirely — the `wif` branch mints a secretless credential (FIC/client-assertion in topology a, or a managed identity in topology b — §4.2); there is no client secret to leak (§3c). Migrating sp-secret accounts to WIF *shrinks* this surface. |
| T2 | **Consent-state forgery / replay** — an attacker forges/replays the Azure consent callback to bind a foreign tenant. | Anti-forgery consent-state nonce + tenant + redirect check ⇒ `consent_state_invalid` (A4), no side effect. *(built — `mt-onboarding.service.ts:59-62`, taxonomy `onboarding-events.ts:48`.)* |
| T3 | **WIF audience/issuer/subject confusion** — a token from the wrong tenant/app is accepted. | **Entra** validates the FIC against the incoming assertion at token exchange; the app does not re-decide that trust. `confirmAssumable` **attempts the exchange against the target tenant and treats failure as unverified** (`audience_mismatch`/`external_id_mismatch`, account NOT verified — §3a step 6), logging only the sanitized error category. The FIC `{issuer, subject, audience, cloud}` are pinned by the topology (§3a/§4.1); a wrong-tenant/aud/subject token fails the exchange. |
| T4 | **OBO privilege confusion** — an interactive op escalates to the workload identity to bypass the user's lower Azure RBAC. | **Never** fall back to the workload identity for a user op (§3e). The OBO service is compile-time separated from the worker (§4.4). Absent delegated token ⇒ clear refusal, no worker escalation. |
| T5 | **SSO account-takeover / tenant substitution / silent email-link** — attacker signs in from an untrusted tenant, substitutes another user's token, OR takes over a local account whose email they control. | Validate ID-token signature (JWKS), `iss`, `aud`, `nonce`, `exp`, and **`tid` ∈ tenant allow-list** (§3b step 3). Identity mapping is keyed **only on `(tid, oid)`** — email is display/contact metadata and **never auto-links to an existing local user** (linking requires an explicit, authenticated linking ceremony or admin approval — §4.3). In multi-tenant SaaS, tenant allow-list alone is insufficient: the presented **`tid` must map to the org being accessed**, not just be globally allowed. `state` blocks CSRF/replay; PKCE blocks code interception. |
| T6 | **Delegated-token theft / replay** — a stolen OBO token reused elsewhere. | Short TTL; per-`(user, ARM-resource)` cache, **never persisted**, evicted on logout (§4.4); token bound to the ARM audience; the app never returns it to the browser; avoid `offline_access`/refresh-token storage unless explicitly justified (any MSAL cache is encrypted + bound to session/user/tenant/org). |
| T7 | **Worker accepts a user token** — a background op driven by a human's revocable token. | The worker takes a secretless `AccountRefV1` and no OBO service (§0.6, `mt-reconcile.service.ts:169-181`). **But `AccountRefV1`'s Azure variant can carry an opaque `tokenCredential: unknown` (`provider-seam.ts:239`)**, so `tsc` alone does NOT stop a delegated credential being smuggled through. **LANDED in W4 (corrected 2026-07-26 — this row said PROPOSED long after the code shipped):** the brand exists (`auth/obo/delegated-credential.ts:22,65-80`, an un-exported unique symbol with one sanctioned producer) and the worker's seam exposes only `WorkerPowerSlice = Pick<PowerControlV1,'getManagedBox'|'start'|'stop'>` (`providers/provider-seam.ts:467,477`), so it cannot NAME a delegated op. Precisely: the DEPENDENCY-TYPE boundary is what closes the hole — `ProviderCredentialV1` still accepts `tokenCredential: unknown`, so the brand is reinforcement, not the control. Original text: **PROPOSED hardening:** brand credentials as `WorkloadCredential` vs `DelegatedUserCredential`; the worker's seams accept only the workload-branded type; add a test asserting a delegated credential CANNOT be injected into `MtReconcileService`. Until that brand lands, T7 is a *convention*, not a compile-time guarantee — call it out honestly. |
| T8 | **Cross-org bind hijack** — one org completes another org's bind. | The bind's `orgId` is the sole registration authority; a cross-org bind resolves not-found (`bind_cross_org`, A3). *(built — `mt-onboarding.service.ts:11,116-127`.)* |
| T9 | **Over-privileged role drift** — the workload role silently gains destroy/IAM-admin/DNS/Owner. | The golden role catalog forbids those by construction; a drift FAILS the golden-file test. *(built — `role-catalog.ts:33-49,116-136`.)* |
| T10 | **Injected cloud id (SSRF/injection)** — a malicious id flows into a cloud call or collection name. | Whitelist id-grammar validators + prototype-pollution guard at the boundary. *(built — `mt-onboarding/id-grammar.ts`.)* |
| T11 | **Session fixation on SSO** — attacker fixes a session id pre-login. | Regenerate the session id after SSO exactly like local login (§3b step 5, mirrors `auth.controller.ts:75-82`). |

---

## 7. Migration / rollout (incremental, reversible where possible)

Ordered waves; **⛔ = live Azure mutation / GATE-D (owner-run, un-verifiable here)**.

- **W1 — WIF runtime mint (logic + mocked tests, safe).** Add the `wif` branch to the credential
  seam — the `mintClientAssertionCredential` helper (topology a) and/or the `ManagedIdentityCredential`
  path (topology b) — + the `wif` descriptor (§4.1, §4.2). All unit/e2e with the credential mint
  **mocked**. Reversible: a feature flag falls back to the existing sp-secret/sp-cert path per
  account. *No live Azure.*
- **W1-live — ⛔ vendor Entra app registration + federated-credential setup + role assignment.**
  Owner-run: register the vendor Entra app, add the federated credential (issuer/subject/audience),
  assign the least-priv role on the managed RG. *Un-verifiable here (no `az`).*
- **W2 — sp-secret → WIF migration (per-account canary).** Per account, once its federated
  credential exists, **shadow-exchange first** (mint the WIF token in parallel, verify it works)
  before flipping `source` sp-secret→wif and dropping the stored secret. **After cutover there is NO
  silent fallback to the secret** — a WIF failure surfaces, it does not quietly revert (that would
  defeat the secretless goal). Do it **per account**; the worker keeps running on the old identity
  until the flip. **WIF-specific hazards to plan for:** FIC **propagation delay** after setup; the
  **~20-FIC-per-app/UAMI limit** (topology 3a with one vendor app × many customers hits this — an
  argument for per-customer UAMIs or a pool); **sovereign-cloud** audience/endpoint variants
  (`cloud` field, §4.1); and **offboarding** (deleting the customer SP + RBAC + the FIC). *(The
  secret's rotation/revocation on Azure is the owner's out-of-band job — out of scope here.)*
- **W3 — Entra SSO for users (logic + mocked tests, safe).** Add the OIDC start/callback + identity
  mapping + `oidc_identities` link (§3b, §4.3). Coexists with local accounts; behind a per-deployment
  flag + tenant allow-list. Reversible (disable the flag → local-only).
- **W3-live — ⛔ Entra app registration for user SSO** (redirect URIs, scopes) — owner-run.
- **W4 — OBO for interactive ops (logic + mocked tests, safe).** Add the OBO service + delegated
  cache + the degradation path (§3d, §3e, §4.4), starting with **start/stop** only. The worker is
  untouched (compile-time separation). Reversible (flag → interactive ops fall back to the
  workload-identity path *only if the owner opts in* — otherwise they simply require the OBO token).
- **W4-live — ⛔ OBO API-permission consent** (the app's delegated ARM permission) — owner-run.
- **W4b — the rest of the interactive mutation surface under OBO** — clear-override, schedule tag
  write, redeploy/reimage/resize, max-price, disks, snapshots (the §5 rows). Each needs Azure actions
  beyond the workload role, so OBO is the identity that carries them; **live runs = GATE-D**.
- **W5 — run-command under OBO** — the most sensitive interactive op; gated behind W4 + a dedicated
  threat-model pass; **live run = GATE-D**.
- **W6 — legacy-route identity reconciliation.** The single-tenant `/vms/*` routes
  (`vms.controller.ts`) still use account refs directly; retire them or convert them to the same
  dual-identity model so no interactive path silently bypasses OBO after cutover.

Each wave: TDD (failing test first) → §1.6 second-model review → kept E2E → GATE-C DoD, per the
project pipeline. The mock stays the single source of truth for any UI touched.

---

## 8. Open questions / decisions for the owner (genuine forks)

1. **Multi-tenant vs single-tenant Entra for user SSO.** Is control-plane login restricted to
   **one** Entra tenant (simplest, safest — `tid` pinned) or open to **multiple** customer tenants
   (needs a per-org tenant allow-list + a JIT-provisioning policy + a home-tenant→org mapping)? This
   sets the whole §3b validation + mapping shape.
2. **Is OBO worth the complexity, and for which ops?** OBO adds an Entra app permission, an exchange,
   a per-user cache, and a real degradation path. Options: (a) **start/stop only** (recommended
   first slice); (b) **+ run-command** (most valuable for least-privilege, also the most sensitive —
   GATE-D live); (c) **skip OBO** and rely on app-RBAC + the workload identity's least-priv role
   (simpler, but no per-user Azure authorization). *Recommendation: (a) first, add run-command as a
   dedicated later wave.*
3. **WIF trust topology (the single most consequential fork — pick before building §3a/§4.1).**
   The FIC lives on the identity that authenticates and trusts an **external OIDC issuer**; per
   Microsoft an Entra-issued token is generally not a valid FIC subject except the managed-identity
   pattern — so the `{issuer, subject}` is set by *where the runtime workload runs*, not by "customer
   Entra". Options:
   (a) **Vendor multi-tenant app + customer SP** — the vendor runtime (a vendor UAMI, or a non-Azure
   OIDC workload: K8s/SPIRE/GitHub OIDC) authenticates as the vendor app; the customer admin-consents
   → a customer-tenant SP → least-priv RG role. FIC issuer = the vendor-runtime's OIDC issuer.
   *Watch the ~20-FIC-per-app limit at scale.*
   (b) **Customer-hosted UAMI** — the control plane runs in the customer's Azure; their UAMI is
   assigned RBAC directly, no cross-tenant WIF. Simplest for self-hosted.
   *Recommendation depends on the deploy model (self-hosted-in-customer vs vendor-SaaS) — an owner
   call.* This decides the `AzureWifConfigV1.wif` shape (§4.1), who owns the app/UAMI object, and the
   offboarding story.
4. **Interactive degradation policy (the §3e fork).** When a user's delegated token is unavailable,
   the default is **refuse** (no worker escalation). Does the owner want an *explicit opt-in* per
   op/org to allow a worker-identity-performed action after the app-RBAC gate (convenience vs the T4
   privilege-confusion risk)? *Recommendation: default refuse; opt-in only with an audit + a clear
   "performed under the service identity" marker.*
5. **SSO ↔ local coexistence policy.** May an org **require** SSO for its members (disabling local
   passwords), and can a single user hold both a local password and an Entra link? *Recommendation:
   allow both by default; let an org-admin require SSO as a per-org policy.*

---

### Review trail (§1.6)

**Round 1 — codex-bridge / gpt-5.5 (adversarial) → verdict INSUFFICIENT.** Findings, all verified
against code and applied:
- **[HIGH] §0.4 overclaimed Azure onboarding.** Azure `complete` always throws
  (`mt-onboarding.service.ts:384-395`); the consent callback + SP provisioning are unbuilt. **Fixed
  §0.4** — now states Azure = bind/material scaffolding only; callback/provision PROPOSED.
- **[HIGH] WIF topology confused** ("vendor app federates to customer SP", issuer=customer Entra).
  Microsoft: FIC issuer = the runtime workload's OIDC issuer; Entra tokens generally aren't valid FIC
  subjects except the UAMI pattern. **Fixed §3a + §8 Q3** — two explicit topologies, issuer not
  hard-coded; diagrams relabeled.
- **[HIGH] §4.1 descriptor insufficient** — added the full Azure object graph (home app/UAMI object,
  SP object, RBAC scope, cloud/sovereign, assertionSource, FIC name, validation). **Fixed §4.1.**
- **[HIGH] OBO cannot run off the ID token** — OBO needs a backend-API **access token** + a
  confidential client + the ARM delegated scope. **Fixed §3b step 1 + §3d step 3.**
- **[HIGH] §5 matrix missed real interactive routes** (schedule/redeploy/reimage/resize/max-price/
  disks/snapshots — `mt-vmops.controller.ts`). **Fixed §5** — full per-op identity matrix + the
  "workload role lacks these actions → OBO carries them" note.
- **[HIGH] T7 overstated compile-time protection** — `AccountRefV1.tokenCredential: unknown`
  (`provider-seam.ts:239`) can smuggle a delegated cred. **Fixed T7** — PROPOSED credential branding
  + test; called out as convention-until-built.
- **[MED] T3 validation placement** (Entra validates the FIC, not the app) — **fixed T3 + §3a step 6**.
- **[MED] OBO cache / Conditional-Access** — **fixed §3d + §4.4** (no persist, no `offline_access`,
  claims-challenge surfacing).
- **[MED] SSO silent email auto-link** — **fixed T5 + §4.3** (link on `(tid,oid)` only, explicit
  linking ceremony, tid→org pinning).
- **[MED] migration hazards** (FIC propagation/limit, sovereign cloud, offboarding, no silent secret
  fallback, legacy `/vms/*`) — **fixed §7** (canary/shadow-exchange + W6 legacy reconciliation).
- **[LOW] "seam only knows sp"** — **fixed §0.3** (CLI fallback exists at the lower seam; MT factory
  emits SP only).

**Round 2 — codex-bridge / gpt-5.5 → verdict INSUFFICIENT.** Round-1 items confirmed resolved; two
new findings, both verified against code and applied:
- **[HIGH] §5 matrix still incomplete/inaccurate** — omitted the network routes (`network/nsg`,
  `attach-ip`, `detach-ip`, `bastion` — `mt-vmops.controller.ts:204-226`), and listed run-command as
  `operator+` when the route is **`org-admin` ONLY** (`:190-193`). **Fixed §5** — added the network
  row + corrected run-command to org-admin-only.
- **[MED] UAMI-direct branch conflated with FIC** — §4.2 minted all secretless Azure via
  `ClientAssertionCredential`, but topology (b) (customer-hosted UAMI + direct RBAC) needs no
  FIC/exchange. **Fixed §4.2 + §4.1** — a `ManagedIdentityCredential` branch selected by
  `assertionSource`; `federatedCredential` is now optional (absent for `azure-uami`).

**Round 3 — codex-bridge / gpt-5.5 → verdict INSUFFICIENT (no [HIGH] remaining).** Confirmed the §5
matrix + the UAMI/FIC split in §4.1/§4.2 are genuinely resolved. One [MED] wording-consistency item:
several build-driving sections + all three diagrams still implied "WIF always = FIC/client-assertion",
contradicting the new `azure-uami` (topology b) branch (§1, §2, §3a step 6, §3c step 2, T1, W1;
component.svg / seq-dual-identity.svg / seq-onboarding-wif.svg). **Fixed** — every spot now qualifies
topology (a) FIC/client-assertion vs (b) UAMI/ManagedIdentityCredential, and the diagrams show both.

**Round 4 — codex-bridge / gpt-5.5 → verdict INSUFFICIENT (no [HIGH]; main prose confirmed clean).**
The topology-(a)/(b) wording fix was complete in the doc but **not yet in the diagrams**: the
component-diagram workload box + the onboarding SVG title/desc/step-8a/descriptor still framed WIF as
FIC/client-assertion only. **Fixed** — the workload box now shows both (a) FIC/client-assertion and
(b) UAMI/managed-identity; the onboarding SVG title/desc/step-8a/descriptor note both topologies.

**Round 5 — codex-bridge / gpt-5.5 → verdict SUFFICIENT.** The diagrams are now consistent with the
two-topology model; **no [HIGH]/[MED] remain**. One [LOW] cosmetic nit (the component-diagram Entra
box still emphasised FIC) was applied anyway — the box now notes topology (a) FIC vs (b) UAMI. The
design is **converged and second-model-approved** (5 rounds, within the ceiling).

- GATE-B (owner "designs done"): **pending** — this is the design set presented for owner sign-off
  (RECORDED here + in STATUS on sign-off, §8.1). **No app code, tests, or config were changed.**


## 10 Eylül 2026 — Microsoft bağlantısının sürekli açık olması

Kullanıcının “bu aktif olmalı her zaman” talimatı önceki varsayılan-kapalı dağıtım tercihinin yerini alır. Amaç, bu bilgisayardaki normal uygulama başlatmalarında kişisel Microsoft girişi ve Azure bağlantısının açık olmasıdır.

Kapsam: Compose API ve gateway için `AZURE_INTERACTIVE_ENABLED=true`; API client ID/dönüş URI/origin ayarları; Vault boot loader için `AUTH_SSO_CLIENT_SECRET`; native OIDC callback'in split-domain arayüzüne güvenli dönüşü; ilgili regresyon testleri. Mevcut Azure Spot Control Entra uygulamasına iki Web callback eklenir ve mevcut kimlik bilgileri silinmeden yeni backend secret üretilip `secret/spot-api` içinde saklanır. Secret source, Compose, tarayıcı ve inceleme çıktısına yazılmaz. ARM delegated izni ve hesap türleri zaten kayıtlıdır.

Akış: Web → API/gateway → Microsoft → API callback → yapılandırılmış HTTPS web origin → native oturumla uygulama. Kullanıcı/org izolasyonu, PKCE/state/nonce, CSRF, kurumsal allowlist, MFA politikası ve VM yazı yetkileri değişmez. Tespit edilen dağıtım açığı: native giriş callback'i yalnız `/` döndürüyor ve ayrı API domain'inde bırakıyordu; dönüş adresi yalnız operatörün sabit HTTPS web origin'inden üretilecek.

Doğrulama: Vault secret aktarımı ve eksik secret; başarılı/başarısız split-domain callback ve kötü origin; mevcut OAuth e2e; gerçek Microsoft authorize başlangıcı, durum endpoint'i ve servis sağlıkları. Son kullanıcı adına interaktif Microsoft kimlik doğrulaması taklit edilmez. Bağımsız cross-model-review tekrar denenir; geçerli üç tur olmadan CLEAN sonucu verilmez.

Dağıtım: mevcut çalışan imajın üstüne yalnız ilgili API derleme çıktıları alınır, böylece eşzamanlı ödeme çalışması yayına karışmaz; gateway ayarı kalıcı Compose üzerinden uygulanır. Geri dönüş: önceki API imajı ve Compose ayarları kayıtlıdır; yalnız eklenen Entra credential/callback kayıtları gerektiğinde geri alınır. Oturum token'ları restart'ta düşer, Microsoft yeniden giriş isteyebilir. Varsayılan-kapalı feature süresi kaldırılmıştır; secret süre sonu ve yenileme tarihi işletim kaydına yazılır.

Ek dağıtım düzeltmesi: çalışan NPM erişim log biçimi `$request_uri` içerdiğinden OAuth authorization code query değerini yazabiliyordu. Yalnız API domainindeki iki yeni callback için NPM kendi backend yapılandırma API'siyle kalıcı özel location eklenecek; bu location'larda erişim ve hata loglarına hassas query yazılmayacak. Diğer proxy host ve yollar korunacak, Nginx yapılandırma testi ve sentetik marker log kontrolü yapılacak. Önceki özel yapılandırma `edge-before.json` kaydındadır.
# 2026-09-26 — approved application identity / cloud authorization separation

APP-CLOUD-20260926-R1 supersedes Microsoft application login: the application authenticates its own Keycloak/local account, then authorizes a cloud connection inside the current organization. Entra personal/corporate app-login controllers are unregistered and old Entra app sessions are refused regardless of flags. Entra authorization-code/PKCE/JWKS helpers remain available to the post-login Azure connector.

Interactive start/callback bind the same authenticated `{userId, orgId, session}` tuple. The gateway supplies its validated signed session binding; the API-only path supplies the real login session ID. No secondary API cookie is manufactured for gateway traffic. Callback is authenticated and organization-authorized before code exchange; mismatch/replay/expiry cannot attach a grant to another actor. Ephemeral connection credentials remain memory-only and never become worker credentials. The 27 September amendment uses Microsoft-provided access lifetime and bounded eight-hour session renewal; bearer expiry and metadata retention are separate.

Gateway requests bypass legacy session loading/touch, not authentication: signed internal context is still verified by the auth guard. Legacy authenticated sessions enforce the seven-day absolute expiry even on public routes; logout errors cannot be represented as success. Own-account login and cloud authorization have separate UI and server surfaces.
