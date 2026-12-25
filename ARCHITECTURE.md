# IdleZero — Architecture (ground truth)

Current factual reconciliation and historical boundaries: [implementation evidence](docs/CURRENT-IMPLEMENTATION-EVIDENCE.md) (2026-11-02).

> Default model: global `~/.claude/CLAUDE.md §3.8`. **The model is constant; only the
> process boundary moves.** Today this runs as a **modular monolith *shaped like* the
> topology** — one NestJS app, one React app, a Caddy edge — built with the §3.8 seams
> (three edges · bounded-context modules · async events · correlation id · async-UI ·
> RBAC) so the later split into services + a broker is a deployment change, not a rewrite.
> Companion to [STATUS.md](STATUS.md) (the authority for "what's done") · [PLAN.md](PLAN.md)
> · [PLAN-SAAS.md](PLAN-SAAS.md) · [docs/DOMAIN.md](docs/DOMAIN.md).
>
> ⚠️ **TARGET** = designed, not built. **GATE-D** = live/money/irreversible, owner-run only
> (verified mocked here — no cloud creds in this workspace). Status claims come from STATUS.md.

The product re-grounded (2026-06-27, DOMAIN §10) from a single-tenant Azure tool into a
**multi-cloud SaaS that manages customers' OWN cloud accounts** — vendor metadata + commands
only; customer application traffic never transits the vendor. Two planes:

- **Control plane (Track A) — BUILT.** Org-tenancy isolation, billing, the org-isolated
  port of every rich feature (`org/mt-*`). MongoDB-backed, multi-tenant.
- **Data plane:** Azure has real runtime account adapters and an explicit delegated interactive connection. Some Track-B deployment ports remain deferred. AWS/GCP now have a separate organization-scoped connection module for setup, real identity verification and paginated inventory; it does not supply VM control, billing or scheduling.

The application data store is **MongoDB**, including platform users and sessions, tenant collections and billing coordination. The old single-tenant Prisma/Postgres application stack was retired. PostgreSQL is used only by the optional Keycloak appliance. The API does not mount or depend on the operator's Azure CLI login.

Application authentication uses its own local account or Keycloak gateway. Microsoft OAuth authorizes Azure access after login; the old application OIDC controller is unregistered. Cloud callbacks bind user, workspace and authenticated session. Express guest handoff is a separate, narrowly scoped session and creates no application user or membership. Gateway session payloads are encrypted, and expiry/logout checks fail closed.

When personal Microsoft identity does not identify an Azure resource directory, the UI offers explicit directory hints from the active workspace's readable Azure accounts and the actor's current interactive connections. The account API's additive nullable `azureTenantId` is a public routing hint, filtered to GUIDs excluding the consumer tenant; no credential or operator fallback is exposed. A selection always starts normal tenant-bound user authorization and is never proof of personal access. Unknown directories still require a domain/ID with Portal guidance; first-party MSA passthrough is not assumed.

Interactive Azure connections have independent opaque IDs, including multiple Microsoft identities or scopes in the same directory. After Azure authorization, the user saves a name and one discovered subscription with a resource group or an explicit all-visible-groups scope. Metadata and bearer tokens remain in the actor's application session in API memory; a reload restores metadata, while logout, expiry or API restart requires authorization again. The saved scope is enforced on VM inventory, details, enrollment and power calls; resource-group discovery can inspect another discovered subscription to edit the scope. Scope changes clear enrollment and invalidate previous reads and writes not yet dispatched. Confirmed receipts for already-dispatched Azure commands remain audit facts. Targeted disconnect removes one connection; session logout removes all. This is separate from durable workload accounts and scheduling grants. See [interactive connection service](packages/api/src/org/mt-onboarding/azure-interactive-connect.service.ts), [VM operation guards](packages/api/src/org/mt-vms/azure-interactive-vm.service.ts) and [connection setup UI](packages/web/src/components/AzureInteractiveConnectPanel.tsx).

---

## 1. Edges (north-south) — three external entry points

- **Edge / gateway** — *today:* `infra/caddy` (`Caddyfile`): TLS termination, reverse-proxy
  (`/api/*`→api, `/`→web), strict security headers (HSTS, CSP `script-src 'self'`, frame-ancestors
  none), gzip. No internal module is exposed directly. **TARGET:** a richer gateway role
  (edge rate-limit, edge authn, per-route routing). ✅ edge exists · ◑ gateway features partial.
- **Authentication** — *today:* **in-API** (`auth/*` — argon2 password + express-session + CSRF
  via csrf-csrf; DB-backed `SessionAuthGuard` re-loads the live identity every request) **+ the
  STAGED gateway/Keycloak split (2026-07-07, design/ARCH-GATEWAY-KEYCLOAK.md): `packages/gateway`
  (BFF /session/* · org-directory over the Mongo registry · signed InternalContextV1) is BUILT and
  the api accepts a verified gateway context as the principal (fail-closed; org re-resolved
  api-side); Keycloak/compose infra is WRITTEN, live cut-over = owner-run (PLAN GW-1).** Owner rule
  2026-07-07: ALL UI traffic — including Keycloak's browser endpoints — transits the gateway.
  ✅ authN + session + CSRF enforced · ◑ gateway coexistence staged.
- **Web / UI** — `packages/web` (React 18 + Mantine 7 + TanStack Query). One set of components;
  the dev-only mock layer is the isolated `@idlezero/web-mock` package (env-gated, proven absent
  from prod build). **Async-UI is still polling, not pushed** (§5).

---

## 2. Multi-tenancy — per-org PHYSICAL isolation (Track A, BUILT)

The tenant boundary is **physical, not a `WHERE org_id=` filter**: each org gets its own set of
MongoDB collections named `o_<orgId>_<coll>`. The collection name *is* the boundary, so there is
no shared tenant-data collection to leak from.

- **`OrgStore.for(orgId)` is the primary choke point** (`org/org-store.ts`). It returns a
  `TenantRepo` bound to exactly one org's `o_<orgId>_*` collections; `tenantCollectionName`
  validates the org id (`^[a-z0-9]+$`, no namespace injection), whitelists the collection
  (`TENANT_COLLECTIONS`), and **fails closed** with no active org. Per-org indexes/uniqueness are
  provisioned per collection (self-healing before first write); every doc is `orgId`-stamped for an
  integrity audit (defense-in-depth). Two Track-B contexts (M5/M6) own per-org tenant stores
  *outside* `OrgStore.for` — `mt-events/event-store.ts` (`o_<orgId>_event_records`) and
  `mt-activator/wake-store.ts` (`o_<orgId>_{wake_intents,host_registry}`) — but each uses the
  **same injection-hardened name builder** (mirrors `tenantCollectionName`: org-id regex, no
  path-like name, fail-closed), so the physical-isolation invariant holds; folding them into
  `TENANT_COLLECTIONS` is a deferred integration step, not a security gap.
- **Org-closure + membership roles, re-resolved per request** (`org/org-closure.ts`,
  `org/org.service.ts`, `org/org-context.guard.ts`). A transitive-closure table
  (`orgs`/`org_closure`/`memberships`, all **global registry** collections) drives the subtree a
  parent may read; `OrgContextGuard` re-resolves the `OrgContext` (active org + role-in-that-org +
  subtree + IP allowlist) **every request**, so a removed member / changed role / suspended org
  takes effect immediately. Suspended orgs are excluded from subtree reads and from the worker.
- **The `spotOrg` nonce gate** (`azure/spot-org-gate.ts`) is the per-org **cloud-side** isolation
  boundary on a SHARED subscription/account. `managedBy=spot-gatekeeper` only says "this tool may
  touch it"; the box must also carry `spotOrg=<account.spOrgNonce>`. (These are the generation-1 names; a connection whose
  code starts with `i` uses `managedBy=idlezero` and `idlezeroOrg`: `azure/ownership-names.ts`.) The **read side**
  (`vmBelongsToOrgAccount`/`selectOrgVms`) fails closed (missing/foreign/malformed nonce ⇒ leave
  it alone); the **write side** (`orgClaimTags`, the M-governance adoption path) stamps the nonce.
  An optional `MANAGED_NAME_PREFIX` name gate layers on top.
- **Session-less requests route by the REGISTRY row, never the payload.** Webhooks/connectors/agents
  have no session, so a small set of **global registries** map an inbound credential to its tenant
  authority, then enter that org's `OrgStore`:
  - `event_sources` (M5 webhook ingest), `activator_keys` (M6 wake), `agent_keys` (M9.1 devbox
    agent), `onboarding_binds` (M7). The identity services
    (`mt-activator/activator-identity.service.ts`, `mt-agent/agent-identity.service.ts`) resolve
    `kid → row`, and the verifier **REBINDS the token's `{orgId, accountId}` claims to the row's
    authority** (the scope-widen/confused-deputy defense — a stolen org-A secret signing
    `{orgId:B}` is rejected `scope_mismatch`), checks the revocation epoch, and only then enters
    `OrgStore.for(row.orgId)`. The registry path uses `registryCollection()`, which **refuses any
    `o_*` tenant namespace**.

---

## 3. Multi-cloud — the provider seam (Track B, adapters BUILT MOCKED)

A narrow, named, **versioned** seam (`packages/api/src/providers/provider-seam.ts`) — interfaces +
cloud-agnostic canonical types only, no SDK import. EXTRACTED from the real Azure services (never
re-decided); the spot taxonomy stays DISTINCT (`SpotBlockClass`/`LifecycleKind` re-exported from
`@idlezero/contracts`, never collapsed).

- **The four seams:** `PowerControlV1` (getManagedBox / start / stop / `casOverrideTag`) +
  `InventoryV1` (`listManagedBoxes` with tags), `ProviderEventAdapter` (= the M5 EventSource,
  hostile-safe `normalizeBatch`), `CostReaderV1` (managed-slice / whole-account / **org-scoped**
  MTD — the org slice REQUIRES the nonce, the whole-account path is account-admin-only so an
  org-scoped read can never leak another org's spend), `IdentityModelV1` (secret-less, per-call
  `credentialFor` + cheap `checkSession`).
- **Canonical types:** `VmLocatorV1`, the rich `ManagedBoxV1` (live canonical id — **never the
  echoed request id**, the name-reuse/IDOR guard; power state, spot priority/maxPrice/eviction-policy
  kept distinct, root-device type, tags, worker-facing coordinates), `BilledResultV1`
  (degradable — `forbidden`/`unavailable`, **never $0** for "couldn't read"), the discriminated
  `ProviderCredentialV1`, and `AccountRefV1` — **secret-less**, carrying non-secret record locators
  `{orgScopeId, accountRecordId}` so a shared subscription can't decrypt the wrong org's secret.
- **Credential safety (`providers/account-ref.ts`):** `accountRefFromAccountDoc` is the only
  sanctioned producer (stamps `orgScopeId = ctx.orgId`, asserts the doc belongs to the org, copies
  no secret); the ctx-bound `resolveAccountDoc` treats `orgScopeId` as a must-match HINT and the
  server-resolved `OrgContext` as the authority, so a forged/stale ref yields no mint. The
  per-context `ProviderSeamFactory.forContext(ctx)` binds the mint to that ctx (no singleton trusts
  a caller-supplied ref).
- **Adapters:** the older multi-cloud control seam remains a partially deferred Track-B interface. Azure uses live account credentials. The separate `CloudConnectionFactory` dispatches AWS SDK v3 STS/EC2 and Google HTTPS STS/IAM/Compute inventory after validating the stored organization-owned connection. It does not register AWS/GCP connections as Azure accounts or claim the older power/cost ports are implemented.
- **Seam → modules rewire (Steps 0–5 COMPLETE).** `mt-finance`, `mt-cost`, `mt-vms` (power slice;
  disk/net/snapshot stay HYBRID-direct on Azure), `mt-activator` and the **reconcile worker** now
  speak the seam. The worker is injected the narrow **`WorkerPowerPort`** (`Pick<PowerControlV1,
  'getManagedBox'|'start'|'stop'> & InventoryV1`) which **structurally lacks `casOverrideTag`** —
  so "read-only on intent" is a **`tsc` boundary** (a future tag-write would not type-check), not a
  brittle grep. The design pass caught 4 blockers a blind rewire would have shipped (wrong-org
  decrypt on shared subs · echoed-resourceId IDOR · un-tagged worker fresh-reads · un-scoped cost
  leak) — proving the §8 design-first call.

---

## 4. Bounded contexts — east-west (today = in-process NestJS modules)

All `org/mt-*` modules are org-isolated through `OrgStore`; all under one app (`app.module.ts`,
29 `Mt*Module`s in its `imports` array, counted 2026-10-28; the older "23" was stale). Track-B context modules + their key invariant:

| Context (module) | Owns | Key invariant |
|---|---|---|
| **Org directory** `org/org.service`, `org-store`, `org-closure` | `orgs`/`org_closure`/`memberships` (registry); all `o_<org>_*` | physical per-org collections; role re-resolved per request; fail-closed |
| **mt-vms / mt-vmops** | per-org `vms` mirror; live VM ops; the delete journal (`vm_operations`); the create-attempt record — the pending `vms` row of a journaled create (`createRequestId`, `payloadHash`, `createProgress`, `createState`, `createLeftovers`); release (a thin caller of the ownership protocol, see mt-governance) | `resolveLive` re-gate (fresh read + nonce + azureId bind + kind consistent with the record, D10) before any op; power via seam, disk/net HYBRID-direct. **A journaled create (the request carries a `requestId`) never makes a second machine:** a replay is answered by the attempt's status (`CREATE_IN_PROGRESS` · `CREATE_UNRESOLVED` · `CREATE_LANDED_INCOMPLETE` · `CREATE_DELETED` · `CREATE_REAPED` · `REQUEST_ID_REUSED` · the replayed `failed-safely` error), and `failed-safely` is chosen only when nothing was sent or every intended resource is proven absent/removed — otherwise the row stays `compensation-unresolved` and keeps the admission. A rejection that left no attempt behind carries `attempt: 'none'` (the only signal besides `failed-safely` that ends a client's journal). **A delete** with a `templateReceipt` is bound to that box AND that machine inside the acceptance transaction, and `dataDiskIds` limit the data-disk choice to the disks the dialog showed (any other disk is kept and reported; `delete` without the list is 400). Id-less creates behave as before |
| **mt-reconcile** (worker) | converges power per org; the worker's side of the ownership registry — mirror-row creation through `OwnershipRepo.fenceObservation`, update-only writes to existing rows (`updateByAzureId`), the registry retention sweep (`sweepStale`, once per org per pass after a complete listing); the reaper of create attempts and the kept-disk hold sweeper (via `CreateJourneyService`) | READS override/schedule tags, converges power, **NEVER writes intent** (WorkerPowerPort lacks `casOverrideTag`); spot evict/capacity/quota DISTINCT. **Observation fence:** a mirror row for a VM the worker found is created only in ONE transaction with the VM's `vm_claims` write (`unclaimed` generation 0, or `lastObservedAt` on the existing document), and only if that document's generation is unchanged and no operation is running — an observation older than the registry is refused, never retried blindly; an update never recreates a row removed meanwhile. **A kept-disk hold is settled by reading the TARGET VM** (create/attach: is the disk in its disk list) or the disk (delete) — expiry alone never releases |
| **mt-cost / mt-budget / mt-finance** | per-org cost snapshots, budgets, per-account spend | org slice via the nonce-scoped `CostReaderV1`; whole-sub withheld on shared subs; never $0 for an unreadable bill |
| **mt-governance** (+ `org/ownership/*`) | the WRITE side of the spotOrg gate and the **ownership-operation protocol**: the GLOBAL registry `vm_claims` (one record per VM across organizations; states `unclaimed` · `confirmed` · `op` · `released`, plus the legacy `pending`/`adopting` read as an `op` and converted on first contact); fenced steps (each step is a Mongo transaction that bumps `op.step` and commits its protected write); the Azure **write ledger** on `op.writes` (`issuing` → `accepted` / `landed` / `rejected` / `unsent` / `unknown` → `verified` / `resolved-settled` / `unknown-abandoned`); the operations adopt · repair · release · re-adopt, incl. the tag-drift recovery kinds `recover-a` / `recover-b` and their seven-condition proof; the ambiguity scan (`OrgStore.scanMirrorsFor`); abandon (`POST /mt/ownership/:azureId/abandon`, org-admin) and the platform override (`POST /platform/ownership/:azureId/override`) | **At most one operation per VM, and no operation ends over an unresolved write:** acquisition and takeover are compare-and-set on the server clock (`$$NOW`; 5-min lease, 30-min maximum age), every step is fenced by `{id, orgId, op.id, attempt, step}`, and a terminal step is refused while any ledger entry is `issuing` / `accepted` / `unknown`. A write with no answer is settled only by a fresh Azure read after `issueBy` + 30 min (D1 = SETTLE) — never guessed, never retried as new. Every Azure ownership write needs a `LedgerToken` minted only by the ledger. Another organization's record reads as absent or refused and discloses nothing (no org id, name or count); the ambiguity scan fails closed. Recovery writes only when all seven proof conditions hold, checked at acceptance and again under the per-VM lock just before the send. Child-tag propagation (phase `children`) is idempotent |
| **mt-box-templates** (REQ-BOX-TEMPLATE) | per-org `box_templates`, `kept_disk_holds`, `create_tombstones`; routes `mt/box-templates` (save · list · get · `:id/start-again` · rename · delete) and `mt/vms/attempts/:requestId`; the create journal logic (`create-journey.service`, `create-attempts.service`, `create-progress.recorder`) and the kept-disk reservation (`kept-disk-reservation.service`, `hold-fence`); the hold routes sit on `mt/disks/:id/holds/{release,confirm-gone}` (mt-vms) | A template is one immutable saved version of a box's settings, every setting `{known, value}` or `{unknown, reason}` — never a guessed default, never key material (an SSH key is a reference + fingerprint). It is built by the server from its own reads and saved BEFORE the delete is accepted. The kept-disk **reference is single-use** (`available → reserved → consumed`; back to `available` only on a failure proven by identity) and flips in the same transaction that acquires the hold. **One hold per disk INSTANCE** (unique `{diskIdLower, instanceId}`; purposes create · attach · delete); a hold is released only on a settled, read-back outcome — expiry alone never releases, and `unconfirmed` holds leave only by the audited operator release (offered, not guaranteed, after the 30 s abort window and a fresh read of an unattached disk) or, for a delete whose acceptance was not recorded (`do-not-reuse`), when Azure reads the disk gone (`confirm-gone`). Absence is never proof of non-existence: it needs a terminal operation AND a later identity-bound read. Create attempts leave a tombstone (`deleted` · `failed-safely` · `reaped-unresolved`, never expiring) when their row goes. Every body passes `UnsafeJsonGuard` (prototype-pollution keys / depth / size → 400 before anything is written) |
| **mt-events** (M5) | lifecycle-event ingest | agentless Event-Grid/Activity-Log/EventBridge → `evicted` needs POSITIVE preemption evidence (never guessed); per-org HMAC + replay + idempotent; reconcile-against-cloud = truth |
| **mt-activator** (M6) | wake-on-request | wake = a `casOverride` USER action the reconciler converges, **never a worker intent write**; always-in-path proxy; host-allowlist/SSRF/dedupe; token rebinds to `activator_keys` row |
| **mt-idle** (M9) | idle fact-layer with a wired per-org store | idle is a measured FACT (interactive/serving/k8s taxonomy; idle-stop OFF for serving/k8s); reconciler stays read-only on intent; disk+IP still bill. `idle_policy`/`idle_state`/`idle_signals` are in `TENANT_COLLECTIONS`; `makeIdleStore` binds them through `OrgStore.for(orgId)` and provisions indexes. Storage and signal ingestion do not establish an automatic idle-stop action: `decideIdle` has no production caller |
| **mt-agent** (M9.1) | in-VM devbox agent ingest | report is **ADVISORY, never authoritative** (forged/replayed/lying report can't force or prevent power); `agent_keys` registry, ≤15min token |
| **mt-onboarding** (M7) | per-cloud install/runtime identity binds | two-tier (install=admin / runtime=secret-less least-priv); ExternalId/WIF/consent registry; `complete()` single-use atomic CAS |
| **mt-domains** (M8) | tenant→domains→boxes | TXT ownership-verify; one canonical domain + one open ACME order per cert per org; day-2 routing |
| **mt-access** (M10) | access modes (public/private) | positive per-source-class default-deny proof; NSG/SG drift cache; live applyRuleSet = GATE-D stub |
| **mt-observability** (M11) | per-tenant metrics/SLO/billing-attribution/drift | derived over org-isolated data only — no cross-org leak; SLO target/state/export-audit collections |
| **mt-audit / mt-metrics / mt-saas-feed / mt-members / mt-settings / mt-billing / mt-dashboard** | per-org audit, aggregates, UI feeds, members, settings, billing, dashboard adapters | each org-scoped via OrgStore; billing is tier-based (`billing/*` Stripe + entitlement) |

Several Track-B modules carry **throwing GATE-D stubs** for the live actions (IaC-apply, cert/DNS
issue, role-create, live wake/deallocate, in-VM install) — built + mock-tested, owner-run only. The
stub lives in a **module-specific port/guard file** (no single shared filename): e.g.
`mt-domains/ports.ts` (`GATE_D_MESSAGE = "not wired live (GATE-D)"`), `mt-onboarding/cloud-probe.port.ts`,
`mt-access/network-control.port.ts` (`GateDRequiredError`, owner opt-in `IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION`),
`mt-agent/gated-live.ts`. The default binding throws; an owner/integration deployment swaps in the
live adapter.

---

## 5. Async events & async-UI

- **East-west today = direct in-process calls + the per-org reconcile loop.** There is **no event
  broker and no internal event bus** yet — this is the headline §3.8 gap. The M5 lifecycle events
  (`evicted`/`deallocated`/…), the wake intents, and the per-org audit/feed are the contracts a
  broker would carry; today they flow as method calls + Mongo writes. **TARGET:** an outbox + broker
  (Kafka-like) so the seams exist before any service split.
- **Async-UI today = polling**, not push. The web uses TanStack Query `refetchInterval`; the
  notification center reads the `mt-saas-feed` `/mt/notifications` feed by polling, not WS/SSE.
  **TARGET:** push updates/notifications over WebSocket/SSE off the event stream, with the UI
  handling eventual/out-of-order updates (optimistic → event confirms/rolls back). No `@Sse`/WS in
  the API today.

---

## 6. RBAC

- **Legacy single-tenant:** `auth` roles `admin · operator · finops · auditor`, enforced by the
  global `RolesGuard` + `@Roles()` over the DB-backed session (a wrong-role mutation → 403,
  negative-tested).
- **Tenant plane:** the active-org role (`org/org-roles.guard.ts` `@OrgRoles()`) — `org-admin ·
  operator · finops · auditor` — taken from `req.orgContext.role`, NOT the legacy `session.role`
  (the two are deliberately not confused during coexistence). Cost/budget/finance reads are
  role-gated (`@OrgRoles('org-admin','finops','auditor')`); `run-command` (root guest exec) is
  org-admin only. **TARGET:** UI module-level visibility gating per role (the mock has it).

---

## 7. Diagnosability (§3.7)

- **Typed error taxonomy:** `azure/azure-error.ts` (`SafeAzureError` + the DISTINCT spot classes —
  eviction · capacity · quota · `spot_price_too_low` · `sku_region_unavailable`) and
  `providers/provider-error.ts` (`classifyProviderError` → the cloud-agnostic `SpotBlockClass`).
  `safeAzureMessage` sanitizes every cloud error before it reaches a log/DTO — never leaking
  credential material (§5.3).
- **Health/liveness:** the worker tracks `lastRunAt`/`lastSuccessAt`/`stalled` (alive-and-converging
  vs alive-but-failing vs hung), and exposes a per-org liveness slice for M11. `/health` (DB) +
  `/status` (reconcile last-run) exist. **Stall threshold:** `assessStall()`
  (`packages/api/src/reconcile-shared/reconcile-heartbeat.ts`) flags the loop stalled after
  `max(3 × interval, 180 s)` without a pass — three missed 60 s ticks, so one slow pass is not an alarm (a
  2 × interval / 120 s threshold was proposed on 2026-10-17; the owner kept 180 s, DEC-2026-10-21-OCT THRESHOLD=KEEP180). **M11 seam:** `MtReconcileService.getOrgStatus(orgId)` returns that org's own slice
  (`ok`, `consecutiveFailures`, `stalled`, `anchored`), persisted per org in `WorkerHeartbeat` so it survives a
  restart. Startup and manual passes share one bounded heartbeat-hydration gate before any pass; the interval is
  registered only after hydration settles. A read failure or five-second timeout leaves unknown history until a
  fresh pass supplies it; a late read cannot overwrite a newer slice. Recovered `ok` derives from the stored failure
  count, not an invented success; prior account error details were never persisted and are not reconstructed.
  Shutdown prevents a delayed bootstrap from starting a loop. The180-second minimum stall threshold remains unchanged.
  `/mt/health/system` lists it per org as `workerLiveness` (platform operators only — the aggregate is
  cross-tenant). **TARGET:** a correlation/request id threaded edge → worker
  → events across the whole mesh, and structured boundary logs at the right level throughout.

---

## 8. Deployment posture

- **Now:** `docker-compose.yml` provides API, web/edge, MongoDB and Vault, with optional gateway/Keycloak (and its appliance PostgreSQL). API secrets use scoped Vault access. Customer cloud identities belong to their workspace. Source changes do not update existing running containers automatically.
- **How secrets are seeded (SEC-P3-015, 2026-12-24).** `infra/vault/vault-init.sh` has ONE random generator
  (`gen_checked`: it counts the raw random bytes before it encodes them, and stops the script on a short read) and
  ONE set of field helpers. A field is written only when a read showed it absent; "absent" is accepted only for the
  exact exit status and message Vault gives for it, any other read answer stops the script. The version is read
  first, the field is read at that version, and the write carries that version, so another writer in between makes
  the write fail instead of being overwritten. A field that exists is never written, also when it is empty. Values
  reach the Vault command as file references, never as arguments. There is no transaction across paths: a stop
  leaves the fields written so far, each complete, and the next start continues.
- **Database access (SEC-P1-006, 2026-12-24).** MongoDB requires a login. The single-node replica set starts with a
  keyfile, which switches access control on. `vault-init` generates the keyfile and three passwords once into Vault
  (`secret/idlezero-mongo`, a path only the `mongo-env` job's own scoped token can read) and keeps a copy of each
  service's own password in that service's existing path (`secret/idlezero-api` / `secret/idlezero-gateway`, field
  `MONGO_PASSWORD`). `mongo-env` writes the keyfile to a volume only `db` mounts and the passwords to a volume only
  `db-init` mounts. `db-init` runs in the database's network namespace on every start: it initiates the replica set
  and creates the administrator through MongoDB's localhost exception when no user exists yet (a first start, or a
  data volume from before this change — the stored documents are not touched), creates or updates `idlezero_api2`
  (`readWrite` on the platform database, nothing on `admin` or other databases) and `idlezero_gateway` (its registry and
  session collections only), then checks that a connection without a login is refused and that both logins work.
  The API's user name is part of the program and the gateway's comes from Compose (`MONGO_USER`); both take the password from Vault at boot and pass both to
  the driver as options, never inside the address. No password or keyfile is in the repository, in Compose values, in
  `.env`, on a command line or in a log.
  **Login generation (OSS-P2-005):** `idlezero_admin2`/`idlezero_api2` replaced `idlezero_root`/`idlezero_api`, which
  `db-init` drops. This is a fence: a build that does not know the second set of cloud-side names cannot reach the
  database. `db-init` writes `loginGeneration: 2` into the installation mark last; `NewNamesGuard`
  (`packages/api/src/org/new-names/`) reads the mark, this process's own login and, for AWS, the adapter's
  `namesTables` (`GET /v1/names`) before any connection or domain gets the second set, and refuses (409 `new-names-not-ready`) otherwise.
  Going back: `infra/mongo/logins-back.js`, refused once a generation-2 record exists.
  Acceptance: (A1) credentials required, keyfile in use; (A2) least-privilege users for API and gateway; (A3) an
  unauthenticated connection is refused and `db-init` logs that check on every start; (A4) the host ports of
  MongoDB, Vault and Keycloak's admin console exist only in the local development override and are bound to
  `127.0.0.1`; (A5) an existing data volume is upgraded by `docker compose … up -d --build` with no further step;
  (A6) no secret in a forbidden place; (A7) tests and CI keep their own throwaway MongoDB without a login.
  Limits: no TLS between services and MongoDB (private Compose network); the API's read-write right covers the whole
  platform database, registry included (splitting registry and tenant data is separate work); operator scripts that
  take `MONGO_URI` need an address with a login, supplied from a private file; images built before this change cannot
  log in and stop at boot until rebuilt.
- **Split trigger:** multi-tenant scale / a team / independent-deploy needs → extract the worker,
  cost, auth and the Track-B data-plane contexts as services behind a real broker. The seams
  (provider seam, OrgStore choke point, session-less registries, the M5/M6 contracts) and the
  versioned contracts (`@idlezero/contracts`) land first, so the split is a **deployment change, not a
  rewrite**.

---

## 9. What is mocked / GATE-D / unbuilt (honest)

Interactive list and renewal (AZURE-ACCOUNT-LIST-RENEWAL): the shared Cloud accounts table renders separately typed Microsoft session rows and persisted workload accounts; row actions select the exact actor-owned connection ID. The Azure resource phase opts into `offline_access`; rotating refresh credentials remain in backend memory for an absolute eight-hour window, scoped to the application actor/org/session. Authenticated ARM demand and the visible connections page can renew against the stored tenant and fixed ARM scope. Public metadata adds renewal state, session expiry and credential generation only. Terminal rejection requires explicit same-tenant/oid reauthorization and scope revalidation. No durable account, refresh-token persistence or worker grant is created. Concurrent renewal/configure and stale ARM401/UI replies have generation/object fences; power POSTs are never automatically replayed. [Implementation, release evidence and limits](docs/reviews/2026-09-27-azure-account-list-renewal-results-tr.md).

Microsoft connection entry (AZURE-AUTO-ACCOUNT, AZURE-SINGLE-DIRECTORY-CONTINUATION): identity discovery uses common with openid/profile only; verified organization context routes a fresh tenant-specific ARM request. Verified consumer identity automatically continues when complete bounded current-org metadata and same-actor/session hints identify exactly one resource directory. Missing, ambiguous or unavailable candidates retain directory recovery. This server-side transition preserves the original actor/metric/deadline, rotates state/nonce/PKCE, and lets Microsoft reuse its session without forcing account selection. It asserts no cross-tenant OID equality and grants no access from the hint alone. Interactive phase proof stays in the actor/session-bound in-memory reservation; Express stores only purpose/PKCE request metadata and never takes identity-only tokens into ARM custody. Legacy Express requests with no purpose retain their ARM meaning. This does not alter application login. See [live acceptance and rollback](docs/AZURE-OAUTH-LIVE-RUNBOOK.md) and [release evidence](docs/reviews/2026-09-27-azure-single-directory-continuation-results-tr.md).

Interactive connection wizard (AZURE-CONNECT-WIZARD): frontend stages separate Microsoft entry, resource discovery/selection, editable name/review and saved management. Only sole actual subscription/group values are defaults; subscription-wide scope requires explicit selection. Known workspace/session directories are routing hints, never delegated credentials. The current directory is excluded from optional directory switching; an explicit verified source connection plus target directory omits optional `prompt=select_account`, allowing Microsoft SSO while retaining tenant and actor checks. New-account entry keeps account selection. Unknown first consumer resource directories can still require advanced recovery. Late responses are fenced by selected connection and active stage. No request/response or persistence schema change. [Implementation, release evidence and limits](docs/reviews/2026-09-27-azure-connect-wizard-results-tr.md).

- **Implemented / not live-accepted in this remediation:** AWS SDK v3 STS/EC2 inventory, Google STS → service-account impersonation → project identity → Compute inventory, downloadable trust templates, and the Express installer/runtime credential separation. Provider protocol fixtures do not establish acceptance against real customer accounts.
- **Live cloud operations remain separate:** cloud role grants, customer infrastructure apply/destroy, actual VM operations and payments/refunds were not performed by this remediation. The current local API/web deployment and public acceptance are recorded in [AZURE-AUTO-ACCOUNT results](docs/reviews/2026-09-26-azure-auto-account-results-tr.md).
- **Deferred:** full AWS/GCP compute and cost parity, legacy Track-B deferred ports, service extraction and an event broker. See the current requirement matrix in `CONFORMANCE.md`; older historical milestones do not establish current runtime evidence.
- **Ownership protocol, tag-drift recovery and box templates — historical 2026-10-28 baseline; current validation below.** Built and exercised against a fake Azure and a real MongoDB replica set only (kept tests: `packages/api/test/ownership-*.e2e-spec.ts`, `tagdrift-recovery.e2e-spec.ts`, `box-templates-*.e2e-spec.ts` and the unit specs beside the code); **independent cross-model review is OWED** (`process/review-owed.json`), that historical registration is not a current implementation review. Current separate-agent implementation reviews and their exact scope are recorded under `process/review-logs/2026-11-01-ownership-delivery/`; no cross-model/fresh-context review is implied. The separately approved 2026-11-02 runs cover actual `recover-a`/`recover-b` tag restoration and their ownership refusals (`process/review-logs/2026-11-02-azure-paid-next/final-review.json`). They do not cover every HTTP/power path, template create-with-kept-disk, fenced attach/delete or real eviction ingestion. Default live-write flags remain unchanged; each further paid run needs its own approval. Deploy assumes decision D2 = SINGLE CUTOVER (one `api` container; several replicas would re-open it).
  - **Create operation evidence is implemented under PRD-P2-003 (2026-11-02):** every distinct create, attach and owned compensation write records its unknown intent before dispatch, nonsecret accepted receipt before awaiting the returned poller, and firsthand completion. Recovery uses scoped, redirect-refusing GETs; it never resends a write. Every operation must be terminal before a later identity-bound resource read can settle absence. Late receipts remain bound to the original reservation through reaping/handover; duplicate facts cannot reopen closed history. Unknown send windows and unreadable endpoints remain unresolved. Local tests and release evidence: `process/review-logs/2026-11-02-create-operation-evidence/README.md`. Real Azure regional-read permissions and accepted-write crash/restart acceptance remain PRD-P2-005; optional read actions are excluded from automatic grants.
  - **The audited operator action "Mark as checked in Azure" for an unresolved create attempt IS routed since T8 (2026-10-28):** `POST mt/vms/attempts/:requestId/checked` (org-admin) closes the `reaped-unresolved` record by compare-and-set with one deterministic audit row; nothing in Azure changes (`packages/api/src/org/mt-box-templates/create-attempts.service.ts`, kept tests in `packages/api/test/box-templates-adversarial.e2e-spec.ts`). What remains unbuilt here is the exit from a `landed-incomplete` attempt (plan row `landed-incomplete-exit`, owner decision).
  - **Unknown-write settlement and cross-instance observations (2026-11-01):** `OwnershipSettlementService` checks up to25 due records per active org each minute, with a round-robin cursor so unreadable records do not starve later ones. It uses current org/account/subscription/RG/resource/recorded-instance binding and read-only Azure observations; it never acquires an attempt, resumes a poller or resends a write. The original operation identity survives a delayed read, Mongo server quiet time remains authoritative, and settlement plus notification commit atomically. Read failures remain unresolved and count as failed; lease/quiet deferrals count as blocked. Shutdown drains admitted reads and refuses a late settlement. Worker quarantine mark/clear also require a per-row observation token claimed before listing, even for a newer no-change observation; marker episode versions remain separate. A newer failed pass conservatively suppresses the older observation until the next successful pass. Targeted proof uses independent AppModules/Mongo clients and reconstructed applications with controlled Azure ports, not OS-process kills or real Azure acceptance.

---

## 10. Diagram (multi-tenant + provider-seam shape; in-process today)

```
                         ┌──────────────── Caddy edge (TLS · CSP/HSTS · /api→api, /→web) ─────────────────┐
   [ Web / UI ]──HTTPS──▶│  (TARGET: edge rate-limit + edge authn + WS/SSE push)                          │
   (polling today)       └──────────────────────────────────┬──────────────────────────────────────────┘
                                                             ▼
                                        ┌──────────── NestJS app (modular monolith) ───────────┐
   session req ─▶ SessionAuthGuard ─▶ OrgContextGuard ─▶ OrgRolesGuard ─▶ [ org/mt-* contexts ]│
                                        │  re-resolves OrgContext (active org · role · subtree) │
   session-LESS req (webhook/connector/agent)                                                   │
        │  resolve kid in GLOBAL registry (event_sources/activator_keys/agent_keys/             │
        │  onboarding_binds) ─▶ REBIND claims to the row ─▶ revocation/active checks ──────┐     │
        ▼                                                                                  ▼     │
   ┌── tenant data: OrgStore.for(orgId) ──────────────────────────────────────────────────────┐│
   │  PHYSICAL per-org collections  o_<orgId>_{accounts,vms,audit,cost,budget,settings,...}    ││
   │  + box_templates · kept_disk_holds · create_tombstones · region_refusals                  ││
   │  GLOBAL registry (not per-org): vm_claims = ownership, one record per VM                  ││
   │  mt-vms · mt-reconcile(worker) · mt-cost/budget/finance · mt-governance · mt-events(M5)   ││
   │  mt-activator(M6) · mt-idle(M9) · mt-agent(M9.1) · mt-onboarding(M7) · mt-domains(M8)     ││
   │  mt-access(M10) · mt-observability(M11) · mt-audit/metrics/members/settings/billing/feed  ││
   │  mt-box-templates (templates · holds · create journal) · org/ownership (in mt-governance) ││
   └──────────────────────────────────┬───────────────────────────────────────────────────────┘│
                                       ▼   (east-west TODAY = in-process calls; broker = TARGET)  │
                      ┌──── PROVIDER SEAM (provider-seam.ts, per-context factory) ───────┐        │
                      │  PowerControlV1+InventoryV1 · CostReaderV1 · IdentityModelV1 ·    │        │
                      │  ProviderEventAdapter   (worker gets WorkerPowerPort: NO         │        │
                      │  casOverrideTag ⇒ read-only-on-intent enforced by tsc)           │        │
                      └────────┬───────────────┬───────────────────┬─────────────────────┘        │
                               ▼               ▼                   ▼                               │
                        [ Azure adapter ] [ AWS adapter ]   [ GCP adapter ]                        │
                        live-capable      mocked            mocked                                 │
                        (GATE-D live)     (GATE-D live)     (GATE-D live)                           │
                                        └───── customers' OWN cloud accounts (app traffic ─────────┘
                                              never transits the vendor) ───────────────────────────
```

### Ownership acceptance repairs (2026-11-02, OWN-P1-001)

Named adopt/readopt replay is additive: unnamed responses remain void/SafeVm; optional operationId returns a small shared receipt. Exact org/resource/account/request/mirror binding is checked before provider/credential work; unknown names cannot create operations and named acquisition is pinned across races. Failed receipts survive all prior-shape restorations in a bounded org/resource archive in the same fenced transaction. Restoring a different prior owner never assigns it the executing organization's receipt. New acquisitions discard another owner's receipt window.

Completion checks both wall and monotonic elapsed budget captured before acquisition; Mongo separately requires server time before maxAgeAt on terminal/delete compensation. Ordinary background settlement steps remain permitted after holder expiry. Ambiguity scans check deadlines after awaited work and pass shrinking server query budgets through org paging/counts.

The standalone offline rollback command uses the normal per-account credential/read path without booting application writers. See `design/OWNERSHIP-ROLLBACK-RUNBOOK.md` for stopped deployment inventory, fresh identity evidence, transactional unresolved archive/audit/conversion, final legacy verification and operator-only old startup. Isolated exercises do not establish actual Azure acceptance or production rollback.

An unfinished operation also pins its original account on unnamed retries: the runner refuses mismatches before SETTLE/legacy reads, and the repository checks the same acceptance snapshot and includes account/recorded Azure scope in takeover CAS. Resumed handles retain stored Azure identity when retry hints omit it. These guards do not replace the release/recovery paths' actual fresh-instance proofs or invent an instance comparison in generic boolean observation callbacks. Named readopt/release re-resolve the exact receipt after a peer completes between the first lookup and mirror lookup.

Platform override requires its original renewal observation plus Mongo server-side stale eligibility in the ledger-write filter, before audit. Normal settlement steps do not inherit this guard. Existing account health is rechecked and write-fenced in that same transaction; recovery aborts ledger/audit together. Stored health remains evidence, not provider-current truth. Product account IDs are not reused; this check does not claim to serialize arbitrary operator reinsertion of a deleted ID.

Every takeover resumes accepted pollers and then performs a fresh parent read before returning its handle. Read failure ends/stops the new attempt and leaves its durable operation for retry. The observation is ephemeral and does not redefine kind/target. Resumed repair or already-verified/children/recorded adoption requires current parent ownership before billing, child writes, success audit or terminal continuation; accepted/unmanaged/recovery branches retain their existing conditional proofs. Release reads current availability on takeover but does not resend an already-verified removal or rewrite its historical outcome.
