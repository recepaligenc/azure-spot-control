# Azure RBAC — the per-capability least-privilege matrix

Closes the DOMAIN.md gap *"per-capability Azure RBAC matrix (which Azure role the SP needs per
capability)"*. **Scope of the first table: the CONNECT-TIME CORE bundles** — what the connect
flow itself reasons about; the **appendix table** below covers every other Azure call family the
app exercises, so the two tables together are the complete owner-facing permission surface.
The machine-readable canon for the core bundles is
`packages/contracts/src/azure-permission-model.ts` (`AZURE_REQUIRED_CAPABILITIES`) +
`CONNECT_GRANT_ROLES` (contracts `index.ts`); **four model follow-ups surfaced by this
consolidation are recorded** (two missing bundles, two corrections — see Findings); until they
land, THIS doc states the verified truth. (All four findings RESOLVED as of 2026-07-23 — the
power/tags code migration landed; see Findings.) Companion deep-dives:
`docs/AZURE-RBAC-CREATE.md` (create grant + custom-role JSON), `docs/GATE-D-RUNBOOK.md`.

Scope model: grants are **resource-group-scoped** (`scopeRg`) where Azure allows it; some data
only exists at **subscription** scope (marked). Nothing is tenant/management-group-scoped, ever.

## Core matrix — connect-time capability × minimal Azure need

| App capability | Bundle key | Minimal Azure actions (verified against the SDK calls) | Scope | Covering built-in role | Provable? |
|---|---|---|---|---|---|
| Fleet/box inventory + power state | `observe` | `virtualMachines/read` · `instanceView/read` | RG | Virtual Machine Contributor¹ | ◑ live-probe² |
| Billed spend (Cost Management actuals; typically lags ~1–3 days, variable) | `cost-billed` | `CostManagement/query/read` | **Subscription**³ | Cost Management Reader | ✅ live-probe |
| Scale-to-zero: start/deallocate + manual-override & schedule tags | `power` | `virtualMachines/start/action` · `deallocate/action` · **`virtualMachines/write`**⁴ | RG | Virtual Machine Contributor | ⚠ declared-only⁵ |
| Spot-eviction webhook install (Event Grid) | `events` | **install-time IaC** capability: `Microsoft.EventGrid/eventSubscriptions/write` on the source scope + `Microsoft.EventGrid/systemTopics/write` in the system-topic's RG where the installer creates one⁶ | RG of the topic/source | — (installer/tier role, not the connect ladder) | ⚠ declared-only |
| Create box (VM + disks incl. saga compensation deletes) | `create` | `virtualMachines/read·write·delete` · `disks/read·write·delete` (reads: preflight/existence checks) | RG | Virtual Machine Contributor (full doc: AZURE-RBAC-CREATE.md) | ⚠ declared-only |
| Networking (create saga · NSG restrict · IP attach-detach) | `network` | the FULL set in `AZURE-RBAC-CREATE.md`'s custom role: vnet/subnet read·write, `subnets/join/action`, NIC read·write·delete·join, public-IP read·write·delete·join, NSG read·write·delete + `securityRules` ops⁷ | RG | Network Contributor | ⚠ declared-only⁸ |

¹ VM Contributor **grants far beyond** the bundle (`grantsBeyondRequired: true`) — see the tight
custom-role guidance below.
² The role-usable verify performs a scoped VM **list**, which proves `virtualMachines/read`;
`instanceView/read` is exercised on first real render, not by the probe (◑, not ✅).
³ An RG-scoped grant is NOT enough for billed actuals (subscription-total/month queries). The app
degrades honestly (disclosed "forbidden" reason) when absent.
⁴ **RESOLVED 2026-07-23 (Tags-API migration):** every VM-tag mutation now goes through the Azure
TAGS API (`applyTagPatch` — PATCH Merge/Delete at the VM scope), which authorizes as
`Microsoft.Resources/tags/write` — the model row is TRUE and `virtualMachines/write` stays out
of the tier ladder. Trade-off note kept for the record: `Resources/tags/write` at RG scope
allows tagging any resource in the RG (Azure RBAC cannot restrict tag keys) — accepted, since
the alternative (VM-write) is a create-class grant.
⁵ The app has no non-mutating functional probe for start/stop; role/effective-permission
introspection could give weaker declared evidence but is not built. First real converge = proof.
⁶ The running api never reads `systemTopics` — eviction events arrive as Event Grid **webhook
pushes** (receiver-side, no Azure RBAC needed to receive). The Azure-side permission need is the
INSTALLER's (creating the system topic + event subscription). Model corrected 2026-07-23; the
standing activator tier carries no EventGrid action.
⁷ The 4-action summary previously here was NOT sufficient for the create saga/compensation —
`AZURE-RBAC-CREATE.md`'s custom-role JSON is the exact set; treat that JSON as canonical for
this bundle.
⁸ Network-write is not live-provable without mutating the customer's network (no functional
probe exists; declared-only).

## Appendix — every OTHER Azure call family the app exercises

These are exercised by shipped features outside the connect-time core; a strict minimal grant
must include the rows for the features the org actually uses. (Derived from the api's Azure SDK
call sites, 2026-07-23.)

| Feature | Azure actions | Scope | Covered by |
|---|---|---|---|
| Activity/eviction history (Activity Log) — model bundle `monitoring` (landed 2026-07-23) | `Microsoft.Insights/eventtypes/values/read` | Subscription | Monitoring Reader (live-probed: `azure-monitoring-reader.ts`) |
| Run command in a box (org-admin-gated; executes with the org's connected credential) — model bundle `run-command` (landed 2026-07-23) | `virtualMachines/runCommand/action` | RG | VM Contributor |
| Box maintenance ops: redeploy · reimage · resize · max-price update · boot diagnostics | `virtualMachines/redeploy/action` · `reimage/action` · `virtualMachines/write` · `retrieveBootDiagnosticsData/action` | RG | VM Contributor |
| Disk & snapshot lifecycle (incl. subscription-wide snapshot listing) | `disks/*` read·write·delete · `snapshots/*` read·write·delete | RG (+ Subscription for the cross-RG snapshot list) | VM Contributor (disks) + **Disk Snapshot Contributor** (snapshot CRUD — VM Contributor does NOT grant it) |
| Bastion connect surface (subscription-wide host listing + RG host provisioning incl. vnet/subnet + public-IP work) | `Microsoft.Network/bastionHosts/read·write` + the vnet/subnet/public-IP actions of the `network` bundle | Subscription (list) + RG (provision) | Network Contributor |
| CPU metrics / monitoring reads | `Microsoft.Insights/metrics/read` | RG | Monitoring Reader |
| Management locks + Policy insights (preflight diagnostics) | `Microsoft.Authorization/locks/read` · `Microsoft.PolicyInsights/policyStates/queryResults/action` | RG/Subscription | Reader-class |
| Compute quota/usage reads + quota-increase requests | `Microsoft.Compute/locations/usages/read` (reads) · `Microsoft.Quota/quotas/write` (the increase PUT — `azure-quota.service.ts`) | Subscription | Reader-class (reads) + Quota Request Operator (writes) |
| Spot placement score (preview) | `Microsoft.Compute/locations/placementScores/spot/action` (preview surface — verify on your subscription, GATE-D) | Subscription | — (preview; owner-verify) |
| Live region list | `Microsoft.Resources/subscriptions/locations/read` | Subscription | any Reader |
| VM SKU catalog | `Microsoft.Compute/skus/read` | Subscription | any Reader |
| Retail Prices (live cost estimates) | **none — `prices.azure.com` is an unauthenticated public API** | — | — |

Not exercised (verified): subscription enumeration and resource-group enumeration — the Manage
RG picker derives RGs from VM inventory; grant nothing for these.

## Posture guidance (least privilege per intent)

- **Read-only observe/cost posture:** custom read role (`virtualMachines/read` +
  `instanceView/read`, RG) + Cost Management Reader (**subscription**) + Monitoring Reader
  (**subscription**). No built-in compute role is minimal here.
- **Operate posture (normal dev-box account):** what the connect catalog actually requests —
  VM Contributor (RG) + Cost Management Reader (subscription) + Network Contributor (RG) +
  Monitoring Reader (subscription). Over-grant disclosed via `grantsBeyondRequired`.
  Subscription-level reads (regions, SKU catalog, quota, Activity Log) come with the
  subscription-scoped roles / any-Reader; under a strict RG-only posture those features degrade
  (disclosed in-app) rather than break the core.
- **Create-capable posture:** operate posture + the `AZURE-RBAC-CREATE.md` grant (built-ins or
  its custom role). Create/delete never enter the graduated onboarding tier ladder — a separate,
  explicit owner decision by design.
- "Minimal/exact" here is code-derived; preview APIs (placement score), quota and LRO-heavy
  operations should be **owner-verified live** (GATE-D) before being treated as final.

## Findings this consolidation surfaced (tracked in process/lifecycle.json)

1. `rbac-model-monitoring-bundle` — ✅ LANDED 2026-07-23: `monitoring` bundle added
   (eventtypes/values/read + metrics/read, subscription, live-probed); `monreader.coversBundles`
   now points at it.
2. `rbac-model-runcommand-bundle` — ✅ LANDED 2026-07-23: `run-command` bundle added (RG,
   declared-only, covered by vmc).
3. `rbac-model-power-tags-action` — the model's `power` bundle lists `Resources/tags/write`;
   the code authorizes tag writes as `virtualMachines/write` (see ⁴). Model + tier role-catalog
   correction needed.
4. `rbac-model-events-install-iac` — ✅ LANDED 2026-07-23: the `events` bundle is now the
   install-time IaC pair (`eventSubscriptions/write` + `systemTopics/write`); the STANDING
   activator tier carries NO EventGrid action (the app receives webhook pushes).

3. `rbac-model-power-tags-action` — ✅ LANDED 2026-07-23: tag mutations migrated to the Azure
   Tags API (Merge/Delete, post-write verify, DB adoption arbiter with an adopting-lease state
   machine); the model's `Resources/tags/write` row is now the code's real authorization and the
   tier-ladder invariant holds. Multi-replica note: a DB-arbitrated override-intent CAS is the
   recorded enhancement if the deployment ever runs >1 api instance.

All four findings are closed.
