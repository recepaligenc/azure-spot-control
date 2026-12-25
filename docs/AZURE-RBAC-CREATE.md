# Azure RBAC — least privilege for Create Box (M12)

What the bound account's service principal needs so the wizard's LIVE create works, scoped to
**one resource group only** (the account's `scopeRg`). Closes the create slice of the
DOMAIN.md "least-privilege RBAC matrix" gap. Design: design/CREATE-BOX-LIVE-DESIGN.md.

> **Canonical source (A4, 2026-07-19):** the machine-readable permission truth lives in
> `packages/contracts/src/azure-permission-model.ts` — the `create` and `network` REQUIRED-capability
> bundles there are this document's action sets (create/delete stay deliberately OUTSIDE the graduated
> onboarding tier ladder). This doc explains; the module is what parity tests pin.

## 2026-10-08 — Microsoft sign-in connections grant this themselves (GRANT-1)

An account connected through **Microsoft sign-in** (the express route) no longer needs any of the manual steps below.
When an Azure administrator approves the connection, the app — using that administrator's sign-in, never its own
identity — writes two roles and registers two resource providers:

- **machine role v2** at the chosen resource group: every action of the express permission manifest's machine
  bundles (`packages/contracts/src/express-manifest.ts`), which includes this document's create and network sets plus
  snapshots, Bastion, NSG rules, tag writes and the lock/deny-assignment reads a delete needs;
- **subscription read role v3**: billed cost, machine sizes, regions, quota usage, the activity log, provider status,
  and the spot placement score (the one non-read action, owner answer `SCORE=INCLUDE`);
- **`Microsoft.Compute` and `Microsoft.Network`** registered when they are not, which needs an administrator who may
  register providers on the subscription (Owner, Contributor, or a custom role with `<namespace>/register/action`).
  Without that right the roles are still granted and the account says "Azure setup incomplete".

An account connected before 2026-10-08 to a RESOURCE GROUP shows "Permissions need updating" until an administrator
signs in again and approves the current set. An account connected to a WHOLE subscription cannot be updated in place
(the current permissions are granted inside one resource group only, owner answer SCOPE=RG): connect again and choose a
resource group; the old connection keeps its old role.

**Revoking the app's access completely.** In the Azure portal, under the resource group's and the subscription's
Access control (IAM), remove the assignments to the app you registered for this product of the roles named `Spot Gatekeeper v2
(<group>) <digest>`, `Spot Gatekeeper reader v3 <digest>`, and any older `Spot Gatekeeper (<scope>) <digest>` or
`Spot Gatekeeper cost reader v2 <digest>`; the custom role definitions can then be deleted. Removing an assignment that
another workspace of this app still uses on the same subscription breaks that workspace too. Registered resource
providers can stay (free, used by any Azure workload). Every grant is recorded in the app's audit log as
`cloud.connection.permissions-granted` (or `…-incomplete`) with the roles, scopes and provider outcomes. Design and acceptance criteria: `design/OAUTH-EXPRESS-CONNECT-DESIGN.md`, top section. The
steps below remain the reference for an account connected with its OWN service principal (no administrator sign-in
to act with). Step 0 below (provider registration) applies to those accounts as well.

## Quick path (built-in roles, RG-scoped)

Assign BOTH, **scoped to the granted resource group** (never the subscription):

| Built-in role | Why |
|---|---|
| **Virtual Machine Contributor** | create/read/delete the spot VM + managed disks |
| **Network Contributor** | vnet/subnet bootstrap, NIC, static public IP, NSG (+ deletes for compensation) |

```bash
az role assignment create --assignee <sp-client-id> \
  --role "Virtual Machine Contributor" \
  --scope /subscriptions/<sub>/resourceGroups/<scopeRg>
az role assignment create --assignee <sp-client-id> \
  --role "Network Contributor" \
  --scope /subscriptions/<sub>/resourceGroups/<scopeRg>
```

## Tight path (custom role) — the exact action set

The create saga (preflight → vnet/subnet → NSG → NIC → static IP → spot VM → data disk) plus
its **compensation deletes** (codex R2-M4: a failed create must be able to clean up what it
made — delete actions are not optional):

```json
{
  "Name": "Spot Gatekeeper Box Creator",
  "AssignableScopes": ["/subscriptions/<sub>/resourceGroups/<scopeRg>"],
  "Actions": [
    "Microsoft.Compute/virtualMachines/read",
    "Microsoft.Compute/virtualMachines/write",
    "Microsoft.Compute/virtualMachines/delete",
    "Microsoft.Compute/disks/read",
    "Microsoft.Compute/disks/write",
    "Microsoft.Compute/disks/delete",
    "Microsoft.Network/virtualNetworks/read",
    "Microsoft.Network/virtualNetworks/write",
    "Microsoft.Network/virtualNetworks/subnets/read",
    "Microsoft.Network/virtualNetworks/subnets/write",
    "Microsoft.Network/virtualNetworks/subnets/join/action",
    "Microsoft.Network/networkInterfaces/read",
    "Microsoft.Network/networkInterfaces/write",
    "Microsoft.Network/networkInterfaces/delete",
    "Microsoft.Network/networkInterfaces/join/action",
    "Microsoft.Network/publicIPAddresses/read",
    "Microsoft.Network/publicIPAddresses/write",
    "Microsoft.Network/publicIPAddresses/delete",
    "Microsoft.Network/publicIPAddresses/join/action",
    "Microsoft.Network/networkSecurityGroups/read",
    "Microsoft.Network/networkSecurityGroups/write",
    "Microsoft.Network/networkSecurityGroups/delete",
    "Microsoft.Network/networkSecurityGroups/join/action",
    "Microsoft.Network/networkSecurityGroups/securityRules/read",
    "Microsoft.Network/networkSecurityGroups/securityRules/write",
    "Microsoft.Network/networkSecurityGroups/securityRules/delete"
  ]
}
```

Deliberately ABSENT (least-priv): `Microsoft.Resources/subscriptions/resourceGroups/write`
(the tool never creates RGs — the granted RG is the boundary), role assignments, Key Vault,
anything subscription-wide. The reconcile worker's read/start/stop and the cost reader keep
their existing role docs — this file covers ONLY the create slice.

## First live run (GATE-D checklist, owner-executed)

Corrected 2026-10-07 (test-box readiness). The earlier list omitted steps 0 and 2b and the delete gap in step 5, so
following it produced a create that failed at its last step, after building billable network resources.

0. **Register the resource providers** on the subscription, once: `Microsoft.Compute` and `Microsoft.Network`
   (Subscriptions → Resource providers, or `az provider register -n <namespace>`). Free; needs a subscription
   owner — the app's RG-scoped roles cannot do it. Unregistered, Azure refuses every create, and the app now says
   which namespace is missing instead of "Internal server error".
1. Grant the role(s) above on the account's `scopeRg`; the account record must carry that
   `scopeRg` (Manage → scope).
2. Turn on BOTH server switches on the **api** container — the wizard offers "Live" only when both are on, and the
   server refuses a live create before any Azure write otherwise (BOX-GATE-01):
   a. `IDLEZERO_ALLOW_LIVE_CREATE=1` — the deployment gate (may live in your local `.env`);
   b. `ALLOW_LIVE_VM_CREATE=true` — the owner's per-run consent to spend money. Set it in the SHELL for this run
      only, never in `.env`, by RECREATING the api container:
      `ALLOW_LIVE_VM_CREATE=true ALLOW_LIVE_TAG_WRITES=true docker compose up -d --no-deps --force-recreate api`.
      `ALLOW_LIVE_TAG_WRITES=true` is what lets the app Start/Stop the box and change its schedule.
   The api reads them on every call, but a container only receives new values when it is recreated:
   `docker compose restart api` keeps the OLD values (Docker does not refresh the environment on restart).
3. In the wizard: min size `Standard_D2as_v5` is preselected; paste YOUR SSH public key and
   your IP as `/32`. Choose **Live**. Create. The box appears in Boxes as the worker mirrors it.
4. Cost honesty: the box bills compute while running and **disk + static IP while asleep**;
   the wizard's estimate shows both figures before you press Create.
5. **Deleting:** the app's Delete does NOT yet delete a real box in Azure — for a real box it removes only the
   app's record while the VM, disk and IP keep billing (BOX-DEL-01, open). Until that is fixed, delete the box's
   own resources in Azure: `<name>` (VM), `<name>-osdisk`, `<name>-nic`, `<name>-ip`, `<name>-nsg` in the
   `scopeRg`, AND any data disk created with it — named `<name>-data-<lun>-<random>` and tagged
   `spotCreateId=<box id>`, so look it up in the VM's Disks list (or by that tag) BEFORE deleting the VM. A data disk
   bills like the OS disk. The shared `spot-vnet` is free and may stay.
6. After the run, switch consent OFF by recreating the api with explicit false values —
   `ALLOW_LIVE_VM_CREATE=false ALLOW_LIVE_TAG_WRITES=false docker compose up -d --no-deps --force-recreate api` —
   and confirm it took effect: `docker compose exec api printenv ALLOW_LIVE_VM_CREATE ALLOW_LIVE_TAG_WRITES` prints
   `false` twice, and the Create screen, once reloaded (it reads the switches when it opens), shows "Live" disabled. Never use `docker compose restart api` for this; it would leave consent ON.
