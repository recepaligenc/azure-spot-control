# Domain model — IdleZero

The shared vocabulary and concept inventory for this product. **This file is a
checklist, not prose to skim.** Before building or extending a feature, find the
relevant section and confirm every listed concept is either handled or
*explicitly* deferred (with a note). This is the corrective for past gaps where a
feature was "done + tested" yet silently ignored a core domain concept
(e.g. cost showed compute only, while idle disks kept billing).

Status legend: ✅ handled · ⚠️ partial · ❌ absent (deferred) — keep it current.

---

## 1. VM power & lifecycle states
A managed VM moves through these. The reconciler converges *power*; it never
provisions or destroys.

| State | Meaning | Billing | Modelled? |
|---|---|---|---|
| `running` | VM allocated and on | compute + disk + IP | ✅ |
| `deallocated` / `stopped` | scaled to zero | **disk + IP only (NOT free)** | ⚠️ power yes, disk/IP cost ❌ |
| `evicted` | Azure preempted the spot VM → deallocated **involuntarily** | disk + IP | ❌ (see §4) |
| `recovering` | worker re-starting after eviction/capacity | — | ❌ |
| `capacity-blocked` | spot start kept failing; stays down, manual retry | disk + IP | ✅ flag, ⚠️ no escalation |
| `creating` | a create in flight: a pending `vms` row (`azureId: pending:<id>`, power state `creating`, or `create-timeout` after the budget) | whatever Azure has already created bills (a failed create can leave billable parts, which is why it is journaled) | ⚠️ **journaled per attempt when the request carries a `requestId`** (BUILT 2026-10-28, review owed): the attempt has its own status machine — pending · timed-out · compensation-unresolved · landed-incomplete · succeeded · deleted · reaped-unresolved · failed-safely (`design/BOX-TEMPLATES-DESIGN.md` §5; vocabulary in §13 below). An id-less create keeps only the pending row, as before |
| `deleting` | a box delete in flight | what has not yet been removed keeps billing | ✅ journaled since LIFE-1 (`vm_operations`: running · completed · partial-failed · failed · unknown); since 2026-10-28 a delete may carry a **template receipt** (bound to that box AND machine) and **identity-bound data-disk ids** (the keep/delete choice applies only to the disks the dialog showed) |
| `resizing` | lifecycle op | varies | ❌ not a modeled state (the resize operation exists; no state or journal records "resizing") |

**Rule:** any state a VM can be in must be (a) representable, (b) visible in the
UI, (c) distinct in the audit log when transitions matter. `evicted` vs a
user-`stop` is the canonical example — they look identical at the power layer but
mean opposite things to an operator.

## 2. Intent (desired state)
Source of truth = Azure VM **tags**. Resolution order (`effectiveDesired`):
active manual override → enabled schedule window → default `stopped` (scale-to-zero).
- ✅ override (with optional expiry → next scheduled open), schedule, default.
- A box created or woken with a schedule keeps its run override until the first scheduled close at least 30 minutes later (owner FIRSTRUN=MIN-30-MIN, 2026-10-27); a manual Start stays sticky.
- ⚠️ Schedule is single-window, no per-day times, no holidays, rejects overnight.
- ⚠️ Sticky override (`manualOverrideUntil` empty = forever) is an easy cost footgun — needs a budget/idle backstop (§3, §4).
- The reconciler is **read-only on intent** — it never writes intent tags. Do not add intent writes to the worker.
- An **ownership operation** (adopt · repair · release · re-adopt, §13) is NOT an intent write: it changes who owns a VM (the `managedBy` / `spotOrg` ownership tags and the `vm_claims` record), never the override or schedule tags, and the generic intent seams refuse ownership keys (`assertNoOwnershipKeys`). The worker's invariant is unchanged — the only registry write it makes is an **observation generation** (`lastObservedAt`, or an `unclaimed` fence when it first mirrors a VM, §6).

## 3. Cost — components checklist
**Any feature that shows a cost number MUST account for every component below, or
prominently disclose which it omits.** A deallocated VM is NOT free.

| Component | Source | Billed while deallocated? | Handled? |
|---|---|---|---|
| Compute (vCPU) | Retail Prices, `serviceName='Virtual Machines'` | no | ✅ |
| **Managed disk** (OS + data) | Retail Prices, `serviceName='Storage'`, by disk SKU/size tier | **YES — often the majority of an idle box's bill** | ✅ **row corrected 2026-08-29 against code** — `MtCostService.syncStorage` mirrors the SKU/size and `per-vm-hourly-projection.ts:109-110` prices OS + data disks into the idle $/hr. An unpriceable disk makes the figure **partial**, never $0. Caveat: `dataDiskSku` is ONE representative tier, so a VM whose data disks span tiers is under-priced — `dataDiskMixedSku` now discloses exactly that (it was read by the billing marker and written by nothing until 2026-08-29) |
| **Public IP** (static) | Retail Prices, `serviceName='Virtual Network'`/IP | **YES** | ✅ **row corrected 2026-08-29 against code** — `per-vm-hourly-projection.ts:112-123` adds the IP's hourly rate when `hasStaticIp === true`; `null` (presence unknown) makes the figure **partial**, and only a confirmed `false` contributes a genuine $0. The old "dead field removed / deferred" note was stale |
| Network egress | Cost Management only | n/a (usage) | ⚠️ in billed actuals only |
| Snapshots / backup | Cost Management | yes | ❌ |

- **Live estimate** = Retail Prices × running-hours. The FLEET-level estimate is still `basis:'compute'` only and says so; the **per-VM idle projection** now includes disk + public IP (rows above), and reports `null` rather than a low number whenever any idle component is unknown. **Network egress and snapshots remain unmeasured in every estimate** — any total built on these fields is compute + disk + public IP, and must say so.
- **Billed actuals** = Cost Management (whole-subscription, so it *does* include disk/IP/egress), lags ~2d, needs "Cost Management Reader" RBAC. Degrades to `forbidden`/`unavailable`.
- ✅ **Cost history / trend** = `CostSnapshot` rollups (6h writer, 90d retention) → `GET /cost/trend`, one point per UTC day. Recent days legitimately have **billed = `null`** (Cost Management lag) — rendered as a gap, never $0.
- ✅ **Budget / threshold / alert** = singleton monthly `Budget` (`scope:"all"`) + editable `thresholdPct`; `GET/PUT /budget`, admin/finops (`RolesGuard`). Spend = billed MTD; falls back to the **compute estimate** (disclosed) when billed is unavailable, and **refuses a confident over/under verdict** when the basis is an undercount or the currency differs (`comparable=false`). Budget month resets **00:00 UTC**.
- ✅ **Account financial overview** = per-account REAL spend (`GET /finance/accounts`, admin/finops/auditor): the **whole-subscription** MTD (`CostManagementService.subscriptionTotal`, *unfiltered* — all services, all-in) shown next to **our managed slice** (`managedBy` filter), plus each account's **access/RBAC health** (Cost-Management-Reader missing → `forbidden`; sign-in failed / expired SP secret → `unavailable`). A **VM-less account still shows real spend**. Totals **grouped per currency, never cross-summed**. Cache is **tenant-scoped** (two accounts can share a subscriptionId). Strictly read-only — only VM create/start spends money.
- ◑ **FinOps depth — MOST of the R1.6 "bucket-B" list is BUILT on the multi-tenant model** (2026-07-01 code
  reconciliation; the ⏳ label was stale): ✅ **per-account/project/tag budgets** (`mt-budget` `setProject`/`setTagBudget`,
  comparable-only verdict) · ✅ **anomaly/spike detection** (`mt-cost.service` `trend()` → `detectAnomalies` + per-day
  `anomaly` flag + `anomalyNote`) · ✅ **schedule-aware forecast** (`cost-forecast.ts` `scheduleAwareForecast`, duty-cycle
  weighted — NOT naive linear) · ✅ disk/IP $ estimation (`mt-cost` + `per-vm-hourly-projection`) · ✅ storage-sync.
  **Genuinely still deferred:** multi-stage thresholds (today one `thresholdPct` → near/over) · an EXTERNAL **notify
  action** (email/webhook — in-app surfacing exists via `mt-alerts`; external delivery is a coming-soon integration) ·
  **budget history** per past month (the `monthKey` index is scaffolding) · **FX** (cross-currency disclosed+refused,
  not converted — needs an FX rate SOURCE, an owner/domain decision) · tax/credits basis of billed not yet stated.
- Currency: never sum mixed currencies → flag `partial`; budget never compares across currencies.

## 4. Spot semantics — the product's identity
Spot is the product's identity and its default. Since the owner's GATE-A decision of 2026-07-10 a user may
also CHOOSE an on-demand box explicitly (wave BEYOND-SPOT / C1) and existing non-spot VMs may be observed for
cost — but the system NEVER substitutes on-demand for spot on its own. **What is wired today is the MOCKED create
path only:** the live ARM create fails closed for an on-demand box (`mt-vms.service.ts`, the regular-VM ARM path is
unbuilt). Operations on an existing on-demand box work since 2026-09-09 (D10 = ISLET — the op re-gate checks the live
box against its record instead of refusing non-spot; finding `resolvelive-refuses-the-on-demand-boxes-c1-ships`,
closed, still listed here as open until 2026-09-19). Stating the choice without that clause would swap a false
categorical claim for an over-optimistic one — the same defect facing the other way. "No fallback" is the invariant; "never
on-demand" stopped being one. The concepts that define spot:

| Concept | Why it matters | Handled? |
|---|---|---|
| **Eviction** (preemption) | the defining event of a spot fleet; must be detected, audited (`evicted`/`recovered`), counted, and rate-visible per SKU/region | ❌ undetected — worker silently re-starts |
| **Eviction policy** = `Deallocate` | keep the disk so data persists across eviction | ✅ (provision script) |
| **max-price / bid ceiling** | governs eviction frequency vs cost; `-1` = up to on-demand | ❌ never read/shown/managed |
| **Capacity-blocked** | no spot capacity → stay down, manual retry, **never** on-demand fallback (settled design) | ✅ flag; ⚠️ retry not throttled, no escalation to other SKU/zone/region |
| Eviction rate / SKU advisability | data to choose a better SKU/region | ❌ |

**Failure taxonomy** — a start can fail for distinct reasons; do not collapse them:
`capacity` (spot, → capacity-blocked) · `quota` (vCPU family limit, → raise quota) ·
`eviction` (mid-run preemption) · `auth` (creds) · `network` · `not_found` ·
`region-not-accepting` (Microsoft does not accept new resources in that region for that SUBSCRIPTION — code
`RequestDisallowedByAzure` with the location-ineligible marker; → choose another region, or ask Azure support for
region access, Microsoft decides) · `policy-denied` (an Azure Policy refused this request; it says nothing about the
whole region). Neither of the last two is a permission problem.
- **Region eligibility is a subscription fact, not a capacity fact** (LIVE-F2, owner decision LIVE-F2-1 =
  `BOLGE=A1; KAPSAM=SUB`, 2026-10-23). Observed live: West Europe refused for the test subscription by Microsoft's
  system assignment `sys.blockwesteurope`, which neither the policy pre-check API nor the region lists reveal
  (`process/review-logs/2026-10-23-policy-precheck/`). The app LEARNS it: a live create refused with
  `region-not-accepting` records "Azure's latest recorded answer" per organization × subscription × region; the
  create screen shows a dated, advisory warning for that region (no capacity rating, never suggested, still
  selectable). It is never a gate. Plan: `process/review-logs/2026-10-23-policy-precheck/plan-v7.md`.
- ✅ **`quota` now distinguished from `capacity`** (`azure-error.ts` `classifyAzureError`, 8 unit tests):
  quota → an actionable "raise the vCPU/cores quota" message (operator must ACT), capacity →
  "wait/retry or another SKU/zone". Only `capacity` feeds the capacity-blocked counter; a quota
  failure is audited `power-failed:quota`, never mislabeled capacity.
- ✅ Quota-blocked UI state + flat backoff shipped (R6.4); a transient (network) or unclassified (`unknown`) start failure is now recorded as its own
  class and backs off like capacity instead of retrying every cycle (2026-10-27, PLAN `transient-start-backoff`, `unknown-start-error-backoff`).
  An asynchronously discovered start failure (Azure accepted the start, the box never came up) is recorded under the class
  already on record, else as `transient` — it only becomes capacity-blocked when a synchronous capacity error or an earlier
  capacity record names the cause (2026-10-27).

## 5. Accounts & credentials
- Sources: `sp` (service principal — client secret OR certificate) and `wif` (workload-identity federation,
  secretless). Per-account secrets live in **HashiCorp Vault, org+user-scoped** (not env, not the operator's host).
  The `cli` (host `az login`) source was **REMOVED** — the app never authenticates a tenant's account via the
  operator's ambient session; `azure-uami` (host managed identity) is default-OFF (vendor-SaaS), opt-in only for a
  self-hosted-on-customer-Azure deployment (§5.3). ✅
- ✅ **SP secret expiry — stored + PROACTIVELY surfaced (R3).** `secretExpiresAt` drives a pure
  `classifyMtAccountHealth` (`org/mt-accounts/mt-account-health.ts` — **re-measured 2026-09-19**; this named
  classifyAccountHealth in accounts/account-health.ts — deliberately written without backticks, so the citation gate keeps
  rejecting that path rather than being taught to accept it — the single-tenant pair the cut-over renamed and moved):
  typed status `ok·token-error·secret-expired·
  secret-expiring(≤30d)·unchecked`, returned per account on `GET /api/accounts` and badged + summarised
  in the Accounts UI ("N of M need attention"). `lastError` is echoed only after `safeAzureMessage`
  sanitising (no raw-error leak). Expiry compares an absolute instant (tz-independent).
- ⚠️ **Deferred (bucket-B):** no **SP-add UI** (the add form is CLI-only — an SP account + its
  `secretExpiresAt` can only be created via the `/accounts/sp` API or a seed today, so the expiry
  warning is currently only reachable that way); no **rotate-secret** action/endpoint. CLI-first tool
  ("no service principal required"), so SP write-side UI is the lower priority — but disclosed, not silent.
- 🆕 **A THIRD source is being built and it is NOT `sp` or `wif`: `shared-grant` (2026-09-08).** The customer
  deploys a template in their OWN portal; it creates our least-privilege role and assigns it to OUR automation
  service principal in THEIR tenant. We reach it with an app-only token minted from OUR OWN credential — never
  theirs (the owner answered `KORU` on 2026-08-30: the platform holds no customer administrator's token). The
  owner authorised the shape on 2026-09-08 (`KIMLIK=AYRI; SOZ=DESTEKLI; PAYLASIM:PAYLAŞIMLI; TERK=ELLE`).

  **Its failure modes differ from `sp`/`wif` in KIND, not degree — this is the part worth reading before building
  more.** The two sources above fail ONE ACCOUNT AT A TIME: a client secret expires and §5's
  `classifyAccountHealth` badges that account thirty days out. The automation credential is **one key for every
  customer**, so:

  | failure | `sp` / `wif` | `shared-grant` |
  |---|---|---|
  | credential expires | one account degrades, warned ≤30d ahead | **every connected customer stops at once**, and nothing warns per-account because the credential is not per-account |
  | credential leaks | one customer's cloud | our app impersonated in **every tenant where a grant survives** |
  | grant removed in the customer's portal | account marked `token-error` | the grant is SHARED — removing it stops every one of our workspaces attached to that subscription |
  | disconnect | removes our access | removes OUR RECORD ONLY. Under `PAYLAŞIMLI` another of our customers may still be attached, so advising role deletion can break them (`observeRoleDeletionDependents`) |

  **HANDLED so far:** the deterministic shared-grant name, the three-concept split (connection / grant / attempt),
  the atomic bind with a server-clock consumption, and the dependency observation that stops us advising a
  deletion that would break another customer. **DEFERRED and named rather than implied:** proactive expiry
  surfacing for the automation credential (the §5 promise for `sp` has no equivalent here yet), revoke/reconnect
  lifecycle, and the live verification that a customer's deployment really emits a qualifying write record.

  **HOW THE GRANT WOULD BE OBSERVED — AND THE ONE PIECE THAT IS NOT SETTLED (2026-09-08).** `KORU` says we never
  hold a customer administrator's token, so the observation has to be made by our OWN automation identity using a
  permission the customer already granted it. Three of the four coordinates are already reachable that way: the
  tenant and the scope are recorded on the attempt at consent, and our service principal's object id in that
  tenant comes from a **client-credentials token for that directory** — our own application authenticating as
  itself — whose `oid` claim IS that object id, by definition of the claim.

  *(This paragraph said Microsoft Graph's `servicePrincipals(appId=…)` self-lookup until 2026-09-10, when the id
  actually had to be obtained. Graph was rejected for two reasons: it is a SECOND host a customer's token could
  be sent to, past the single sanctioned sink this repository keeps for exactly that danger, and it widens what
  the consent screen asks for — to obtain a fact already reachable without either cost. The claim is read without
  verifying the token's signature, which is correct here and not a shortcut: signature verification answers "did
  the party I trust issue this?", a question about a token somebody ELSE handed us. This one was fetched by us,
  over TLS, from Microsoft, with our own secret. What `express-principal.ts` defends against is malformation —
  and above all a DELEGATED token, whose `oid` is the administrator, which it refuses outright.)*

  **The fourth is open, and I recorded the wrong answer here first.** Reading the assignment itself needs
  `Microsoft.Authorization/*/read`. That action exists in the permission model as the `introspect` capability, and
  the deny-list deliberately allows it (role-catalog.ts:38, owner-approved 2026-07-26) — but *allowed by the
  deny-list* is not *granted by the role*, and I had written the stronger thing. It is
  `coveredByRoleKey: null` (azure-permission-model.ts:169): supplied by a Reader role the customer may or may not
  have given us, never by the tier role we ask for. So today the automation identity cannot be assumed able to
  read the very assignment that grants it.

  That leaves a real product question, and it is the owner's rather than a build step: either the express role
  asks for `Microsoft.Authorization/*/read` — which widens what every customer is asked to grant — or the
  coordinates arrive another way. Everything built around the observation (the shared record, the identity
  computed from the coordinates, the completeness rule below) is independent of which answer wins.

  **AND A FAILED LOOK IS NOT AN EMPTY SUBSCRIPTION.** An observation can record that a grant is GONE, which stops
  new workspaces attaching to it. That makes a throttled read, a 403 or a timeout dangerous in a way a read
  normally is not: passing one through as "we looked and found nothing" would erase every customer's grant from
  our view at once. So an observation must declare itself COMPLETE before anything is written, an assignment we
  cannot parse makes the whole look incomplete rather than being skipped, and absence is decided by comparing what
  we saw against what we had recorded — never by a row's age. This is the same anti-collapse rule §4 already
  states for eviction versus capacity, applied to persistence rather than to a verdict.

  **WHAT THIS WAVE TOUCHED, and what it deliberately did NOT (domain gate, 2026-09-08).** It touches §5
  (accounts & credentials — the `shared-grant` source) and §6 (reconciliation safety — an observation may record
  that a grant is gone). **Failure modes it models as DISTINCT rather than collapsing:** a look that FAILED is
  not an empty subscription; a grant that is ABSENT is not a grant that is ambiguous; a stored record we cannot
  read is not a missing one; a connection that was REVOKED is not one that is missing; an attempt that EXPIRED is
  not one that was cancelled. Each of those pairs was a single outcome at some point in this work and each was
  split because the operator's next action differs.
  **It does NOT touch cost.** The standing disclosure of §3 is unchanged and is repeated rather than assumed:
  the figures cover **compute + disk + public IP**, and **network/egress is still not measured**. Nothing here
  reads, writes or estimates a billable component. It does not touch spot semantics either — eviction, max-price,
  capacity and quota are untouched by the grant path.

  **STILL OPEN and named rather than implied:** a paged read must not report itself complete after a truncated
  walk (the barrier above cannot detect that — it belongs to the reader), and a grant marked absent does not yet
  reach the connections already pointing at it, so the first sign for that customer would be an Azure call
  failing. Both are recorded findings, not discoveries waiting to happen.

  **COST is unaffected and that was measured, not assumed:** billed actuals already pass each account's `spotOrg`
  nonce into the query (`mt-cost.service.ts:588`), so two orgs in ONE subscription sum **disjoint** resource sets
  and neither double-counts nor absorbs the other's spend. Untagged resources in a shared subscription belong to
  no managed slice, which is correct — they are not ours. §3's standing disclosure is unchanged: the figures
  cover **compute + disk + public IP**, and **network/egress is still not measured**.

- Isolation gates (must never touch unmanaged VMs): `managedBy` tag with a value of ours (`spot-gatekeeper`; `idlezero` for connections with a generation-2 code; which set applies follows the connection for life, and a new connection gets the set named in `packages/contracts/src/connection-names.ts`) + optional `MANAGED_NAME_PREFIX`. ✅
  Under `PAYLAŞIMLI` this gained a second question the gate already answers: TWO MANAGED ORGS may now share one
  subscription. A VM carries ONE org nonce, `vmBelongsToOrgAccount` is applied on every rich op via `resolveLive`
  (fresh tag + DB row + resourceId, mismatch REFUSES rather than transfers), and adoption is decided by a DB
  unique claim taken before the tag write because the Tags API has no If-Match. Verified in code 2026-09-08.

## 6. Reconciliation & safety
- 60s loop + boot catch-up; per-VM fresh reads; `KeyedMutex` serialises tag writes; action cooldown (3 min). ✅
- ✅ Failed starts back off by failure class (`reconcile-shared/reconcile-backoff.ts`): capacity and transient (network/timeout/throttling, recorded since 2026-10-27) exponential 1m→30m; quota / price / sku a flat 30-minute poll. An accepted start no longer erases the prior failure: it stays on record as pending (`startAcceptedAt`) until the box is observed running (2026-10-27).
- ✅ **Tag drift is detected and audited** (this line said "drops out silently — no 'left management' audit event" until 2026-10-28): the worker quarantines a box that left the managed set and writes the audit rows `vm-left-management` (with the reason in plain words) and, when it returns, `unquarantined` (`org/mt-reconcile/mt-reconcile.service.ts` `detectQuarantine`; kept test `mt-reconcile.service.spec.ts`, `vm-left-management`). Recovery is the admin's **Re-adopt** (`POST /mt/vms/:id/re-adopt`) — an ownership operation that also handles the two shapes plain adoption refuses, `recover-a` and `recover-b` (§13). BUILT 2026-10-28, review owed.
- ✅ **The observation fence** (BUILT 2026-10-28, review owed): a worker observation older than the VM's registry record is rejected. `OwnershipRepo.fenceObservation` (`org/ownership/ownership.repo.ts`) creates a mirror row only in the same transaction as the `vm_claims` write, and only if the record's generation is still the one the worker read, the record is not in state `op` (a legacy `pending`/`adopting` counts as `op`), and a `released` tombstone is not newer than the read; otherwise it writes nothing (`refused`, or `raced` on a duplicate key) and the next pass reads again. An update to an existing row never recreates a row removed meanwhile (`updateByAzureId`). Kept tests: `org/ownership/ownership-worker-fence.spec.ts`, `test/ownership-worker.e2e-spec.ts`.
- ⚠️ **Worker liveness**: `/health` checks DB only; `lastRunOk` can stay true while the loop is wedged. No "is it ticking" assertion, no metrics.

## 7. AuthZ / multi-user
- ✅ Authn (password + session + CSRF). ✅ **RBAC ENFORCED** (R2): roles `admin·operator·finops·auditor`; global `RolesGuard` + `@Roles()`; DB-backed `SessionAuthGuard` re-loads the live role each request; mutating + sensitive-read routes gated (e.g. audit log = admin/auditor). ❌ Per-resource **ownership** (a user owns specific VMs) not modeled; ~~❌ the Azure-side least-privilege RBAC matrix~~ → ✅ **BUILT** (corrected 2026-07-26): `packages/contracts/src/azure-permission-model.ts` is the canonical per-capability action set (9 bundles with `scopeLevel` + `provableBy`) and `org/mt-onboarding/role-catalog.ts` derives the golden per-provider×tier role documents from it. This line said 'not documented' for weeks after the module landed. **GRANT-1 (2026-10-08):** the model now has 17 bundles (added `maintain`, `snapshots`, `bastion`, `catalog`, `safety-reads`, `provider-status`, `quota-request` for operations the code already performed); the Microsoft-sign-in (express) connection grants an explicit manifest of them (`packages/contracts/src/express-manifest.ts`) and registers `Microsoft.Compute`/`Microsoft.Network` with the approving administrator's token; a compiler-backed call inventory fails when the code calls Azure in a way no bundle declares.

## 8. Observability
- ✅ Global **activity-log viewer** (R5, `GET /api/audit`, oversight-gated). ⚠️ `/reconcile/status` (last-run + safe errors), `/health` (DB). ❌ No **metrics** (eviction/quota/capacity rate, reconcile latency, worker heartbeat/SLO), no **alerting**, no **Azure Activity Log** correlation/export.

## 9. Capability inventory vs the Azure domain (GATE A grounding — Phase 0)
> Enumerated from the **real Azure spot dev-box domain** (not this tool's code), second-model-verified
> (gpt-5.5, 2026-06-23). The earlier doc was retro-grounded from the implementation, so it inherited the
> implementation's scope — this surfaces what the *domain* offers that the tool does not. **GAP ≠ bug:**
> many gaps are **product-scope decisions** (flagged 🚦), which is why GATE A is a human sign-off.

| Area | Handled | Notable GAPs (domain offers, tool lacks) |
|---|---|---|
| **Fleet/scope/ownership** | account reg (CLI/SP), `managedBy` isolation, name prefix | multi-subscription/RG fleet model · attached-resource (disk/NIC/IP/NSG) inventory · ~~adopt/release existing spot VMs~~ ✅ BUILT, review owed (`POST /mt/governance/adopt`, `POST /mt/vms/:id/release`; kept test `test/ownership-operations.e2e-spec.ts`; §13) · tag-governance + 50-tag/value-limit handling · ~~quarantine when `managedBy` removed~~ ✅ BUILT, review owed (worker `detectQuarantine` + audit `vm-left-management`; `POST /mt/vms/:id/re-adopt` incl. `recover-a` / `recover-b`; kept tests `mt-reconcile.service.spec.ts`, `test/tagdrift-recovery.e2e-spec.ts`) |
| **VM lifecycle** | start/deallocate convergence | 🚦 **create/provision** · 🚦 **resize/SKU change** (disruptive: restart/deallocate) · delete/retire (+ disk/IP cleanup choice) · redeploy/repair/reimage · run-command/extensions · clone from snapshot/image |
| **Intent/schedule/idle** | tags-as-intent, manual override, single schedule, default-stopped | timezone/DST-safe + per-day + **holiday** schedules · schedule preview/explain · **idle auto-detect** (VM metrics) · override expiry/budget guardrails · Azure-native auto-shutdown conflict |
| **Spot/capacity/quota/eviction** | spot by default (on-demand is an explicit user choice since GATE-A 2026-07-10; no automatic fallback), eviction-policy Deallocate, capacity-blocked, **quota≠capacity (R6.4)**, eviction detect/recover | 🚦 **max-price read/show/change** (change needs deallocate) · **spot placement-score** + SKU/zone/region advisability · price/eviction-rate history · **quota read + request flow** · in-guest Scheduled-Events `Preempt` (30s) |
| **Networking/access** | — (public IP cost flagged as missing) | 🚦 NIC/VNet/subnet + **public IP attach/detach (static/dynamic)** · **NSG/source-IP** governance · **Bastion/JIT** access · SSH/RDP endpoint display · DNS/private-endpoint |
| **Disk/data/snapshot** | discloses disks bill while deallocated; R1.5 disk/IP cost (core) | 🚦 **backup/snapshot/restore** (stateful vs disposable?) · data-disk add/remove/resize · disk-tier change (2×/day limit) · **orphan-disk cleanup on delete** · encryption/CMK status · ephemeral-OS flag |
| **Cost/budgets/FinOps** | compute+disk/IP estimate (R1.5), billed actuals, trend, single budget, per-account overview, mixed-currency refusal | per-resource cost · **per-project/user/tag budgets** · schedule-aware forecast · anomaly detection · cost **export** (SIEM/FinOps) · budget-triggered actions · reservations/savings = **informational only** — true for spot, and now an OPEN question for the on-demand boxes GATE-A admitted: a reserved instance CAN apply to those, so "irrelevant" is no longer a settled answer (raised 2026-09-08 with the F11 sweep; not yet an owner decision) |
| **Accounts/credentials/RBAC** | CLI+SP, encrypted secret, proactive expiry, SP-add UI (R3.2) | **per-capability Azure RBAC matrix** + least-privilege custom role + assignment checker · SP **cert/federated** creds · Graph-backed secret-expiry discovery · ✅ SP **rotate-secret/cert** — shipped 2026-07-02 as the multi-tenant FIX flow (`PATCH /mt/accounts/:id`, honest health reset → re-verify) |
| **Reconcile/safety/governance** | 60s loop, boot catch-up, fresh reads, mutex, cooldown, read-only intent | **failure-class backoff** · dry-run/explain · **drift diff** (intent↔model↔Azure) · gates for billable/irreversible mutations · **Azure locks/Policy** awareness · multi-worker leader/heartbeat · external-mutation detect (Activity Log) |
| **Observability/audit** | global audit viewer (R5), reconcile status, /health | eviction/quota/capacity **metrics** · reconcile **SLO/heartbeat** · **alerting** · Azure **Activity Log** correlation/export · per-VM timeline |

> **Amended 2026-09-19 — the "Handled" column above is the 2026-06-23 snapshot, and it is now stale in the tool's favour.** Since then the API has gained, behind mocked Azure: create/provision (live gated), delete/retire, resize, redeploy/reimage, run-command, clone, snapshot create/restore/delete, data-disk grow/attach/detach/tier, public IP attach/detach, NSG source, Bastion, max-price write, quota-increase request, and per-project and per-tag budgets (`org/mt-budget/mt-budget.controller.ts`). **Corrected again 2026-09-19 (later the same day):** the sentence here read "Only create, delete, power and schedule are reachable from a screen; the rest are API-only until worklist `vm-ops-ui`" — that worklist item LANDED. The box detail's **Manage** menu now reaches every operation the controller serves (GATE-B1 concept B, `design/gate-b1/vm-operations/`), with delete kept in its own admin-only card; finding `vm-ops-built-in-api-unreachable-from-ui` is closed. Leaving the old sentence would have understated the tool in exactly the way the amendment above corrects it overstating it. This file is the domain inventory, not the build status — for what is built and verified, STATUS.md is the authority.

**✅ GATE-A SCOPE — DECIDED by the operator (2026-06-23), so the 🚦 gaps above are CONFIRMED IN-SCOPE:**
1. **Lifecycle = FULL** — create/provision + **resize/SKU-change** + delete/retire + redeploy/repair are all in scope (each is billable/irreversible → ⛔ gated mutations, owner sign-off; logic+UI+mocked-tests buildable now).
2. **Networking = MANAGE** — public IP attach/detach, NSG/source-IP rules, Bastion/JIT access in scope (needs a separate Network-Contributor RBAC track; mutations ⛔ gated).
3. **Disk/state = STATEFUL** — snapshot/backup/restore + data-disk management + retain-on-delete choices in scope (not disposable).
4. **FinOps = DEEP** — per-project/user/tag budgets + schedule-aware forecast + anomaly detection + cost export in scope (beyond today's single budget).
5. **Quota** — beyond R6.4's quota-blocked state, a quota-request + placement-score/SKU-region advisory flow is in scope.

> **Consequence (§1.8 honesty):** the tool today implements a SMALL fraction of this agreed surface. Every
> in-scope GAP above is a real **bucket-C** item (domain-required, not built) → see PLAN.md. The billable/
> irreversible Azure mutations (create/resize/delete VM, IP/NSG, snapshot/restore) are ⛔ **owner-gated** and
> **un-verifiable here (no `az`)** — build logic + mocked tests, sign off the live run.

*Settled (NOT open): no on-demand FALLBACK · capacity-blocked ⇒ stays down + manual retry (so NO
auto-failover/recreate) · worker read-only on intent. **Amended 2026-09-08
(F11):** this line read "spot-only" as a settled invariant until today, two months after the owner's GATE-A
decision reversed it. On-demand is now a deliberate user choice; only the automatic substitution is forbidden.
"reservations/savings irrelevant" was struck from this list in the same pass and moved to the OPEN column of
the capability table above: it was settled only because every box was spot, and that premise is precisely what
GATE-A removed. Leaving it here while the table twelve lines up called it open would have been this same
finding, reproduced inside its own correction.*

---

### How to use this file
When you touch an area, open its section and for each ⚠️/❌ either fix it or
restate the deferral in your CLAUDE.md compliance checklist. When you add a
concept, update the relevant table. The domain-completeness gate in
`CLAUDE.md` makes consulting this file mandatory for cost/spot/credential/schedule
features.

---

## 10. SaaS re-grounding (2026-06-27) — multi-cloud, customer-account data plane
> **GATE-A re-opened (§8.1).** A design conversation surfaced a product shift beyond §9's single-tenant Azure
> tool: a **multi-cloud SaaS that manages customers' OWN cloud accounts (Azure/AWS/GCP)** where **customer
> application traffic never transits the vendor.** This adds whole new concept families absent above. Full
> design: [`design/MULTI-CLOUD-DATAPLANE-DESIGN.md`](../design/MULTI-CLOUD-DATAPLANE-DESIGN.md) (data plane,
> wake/idle, eviction, onboarding, domains) + [`design/MULTI-TENANT-DESIGN.md`](../design/MULTI-TENANT-DESIGN.md)
> (org isolation + Mongo). Work plan: [`PLAN-SAAS.md`](../PLAN-SAAS.md). All ❌ below = **bucket-C, GATE-A,
> unbuilt** — needs owner scope sign-off before build.
>
> **GATE-A items 1–3 SIGNED by the owner on 2026-09-19** (decision D6 = `SIGN-1-3`, lifecycle `ownerDecisions`):
> (1) the product is a SaaS that manages customers' OWN cloud accounts; (2) Azure first, AWS/GCP later behind the one
> provider seam; (3) new boxes are public by default, private is an option. **Item 4 is still open** — see D6b: it asks
> whether `MULTI-TENANT-DESIGN.md §10.1` ("the control plane has no Azure identity of its own; WIF or certificate
> only") is replaced by what was decided since (a separate automation identity for express connect, `KIMLIK=AYRI`,
> 2026-09-08; Service Principal secret accounts; managed identity gated behind `AZURE_ALLOW_UAMI`).

| Concept (new) | Meaning / why it matters | Modelled? |
|---|---|---|
| **Control/data-plane split** | vendor sees only metadata+commands; app traffic stays in the customer account | ❌ |
| **Tenancy = org hierarchy** | per-org isolation, multi-account, per-membership roles (see MULTI-TENANT-DESIGN) | ✅ **BUILT** (`org/*` closure+store+scoped repos+mt-* · `mongo/*` per-org · `billing/*` Stripe) |
| **Provider abstraction** | Azure/AWS/GCP behind narrow seams (PowerControl/EventSource/CostReader/…) | ✅ seam BUILT — `packages/api/src/providers/provider-seam.ts` with Azure, AWS and GCP adapters (`providers/azure`, `providers/aws`, `providers/gcp`); AWS/GCP are MOCKED (no live call). *This row said "no seam" until 2026-09-19, long after the seam existed.* |
| **Lifecycle event ingestion** | agentless push (Event Grid/EventBridge/Pub-Sub) → classify evicted≠user-stop | ✅ BUILT (see §12) — the reconciler's inference (`trackEviction`) is now the FALLBACK, not the only path. This row said "no external event pipeline" long after one existed and was confirmed against real Azure deliveries; corrected 2026-08-31. **Delivery is now EVENTUAL, not one-shot (F03, 2026-09-08):** until then a record was processed only on the delivery that won the dedupe claim, so one transient ARM failure parked the event permanently while every redelivery answered `deduped` — a success answer. Measured: five deliveries of one genuine eviction gave 1 accepted + 4 deduped, ARM reads 1, **applied 0**. `MtEventDrainService` is the backstop the design had specified and nobody had written. What is still NOT built is the operator-visible side: eviction/quota metrics and alerting remain ❌ below, and nothing yet surfaces the drain worker's own progress |

### Azure event ingestion — what Azure ACTUALLY publishes (measured 2026-08-08, not assumed)

Queried from Azure's own topic-type registry (`az eventgrid topic-type list`), not from docs or from our code:

* **There is NO `Microsoft.Compute` system topic**, and therefore **no `Microsoft.Compute/virtualMachines/preempted`
  event type**. Any design or test that assumes one is wrong.
* **TWO different topic types must BOTH be subscribed**, because each answers only half the question:

  | Topic type | Event types | Answers |
  |---|---|---|
  | `Microsoft.Resources.Subscriptions` (or `…ResourceGroups`) | `Resource{Write,Delete,Action}{Success,Failure,Cancel}` — 9 generic types | **WHAT happened** — the VM operation is in `data.operationName` (e.g. `Microsoft.Compute/virtualMachines/deallocate/action`) |
  | `Microsoft.ResourceNotifications.HealthResources` | `AvailabilityStatusChanged`, `ResourceAnnotated` | **WHY** — the availability/health reason, the only preemption evidence available |

  A setup wired to only the first can never distinguish an eviction from an ordinary stop: it sees the deallocate and
  never learns the cause, so `evicted` cannot be reached and everything lands as `unknown-platform-deallocate`.
* **The two envelopes have DIFFERENT shapes.** In the health envelope `subject` is
  `<vm-id>/providers/Microsoft.ResourceHealth/availabilityStatuses/current` — *not* the machine; the VM is at
  `data.resourceInfo.properties.targetResourceId`. The adapter reads both (`azure-event-adapter.ts`).
* **STILL UNVERIFIED (§1.2):** which exact reason STRING Azure emits for a spot preemption. That needs a real evicted
  VM (owner-gated spend). Until observed, an unmatched reason yields `unknown-platform-deallocate` — recorded, never
  a false `evicted`.
| **Eviction pre-warning** | agentless: AWS ~2min · Azure preview · GCP none → in-VM agent needed for the rest | ⚠️ in-VM `evict-watch` exists; not propagated to control plane |
| **Wake-on-request activator** | always-in-path HA proxy in customer account; host-routing; interstitial; dedupe | ❌ |
| **Idle detection (workload-aware)** | dev box / serving / k8s have distinct idle/health/eviction rules; fact-layer, not intent-tag | ⚠️ **Re-measured 2026-09-19** — this cited vms.service.ts:611 (deleted with the single-tenant duplicates) and reconcile/idle-policy.ts (moved) — both named without backticks so the citation gate stays strict about them. Today: the workload-aware fact layer is BUILT and reachable — pure kernel `org/mt-idle/idle-decision.ts` ("this module decides; it never acts") over `reconcile-shared/idle-policy.ts`, fed by the in-VM agent's `POST idle-report` (`mt-agent/mt-agent.controller.ts`), with status/policy/keep-awake on the box detail screen. The **Azure-metrics ("coarse") path is NOT wired**: `azure/azure-metrics.service.ts` `getCpuIdle` has no consumer beyond DI registration, so `allowCoarse` never receives a signal. auto-stop still ⛔ — nothing consumes the verdict to change power |
| **In-VM agent (opt-in)** | eviction autosave + idle reporter + workload-health; mTLS/signed, advisory | ⚠️ eviction-only watcher exists |
| **Multi-domain + DNS/TLS** | tenant→domains→boxes; ownership verify; wildcard cert; day-2 incremental | ❌ |
| **Per-cloud onboarding/identity** | two-tier (install=customer admin / runtime=secret-less least-priv); connector appliance | ⚠️ Azure cred (WIF/cert/secret + factory) exists; AWS/GCP + connector ❌ |
| **Access modes** | public (default, keep public IP — owner 2026-06-27) vs private (Bastion/IAP/PrivateLink) | ❌ |
| **Per-tenant observability/billing** | per-org metrics/SLO, billing attribution, drift, quota awareness | ✅ billing (`billing/*`) + per-org cost/budget BUILT; ⚠️ per-tenant metrics/SLO/drift partial |

**Settled in this re-grounding:** keep per-VM public IPs (public mode default, owner 2026-06-27) · activator =
always-in-path HA proxy (not LB route-flip, codex) · customer app traffic never transits vendor · idle is a
measured fact (reconciler stays read-only on intent).

## 11. Cut-over Phase-0 grounding (2026-06-28) — the 3 remaining mock-only screens → GATE A
> **Why this section (skill-new-feature · SaaS-only cut-over · Wave 2).** After Wave 1 (FinOps wiring fixed,
> 14→16 screens real-wired), exactly **3 SaaS screens remain mock-only: Connector health · Domains · Platform
> console.** They are NOT wiring bugs — each needs a **new backend capability** whose ground truth is **un-built
> infrastructure**, so per §4.0/§8 Phase-0 I enumerate the *knowable* capability inventory (from the codex-reviewed
> design docs) and flag the genuine **repo-external unknowns** as GATE-A questions. **No mock→real build on these
> 3 starts until the owner answers the GATE-A questions** (build-now-vs-defer + the real-infra design choices).
> Autonomy cannot invent these domain facts (§1.7): the infra doesn't exist in the repo, so the scope is the
> owner's to set. The other cut-over steps (default-flip, legacy-retire, Prisma-drop) are owner/GATE-D and unchanged.

> **Refined 2026-06-28 after codex round-1 (trail below §11.5).** Each screen splits into a **thin REAL slice
> buildable now from existing repo data** (safe, autonomous) and a **deferred remainder** (needs un-built infra OR is
> a gated/mutating/threat-model-heavy surface). So GATE A is NOT "build all-or-nothing" — it is a **slice/timing**
> decision per screen.
>
> **✅ GATE-A DECIDED — owner, 2026-06-28 (RECORDED, §8.1):** **all 3 thin slices DEFERRED by explicit owner choice.**
> Connector → defer whole screen (mock-only until the data-plane infra). Domains → defer until the activator exists
> (avoid a half-wired screen). Platform → defer whole screen (until the full host-ops workflow is scheduled as a
> security-reviewed wave). The thin slices were buildable+safe; the owner scoped them out for now. **⇒ The 3 screens
> remain 🔴 mock-only by RECORDED owner decision — NOT a defect/gap.** (Captured via AskUserQuestion; mirrored in
> `process/lifecycle.json` `gateA.outcome`.)

### 11.1 Connector & agent health  (mock: `SaasConnector.tsx` → `/mt/connector` 🔴)
- **JTBD:** "is wake / power / events trustworthy right now?" — a read-only trust panel for the customer's data plane.
- **Full capability surface (KNOWABLE, MULTI-CLOUD-DATAPLANE-DESIGN §2):** status of (a) **connector** (version +
  customer-scheduled upgrade), (b) **activator** (replicasUp/Total, always-in-path wake proxy), (c) **in-VM agent**
  (reporting/total, ADVISORY — a missing heartbeat never auto-stops, fail-open), (d) **event pipeline** (last-event age,
  lag/down), (e) **granted-role validity**.
- **THIN REAL SLICE (buildable now):** **credential/account + reconcile-worker health ONLY** — the org reconcile
  worker's last-run/stalled state + per-account token/secret expiry (`mt-finance` already reads `secretExpired`).
  *Caveat (codex):* secret-expiry is **credential-material** health, NOT proof of least-privilege role correctness or
  cross-cloud revocation — label it "credential/account health", not "granted-role validity".
- **DEFERRED (repo-external / un-built):** connector appliance · activator replicas · in-VM agent heartbeats · event-lag
  · true role-validity — no real source until the **data-plane infra** is built (DOMAIN §10 = ❌). A full `/mt/connector`
  would have to fabricate these (forbidden, §4.0).

### 11.2 Domains  (mock: `SaasDomains.tsx` → `/mt/domains` 🔴)
- **JTBD:** map custom domains to boxes (`<sub>.<domain>`) with verified ownership + working TLS, day-2 (no re-install).
- **Full capability surface (KNOWABLE, MULTI-CLOUD-DATAPLANE-DESIGN §7 — completed per codex):** **TXT ownership
  challenge** (nonce/tenant-bound, time-limited, re-checked for takeover/drift) · **wildcard DNS** `*.<domain>`→activator
  (CNAME) · **wildcard TLS** via ACME **DNS-01** (or cloud-managed); **DNS-API credential custody** is a real concern
  (scope/delegate) · **routing**: connector reconciles the activator routing table (config, **no redeploy**) · **one
  activator serves many domains via SNI + host routing** · **box→hostname mapping** in the registry · bindings: a
  verified domain binds to **one tenant** AND **one cloud account/activator** · **TLS key + routing live on the
  customer's activator — the vendor NEVER holds keys** · gotchas: **apex can't CNAME** (needs ALIAS/A), wildcard covers
  **one label only**, **cert rate-limits + auto-renewal**.
- **THIN REAL SLICE (buildable now, codex):** the **domain registry + TXT ownership verification** (model: domain ↔
  tenant ↔ account binding, verification status, box mapping; a TXT-verify check) — **with TLS/DNS/routing explicitly
  "not available until activator".**
- **NO LONGER DEFERRED (2026-12-06, owner GATE-P-UI-F-015, UI-F-015 Part A):** the Domains screen is shown in real
  builds to an org-admin (nav role `admin`; removed from `DEFERRED_VIEWS`, kept reachability test
  `SaasSidebar.domains.test.ts`). Real now: **add** a domain bound to one of the org's cloud accounts (`POST /mt/domains`),
  **prove** it — show the org's own TXT record (`POST :id/challenge`, 24 h, asking again replaces it) and "Check now"
  (`POST :id/verify`) — and **remove** it after the name is re-typed (`DELETE :id`, which also releases its machines' wake
  addresses). The live authoritative DNS check sits behind **`DOMAINS_LIVE_DNS`** (Part B, owner GATE D); without it the
  server reports `GET /mt/domains/capabilities` → `liveDnsCheck: false`, a domain stays `verifying`, and the screen says
  so above the list. The address customers point their name at is the installation's own setting **`ACTIVATOR_DNS_TARGET`**;
  without it registering a domain is refused and no address is shown (2026-12-25, OSS-P2-005 wave 4a).
- **DEFERRED (repo-external):** wildcard DNS, ACME cert issuance/renewal, activator routing reconcile, SNI host routing
  — all **depend on the activator** (un-built, §11.1) and external systems (DNS provider, ACME CA → onboarding + possibly cost).
  Until then every TLS status stays `none` and a mapped address stays `pending`; the screen's footer says both.

### 11.3 Platform console  (mock: `SaasPlatform.tsx` → `/mt/platform/orgs` 🔴)
- **DECISION ALREADY MADE (codex — do not re-open):** MULTI-TENANT-DESIGN §10.5 records **"Platform-operator = YES
  (minimal)"** and P0 already includes an **org-suspension hook**. So the question is NOT "build it?" but **what minimal
  slice/timing now.**
- **JTBD:** the host operator's cross-org oversight (you) — list all orgs, spend/seat rollup, suspend/reinstate, abuse,
  break-glass — **a separate audited cross-org subsystem**, default-deny, never the normal scoped path.
- **PARTIAL-REAL already (codex):** `orgs` (name/path/`suspendedAt`) + the `platform_operators` global registry are in
  the tenancy model — so a **read-only all-org directory** is buildable from existing data.
- **THIN REAL SLICE (buildable now):** a **read-only cross-org org directory** (name · path · suspendedAt · created),
  behind a dedicated **platform-operator guard** (its own cross-org repo, ZERO reuse of org-scoped methods, every read
  audited) — gated to `platform_operators`, default-deny.
- **DEFERRED / GATED:** **suspend/reinstate** (mutates real tenant state → GATE-D-adjacent when live) · **break-glass**
  workflow · **materialized rollup collections** (spend/seat at scale, not a live fan-out) · the dedicated **threat
  model** (§5.6) the separate admin surface needs.

### 11.4 GATE-A decisions for the owner — per screen: build the thin slice now, and how far?
Each is a *slice/timing* call (not all-or-nothing). My recommendation in **bold**. All three thin slices are
safe/autonomous to build behind their guards; **connector + platform are read-only, domains is metadata-mutating only**
(registry writes — create/verify/bind/map — with **no cloud mutation**, so still autonomous, not a GATE-D action).
1. **Connector:** **Build the thin real `/mt/connector` now** (credential/account + reconcile-worker health, honestly
   labelled), defer activator/agent/event/role-validity rows until the data-plane infra lands? *(or defer the whole screen)*
2. **Domains:** **Build the registry + TXT-verify slice now** (binding + verification + box mapping), with TLS/DNS/routing
   marked "available once the activator ships"? *(or defer until the activator exists, to avoid a visibly half-wired screen)*
3. **Platform:** **Build the read-only cross-org directory now** behind a platform-operator guard (audited, default-deny);
   defer suspend/reinstate (GATE-D-adjacent) + break-glass + rollups + the threat-model pass to a dedicated security wave?

### 11.5 codex grounding-review trail (§1.6)
- **Round 1 → "not sufficient":** (HIGH) §11.3 re-opened a decided decision — platform-operator is YES(minimal) +
  P0 has the suspension hook → reframe to slice/timing. (MED) platform `suspendedAt`/`platform_operators` are
  partial-real, not repo-external → a read-only directory is buildable. (MED) §11.2 omitted several §7 capabilities
  (account/activator binding, box mapping, routing reconcile, SNI, key custody, apex/wildcard/rate-limit) → added.
  (MED) each screen has a defensible thin-real slice → surfaced. (LOW) connector partial-real is credential/account
  health, not role-validity → reworded. **All applied above.**
- **Round 2:** (re-submitted; verdict recorded in `process/lifecycle.json`).

## 12. Event ingestion — the vocabulary (2026-08-31)

The words this part of the system uses, written down because they were being invented per-file. The UI-consistency
canon's labels and the `@idlezero/contracts` types both cite this section; where the code and this list disagree, one
of them is a defect rather than a synonym.

**Every claim below is TAGGED**, because the row this section replaced went stale precisely by mixing kinds, and
an introductory paragraph explaining the distinction is the kind of thing the next editor skips (a reviewer said
so, and was right — the tag has to be at the claim, not in a preamble):
- `[INV]` **domain invariant** — true regardless of vendor or implementation.
- `[IMPL]` **implementation contract** — true of this codebase today; the schema and tests are the authority.
- `[OBS <date>]` **observed vendor behaviour** — what Azure was seen to do, on that date, on a tested path.
  Never an eternal truth, and never to be promoted to one without a fresh observation.

**Why it exists.** `[INV]` Reconciliation records provider-observed STATE; the product's central distinction (§4)
is causal, and a spot eviction and a user stopping the box leave the same observed state. `[IMPL]` Ingestion can
preserve earlier, often timelier provider-REPORTED evidence about reason or initiator — subject to the ingestion
succeeding and to the retention window. It is neither complete nor exclusive causal proof: the provider may report
no cause at all, and Azure exposes other signals (Scheduled Events carries an event type — `Preempt` among them —
and a separate `EventSource` field documented as `Platform` or `User`; Resource Health annotates initiation, and
its cause can be null or arrive much later).

Two drafts of this paragraph were wrong in the same direction and both are named rather than quietly replaced: the
first called ingestion "the only source of a fact the reconciler does not have"; the second still said it supplies
"timely, durable evidence of WHY". Each was me overstating a subsystem I had just spent a day on — "durable" is
bounded by retention, and "why" claims more certainty than a provider-reported field carries.

| Term | What it means | Not to be confused with |
|---|---|---|
| **Delivery attempt** `[IMPL]` | ONE inbound POST to the ingest path that this process refused or handled — including one refused BEFORE the handler ran, which used to go unrecorded (measured 2026-08-31: `400`, zero rows; now recorded as `REFUSED_BEFORE_HANDLER`). Its event count is zero when nothing was parseable. The boundary is still this PROCESS: a request stopped by the reverse proxy, a payload limit outside the app, or a dropped connection leaves no trace here; one attempt carries zero, one, or MANY events (`batch.length` in the ingest service), and a sender's retries produce SEPARATE attempts for the same logical event | An event, and a delivery. An earlier draft defined "delivery = one HTTP request = one event"; both halves of that equivalence are false |
| **Event** `[INV]` | One envelope inside an attempt's batch — the thing a lifecycle decision is made from | The attempt that carried it. The same event can arrive in several attempts |
| **Event source** `[IMPL]` | One registered inbound channel for one CLOUD-ACCOUNT RECORD (this product's account, whose identity today is an Azure subscription + tenant). Owns an endpoint id, an auth mode, and optional pinned subscription names | An Azure *event subscription* — the customer's object, on their side, pointing AT this |
| **Endpoint id** `[IMPL]` | The opaque 128-bit id in the webhook path (`/ingest/azure/<endpointId>`). It LOCATES the binding — it is the source-resolution key — and never embeds the account or org | Proof that the sender is genuine. It is not: the auth mode decides how authenticity is ASSESSED, and calling the id "the binding" would make that assessment redundant |
| **Auth mode** `[IMPL]` | Which policy decides how a delivery's authenticity is ASSESSED — a successful verification supplies that policy's authentication evidence, which is not the same as the sender being inherently genuine: `eventgrid-entra` (an Entra bearer token; no per-source shared webhook secret is issued or stored), `eventgrid-secret` or `hmac-relay` (a minted secret, returned ONCE and never re-fetchable); an `hmac-relay` signature covers the delivery time and the body together | The account's own credential, which authenticates US to the customer's cloud. Opposite direction |
| **Pinned subscription names** `[IMPL]` | The configured allow-list of Azure event-subscription NAMES accepted for this source, compared against the `aeg-subscription-name` transport header. More than one because eviction detection needs two Azure subscriptions today — operations says a machine changed state, health says why | A filter on event CONTENT, and a list of topic types. It is about which of the customer's subscriptions may use this endpoint |
| **Attribution** `[IMPL]` | Whether source resolution found an OWNER for an attempt. An INDEPENDENT axis from outcome: an unattributed attempt is usually also rejected, and a perfectly attributed one can be too | The outcome. An earlier draft implied "unattributed" and "rejected" were alternatives; they answer different questions |
| **Unattributed delivery** `[IMPL]` | An attempt whose endpoint id resolved to no source, so it has NO tenant. Stored platform-level and never tenant-readable — giving it to somebody would mean showing them a stranger's traffic | A tenant's rejected delivery. That one has an owner; this one has none |
| **Delivery outcome** `[IMPL]` | What ingestion did with the ATTEMPT: `accepted` · `validated` (a subscription-validation handshake — control traffic, not a domain event, though it arrives in the same schema) · `rejected` (a policy or input refusal, with a code) · `error` (an unexpected processing failure) | An HTTP status, and an event's fate. A 200 can accompany an ignored non-VM event |
| **Event identity** `[IMPL]` | What makes two arrivals the SAME logical event, and therefore what `duplicate` means. Recognition is bounded by the dedupe window: past it, a genuine repeat is not recognisable as one | Idempotency. This is RECOGNITION; whether repeated processing has the same observable effect is a separate promise, and Event Grid delivers at-least-once regardless |
| **Event disposition** `[IMPL]` | What happened to ONE event inside an accepted attempt — processed · ignored (not a VM event) · malformed · duplicate. A single accepted attempt can contain several of these at once | The delivery outcome, which is per-attempt |
| **Prerequisite** `[IMPL]` | Whether the customer's subscription can host an Event Grid subscription yet. Today it evaluates ONE thing: whether the `Microsoft.EventGrid` resource provider is registered. Advisory, readable by any member, and an `unknown` verdict always carries its reason | A health check, and a complete readiness verdict. It never writes to the customer's cloud, and it does not check caller authorization or topic availability |

**Failure modes, each found the expensive way. These are OBSERVED VENDOR BEHAVIOUR or implementation contract —
dated on purpose, so a future reader can tell a quirk from an invariant:**
- `[OBS 2026-08-09]` live Event Grid: the `aeg-subscription-name` header arrived with different casing than
  the name as created. A case-sensitive comparison refused every real delivery AND made Azure refuse to create
  the subscription at all. Matching therefore normalises; it is never case-sensitive equality.
- `[IMPL]` non-VM events (tag writes, storage changes) are dispositioned `ignored`, not
  `malformed` — burying them in the malformed bucket hides the genuinely broken payloads.
- `[OBS 2026-08-09]` `Microsoft.EventGrid` must be registered in the customer's subscription before a subscription can
  be created there. Conditional, not a step that always runs.
- `[IMPL]` **the log's "every delivery" claim HAD a measured hole, now closed.** A body the framework cannot
  parse never reaches the ingest handler — measured 2026-08-31: `400`, zero rows, while the same endpoint with
  valid JSON was recorded. An operator debugging "my webhook does nothing" saw an empty log while the sender WAS
  hitting the endpoint: the same false-empty the per-source query exists to prevent, one layer out.
  **How it is closed, and what it cost to learn:** the global exception filter now publishes a refused request
  through a generic port and knows nothing about ingest; an ingest-owned observer decides the refusal is its own.
  The design it came from had the filter classify the error as a parse failure — it CANNOT: by the time the
  exception arrives, a body-parser `SyntaxError` is already a Nest `BadRequestException` with no `cause`
  (measured, not assumed). So the observer keys on a fact each layer actually owns instead: the handler MARKS the
  request when it runs and records everything it sees, so the gap is exactly the unmarked rejections.
- `[INV]` a source that has received nothing is indistinguishable from a broken one unless the log
  can be asked PER SOURCE — filtering the newest rows client-side reports "nothing arrived" for a quiet source,
  which is a confident falsehood rather than a gap. Note this is only readable within the retention window
  (§ delivery-log TTL): an empty log can also mean "older than we keep".

## 13. Ownership operations, tag-drift recovery and box templates — vocabulary (2026-10-28)

The words these three features use, written down so they are not invented per file. Every row is `[IMPL]` (true of this
codebase today; the code and its tests are the authority) unless marked `[INV]` (a domain invariant) or `[OBS]` (observed
vendor behaviour) as in §12. **Status of everything below: BUILT 2026-10-28, independent review OWED
(`process/review-owed.json`), no live acceptance** (see ARCHITECTURE §9). Where a row and the code disagree, one of them
is a defect rather than a synonym. "MTD" = `design/MULTI-TENANT-DESIGN.md`; "BTD" = `design/BOX-TEMPLATES-DESIGN.md`;
paths are under `packages/api/src/` and `packages/contracts/src/` unless they start with `test/`.

### 13.1 Ownership operations and the registry (MTD §13)

| Term | Meaning in one line | Defined in | Lives in code |
|---|---|---|---|
| **Ownership operation** | One adopt, repair, release or re-adopt request from acceptance to its terminal record, with a stable `operationId` (a ULID) that survives retries and crashes. It is NOT an intent write (§2) | MTD §13.2, §13.6 | `org/ownership/ownership-operations.service.ts`; callers `org/mt-governance/mt-governance.service.ts`, `org/mt-vms/mt-vmops.service.ts` (release) |
| **Request / kind** | `request` = what the caller asked (`adopt` · `release` · `readopt`); `kind` = what an adopt or re-adopt turned out to be after the fresh read (`adopt` · `repair` · `recover-a` · `recover-b`) | MTD §13.6.1, §14.4 | `org/ownership/ownership-record.ts` (`OpRequest`, `OpKind`) |
| **Attempt** | One process working on an operation; `op.attempt` is its id, or `'none'` once it stopped on purpose (a takeover then needs no staleness wait) | MTD §13.2, §13.4 | `ownership-record.ts` (`attemptEnded`) |
| **`vm_claims` record** | The GLOBAL (not per-organization) registry document, one per VM (`_id` = lower-case ARM id): owner, generation `gen`, `state`, `op`, the last 5 receipts. Every filter carries `orgId` literally | MTD §13.3 | `ownership-record.ts` (`ClaimView`), `ownership.repo.ts`; indexes in `mongo/mongo.service.ts` |
| — state `unclaimed` | The observation fence the worker creates (generation 0) when it first mirrors a VM no one claimed; acquirable exactly like an absent document; swept after 7 days when the VM is no longer listed | MTD §13.3, §13.7 | `ownership.repo.ts` (`fenceObservation`, `sweepStale`) |
| — state `confirmed` | Owned by one organization, no operation running | MTD §13.3 | `ownership-record.ts` (`VmClaimState`) |
| — state `op` | An operation is running or unfinished on the VM | MTD §13.3 | same |
| — state `released` | Tombstone of a finished release, so a later observation can see a release happened; acquirable; swept after 7 days when unlisted | MTD §13.3 | same |
| — legacy `pending` / `adopting` | States written by the code before the protocol. Read as an `op` with one synthetic `unknown` write; converted to the stored shape on first contact | MTD §13.6.1, §13.10 | `ownership-record.ts` (`normalizeClaim`), `ownership.repo.ts` (`convertLegacy`) |
| **Op phase** | Where an operation stands: adopt `accepted · resolving · admitted · claim-issued · verified · children · recorded`; repair goes `resolving → children` (it has no claim); a recovery kind skips only `admitted` (it opens no billing admission) and runs its ledgered write on the way `resolving → claim-issued`; release `accepted · requested-recorded · tag-issued · verified · mirror-removed`; `legacy-unknown` for a converted legacy document. The terminal step removes `op`, so no operation ever stays in a stored `done` (the type declares it; no driver sets it). `failed` is a transition that restores `op.prior`, never a stored phase | MTD §13.6.1–§13.6.3 | `ownership-record.ts` (`OpPhase`, `compensationFor`) |
| **Generation (`gen`)** | Integer on the record that rises whenever an operation starts, takes over or ends; "has it moved since I looked?" is the fence | MTD §13.2 | `ownership.repo.ts` (`GEN_PLUS_ONE`) |
| **Observation generation (the worker's fence)** | The worker may create a mirror row only in one transaction with the registry write, and only if `gen` is unchanged since its read, the record is not in `op`, and a `released` tombstone is not newer than the read; a refusal writes nothing and the next pass reads again | MTD §13.7 | `ownership.repo.ts` (`fenceObservation`), `org/repos/vms.repo.ts` (`insertMirrorFenced`), `org/mt-reconcile/mt-reconcile.service.ts` |
| **Fenced step** | One database transaction that matches `{id, orgId, op.id, attempt, step}`, bumps `op.step` and commits its protected write; matching nothing is `OperationLostError`; a terminal step is also refused while a write is unresolved (`UnresolvedWriteError`) | MTD §13.5 | `org/ownership/ownership-fence.ts` |
| **Lease** | An attempt's right to run: stale when `renewedAt` is older than 5 minutes (server clock); renewed every 60 s without touching `op.step`; renewal ends at `maxAgeAt` = attempt start + 30 minutes | MTD §13.4 | `ownership-record.ts` (`LEASE_STALE_MS`, `OP_MAX_AGE_MS`), `ownership-operations.service.ts` (`RENEW_EVERY_MS`) |
| **Takeover** | A new attempt continues the SAME operation when the lease is stale or the attempt ended and no write is `issuing` / `unknown` (an `accepted` poller does not block: the successor resumes it first) | MTD §13.6.6 | `ownership.repo.ts` (`takeover`), `ownership-record.ts` (`dispatchAcceptance`) |
| **Receipt** | One of the last 5 terminal operations kept on the record; a retry naming a finished `operationId` gets its receipt and starts nothing | MTD §13.6.5 | `ownership-record.ts` (`pushReceipt`, `receiptFor`) |
| **Abandon / override** | Abandon: an org-admin settles an UNFINISHED operation (no live lease, no unresolved write) to what a fresh Azure read shows. Override: a platform operator marks a write that can never resolve (cloud account deleted or unusable) `unknown-abandoned`. Neither writes to Azure | MTD §13.6.7 | `org/ownership/ownership-admin.service.ts`, `ownership-admin.controller.ts` (`POST /mt/ownership/:azureId/abandon`, `POST /platform/ownership/:azureId/override`) |
| **Ambiguity** | A re-adopt is refused when another organization (suspended ones included) records the machine by resource id or instance id, or the scan cannot finish; the caller gets one generic sentence and learns nothing else | MTD §13.9 | `org/org-store.ts` (`scanMirrorsFor`), `mt-governance.service.ts` (`AmbiguousOwnershipError`); contract code `ownership-ambiguous` |
| **Legacy conversion / D2 = SINGLE CUTOVER** | Owner decision 2026-10-27: every API process is replaced at once (today one `api` container), because an old writer cannot be fenced; a legacy document is converted on first contact, and rollback converts the other way | MTD §13.10 | `ownership.repo.ts` (`convertLegacy`) |

### 13.2 The write ledger — one Azure ownership write per entry (MTD §13.4)

An entry lives in `op.writes[]` with `kind` ∈ `vm-tags-merge` · `vm-tags-delete` · `disk-tags` · `ip-tags` (`ownership-record.ts`, `LedgerWriteKind`). **Unresolved** = `issuing`, `accepted` or `unknown`: no terminal step is allowed while one exists. The only code that can mint the authority to send is the ledger (`org/ownership/ownership-ledger.ts`, `LedgerToken`).

| Entry state | Meaning in one line | Defined in |
|---|---|---|
| `issuing` | Intent recorded with its deadline `issueBy` (server now + 10 s); nothing answered yet. A crash here reads as `unknown` | MTD §13.4 step 1 |
| `accepted` | Azure accepted a long-running disk / IP tag update; the serialized poller is stored so a successor resumes it to its real outcome | MTD §13.4 step 3 |
| `unknown` | No usable answer (5xx, timeout, abort, network, an uninterpretable status). The attempt stops; takeover waits for the resolution below | MTD §13.4 step 3 |
| `landed` | A 2xx answer | MTD §13.4 step 3 |
| `rejected` | An answered 4xx: the intent was not applied. 408 / 429 carry `throttled` and are retried with a NEW intent (3 tries) | MTD §13.4 step 3 |
| `unsent` | The issue deadline had passed on the wall or the monotonic clock: nothing was sent | MTD §13.4 step 2 |
| `verified` | A fresh read, by the shared ownership read rule, confirmed the effect | MTD §13.4 step 4 |
| `resolved-settled` | An `unknown` (or a crashed `issuing`) write settled to what a fresh Azure read shows, after the quiet window; always carries `evidence` and `resolvedAt` | MTD §13.4 (D1) |
| `unknown-abandoned` | Marked by a platform override because the cloud account is deleted or unusable; carries the account state as evidence | MTD §13.6.7 |
| **D1 = SETTLE** | Owner decision 2026-10-27: an `unknown` write is resolved only by a fresh read taken AFTER `issueBy` + 30 minutes (server clock); an unreadable VM stays blocked | MTD §13.4 |

Code for the entries: `ownership-ledger.ts` (`ledgerEdgeAllowed`, `resolveUnknownAfterQuietWindow`, `QUIET_WINDOW_MS` in `ownership-record.ts`).

### 13.3 Tag-drift recovery (MTD §14)

| Term | Meaning in one line | Defined in | Lives in code |
|---|---|---|---|
| **Tag drift** | The ownership tags (`managedBy`, `spotOrg`) of a box this organization manages were changed outside the app; the worker quarantines it and audits `vm-left-management` | MTD §14.1 | `org/mt-reconcile/mt-reconcile.service.ts` (`detectQuarantine`), `org/quarantine-reason.ts` |
| **`recover-a`** | A kind of RE-ADOPT: only `spotOrg` was stripped (`managedBy` still ours); the recovery write merges `spotOrg` alone | MTD §14.4 | `org/ownership/recovery-proof.ts` (`recoveryPatch`, `recoveryShape`) |
| **`recover-b`** | A kind of RE-ADOPT: a drifted ON-DEMAND box (no `managedBy` value); the write merges `managedBy` and `spotOrg`. Plain adoption stays spot-only | MTD §14.4, §14.7 | same |
| **Recovery proof** | All seven conditions must hold, in order, checked at acceptance and again on the fresh read under the per-VM lock just before the send: 1 our record · 2 the same machine (exact instance id) · 3 no other organization knows it · 4 no other owner on the VM now · 5 inside the account's declared scope · 6 the same kind of machine as recorded · 7 a shape recovery handles | MTD §14.3 | `recovery-proof.ts` (`recoveryProof`, `recheckBeforeWrite`) |
| **Refusal words** | One plain sentence per way a condition fails — `record-mismatch`, `name-prefix`, `no-instance-id`, `instance-unreadable`, `machine-replaced`, `ambiguous`, `other-owner`, `out-of-scope`, `kind-mismatch`, `stray-spelling`, `shape-unsupported`; none names another organization, a count, an account or a tag value. The HTTP body is `readopt-refused` + the reason (all but `ambiguous`, which keeps `ownership-ambiguous`) | MTD §14.5 | `recovery-proof.ts` (`REFUSAL_WORDS`); `contracts/src/ownership-operations.ts` (`ReadoptRefusalReasonV1`) |

### 13.4 Box templates, kept-disk holds and the create journal (BTD)

| Term | Meaning in one line | Defined in | Lives in code |
|---|---|---|---|
| **Box template** | One immutable saved version of a deleted box's settings (only a rename, the append-only `deleteOperationIds` and the reference's moves ever change the stored document), saved by the server from its own reads BEFORE the delete is accepted; "start again" makes a fresh machine, not the old one. Deleting a template changes nothing in Azure | BTD §1, §3.1 | `org/mt-box-templates/box-templates.service.ts`, `box-templates.repo.ts`; `contracts/src/box-templates.ts` (`BoxTemplateV1`); per-org collection `box_templates` |
| **Known / Unknown setting** | Every saved setting is `{kind:'known', value}` or `{kind:'unknown', reason}` — a setting the app could not read is carried as unknown with the reason, never invented as a default | BTD §3.1 | `contracts/src/box-templates.ts` (`TemplateSettingV1`) |
| **Template receipt** | `templateReceipt {templateId}` on a delete: the delete is accepted only for the exact box AND machine the template was saved from (checked inside the acceptance transaction for a real box) | BTD §3.2 | `org/mt-vms/mt-vmops.service.ts` (`deleteVm`), `box-templates.service.ts` (`checkReceipt`) |
| **Template reference** | The single-use pointer to a kept data disk: `available` → `reserved` (a start holds it) → `consumed` (the disk was verified attached); `reserved` → `available` only on a failure PROVEN by identity; `gone` = the disk no longer exists (a state, never a delete) | BTD §3.1, §3.2 | `box-templates.repo.ts` (`reserveReference`, `consumeReference`, `releaseReference`, `markReferenceGone`); `contracts/src/box-templates.ts` (`BoxTemplateReferenceStateV1`) |
| **Kept-disk hold** | The record that makes one writer own a kept disk INSTANCE (unique `{diskIdLower, instanceId}`); exists only while held. `purpose` ∈ `create` · `attach` · `delete`; it carries a `generation`, `submittedAt` (set BEFORE the Azure call), the recorded `operations[]` and `lastRequest` (`unsent` = our fence refused it; `possibly-sent` = anything else, an abort included). A second holder gets 409 `DISK_HELD`. Released only on a settled read-back outcome — expiry alone never releases | BTD §3.2 | `org/mt-box-templates/kept-disk-reservation.service.ts`, `kept-disk-holds.repo.ts`, `hold-fence.ts`; collection `kept_disk_holds` |
| **`unconfirmed` hold** | An attach (create or standalone) hold that was submitted but has no recorded operation and whose target VM does not list the disk: listed, never released by time | BTD §3.2 (e) | `kept-disk-reservation.service.ts` (`decideHoldSettlement`) |
| **Operator release** | The audited org-admin action that frees an `unconfirmed` ATTACH hold; offered only after the 30 s abort window since `submitted` AND a fresh read showing the disk unattached and not Deleting; it names the residual (a late attach can still land) | BTD §3.2 (e) | `kept-disk-reservation.service.ts` (`operatorReleaseOffer`, `operatorRelease`); `POST /mt/disks/:id/holds/release` |
| **`do-not-reuse` / confirm-gone** | A DELETE hold whose acceptance was not recorded: the disk is offered to no attach, template or new box until Azure reads it gone; the one action is "I deleted it in Azure" (`confirm-gone`), accepted only when a fresh read shows that disk instance gone | BTD §3.2 (R8-01) | `markDoNotReuse`, `confirmDeleteGone`; `POST /mt/disks/:id/holds/confirm-gone` |
| **`operatorAction`** | The way out the Kept disks card may OFFER for a hold (`release` · `confirm-gone` · none). It means "offered", NOT "will succeed": the fresh read made when the person presses the button still decides (409 with the reason otherwise) | BTD §3.2 | `org/mt-vms/kept-disks.service.ts` (`operatorActionOffered`); `contracts/src/box-operations.ts` (`KeptDiskV1.heldBy`) |
| **Create journal** | The record of a create attempt that carried a `requestId`: the pending `vms` row IS the attempt (`createRequestId`, `payloadHash`, `fromTemplate`, `createProgress` = `requested` manifest, `intended[]`, `verified[]`, `operations[]`; `createState`, `createLeftovers`), plus tombstones for rows that are gone. An id-less create is not journaled | BTD §3.2, §5 | `org/mt-box-templates/create-journey.service.ts`, `create-attempts.service.ts`, `create-attempt.ts` (the pure state machine), `create-progress.recorder.ts` |
| **Create attempt status** | `pending` (slot reserved, working) · `timed-out` (budget passed, reservation kept) · `compensation-unresolved` (a failure left parts not proven removed; listed by exact id) · `landed-incomplete` (the VM exists but a requested resource is not verified) · `succeeded` (every requested resource verified) · `deleted` (the box it made was deleted) · `reaped-unresolved` (a stale attempt was cleaned up unproven) · `failed-safely` (rejected before any Azure write, or every intended resource proven absent/removed — ends the browser journal) | BTD §3.1, §5 | `contracts/src/m12-create-box.ts` (`CreateAttemptStateV1`); `create-attempt.ts` (`attemptStatusOf`); route `GET /mt/vms/attempts/:requestId` |
| **Tombstone** | Remembers why a create attempt's row is gone; never expires. States `deleted` · `failed-safely` (keeps the first structured error, replayed) · `reaped-unresolved` (appendable, closes by evidence or a discovered box) | BTD §3.2, §5 | `org/mt-box-templates/create-tombstones.repo.ts`, `box-template.types.ts` (`CreateTombstoneDoc`); collection `create_tombstones` |
| **`attempt: 'none'`** | The marker in a rejection that left NO attempt behind (validation, plan cap, name taken); with `failed-safely` it is the only signal that ends the client's journal | BTD §3.2 | `org/mt-box-templates/attempt-marker.ts`; `contracts/src/m12-create-box.ts` (`CreateAttemptNoneMarkerV1`) |
| **Operation evidence** | Proof by identity, never absence: a recorded Azure operation read TERMINAL, then an identity-bound read afterwards. Today only the app's own awaited compensation deletes are recorded (`awaited:` urls); creates and attaches are not (ARCHITECTURE §9) | BTD §3.2 (R5-02…R7-02) | `org/mt-box-templates/create-evidence.ts`, `create-attempt.ts` (`resolveIntended`) |
| **Start-again prefill** | `GET /mt/box-templates/:id/start-again`: the template plus the kept-disk question read fresh — `offered` · `gone` · `replaced` · `ineligible` · `held` · `consumed` · `unreadable` — with the reason in plain words; account and region come from the template and stay changeable | BTD §1, §3.3 | `box-templates.service.ts` (`startAgain`); `contracts/src/box-templates.ts` (`StartAgainPrefillV1`) |
| **`UnsafeJsonGuard`** | Refuses (400, before any pipe or write) a body with `__proto__` / `constructor` / `prototype` at any depth, nesting beyond 8, or more than 10 000 nodes | global §5.1 | `org/mt-box-templates/unsafe-json.guard.ts` |

## 14. Assistant provider modes (ASSIST-F-004)

`ASSISTANT_PROVIDER` picks who answers the Assistant's questions; the plan is `design/ui-redesign-2026-12/ASSIST-F-004-PLAN.md`.
- **`stub`** (the default): built in, no network and no cost; it names records by keywords and summarises them.
- **`claude`**: Anthropic's paid API with the platform-held key `ASSISTANT_ANTHROPIC_API_KEY`; the default data-use notice applies.
- **`claude-bridge`**: the platform owner's PERSONAL Claude subscription through the locked-down `assistant-bridge` container.
  The CLI runs with every tool off, so the server still decides and runs every record read. Only the organisations in
  `ASSISTANT_BRIDGE_ORG_IDS` are served; every other organisation gets 403 before any budget use or call. Users see this
  mode's own data-use notice (training follows the owner's account setting, confirmed off on a recorded date). It is
  never for customers, and the API refuses to start without `ASSISTANT_BRIDGE_PERSONAL_ACK=owner-only` and the rest of its settings.
