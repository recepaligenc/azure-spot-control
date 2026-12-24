# provision/ — VM side

Scripts that create and self-heal a managed **spot-only** dev box. These run with
the **Azure CLI** (no control-plane service needed) and set the tags the reconciler
reads. The control plane manages the *lifecycle* (start/stop/schedule); these
scripts manage *creation* and *in-VM self-configuration*.

> **Spot-only by design.** VMs are always created as Spot (eviction Deallocate).
> If spot capacity is unavailable the VM stays down and the control plane keeps
> retrying (surfaced as a red "Capacity blocked" warning in the UI). There is
> intentionally **no on-demand fallback**.

**Requires on your machine:** `az` (logged in), `envsubst` (from `gettext`,
used by create-vm.sh), an SSH public key.

## Files

| File | Runs | Purpose |
|---|---|---|
| `create-vm.sh` | your machine (az) | Create spot VM + static IP + persistent data disk + Deallocate eviction + tags + cloud-init |
| `cloud-init.template.yaml` | VM, first boot | Mount `/data`, install Docker, startup + spot-eviction-watcher systemd units |

## Create a dev box

```bash
# Scheduled (auto open/close):
./create-vm.sh --project orion --schedule 08:00-20:00 --days 1,2,3,4,5 --size Standard_F16as_v7

# Always-on adoption (sticky run override), default size:
./create-vm.sh --project ci --always-on
```

VMs are named `<prefix><project>` (default prefix `spot-`, e.g. `spot-orion`).
`--help` lists all options.

## Isolation — existing VMs are never touched

Two gates protect your other VMs:

1. **Tag gate (primary):** the reconciler only manages VMs tagged
   `managedBy=spot-gatekeeper`. Anything without it is invisible to the tool.
2. **Name-prefix gate (optional 2nd layer):** set `MANAGED_NAME_PREFIX` (e.g.
   `spot-`) on the API to additionally require the VM name to start with that
   prefix. Match it to `create-vm.sh --prefix`.

## Tag contract (must match the reconciler)

| Tag | Meaning |
|---|---|
| `managedBy=spot-gatekeeper` | selector — the control plane only touches VMs with this |
| `project` | label/grouping |
| `scheduleEnabled` / `openUk` / `closeUk` / `days` | auto open/close window (UK time, ISO weekdays) |
| `manualOverride` / `manualOverrideUntil` | manual intent — **written by the UI**, not provisioning (except the initial sticky `run` for `--always-on`) |
| `spotStartFailures` | spot capacity-failure counter (set by the reconciler) |

> There is **no `desiredPowerState` tag** — manual override is the manual intent.
> Because the reconciler defaults to **stopped**, a VM created with neither a
> schedule nor `--always-on` would be deallocated almost immediately; `create-vm.sh`
> therefore sets a sticky `run` override when no schedule is given.

## Persistence rules

- **Eviction policy is `Deallocate`** (not Delete) — disks survive eviction.
- Everything important lives on the **managed data disk at `/data`** — it survives
  eviction. The local temp disk (`/mnt`) does not.
- OS + data disks use `delete-option=Detach`, so the disks outlive the VM.

> **Decommission caveat:** because of `Detach`, *any* `az vm delete` on these VMs
> leaves the OS + data disks behind — they keep billing as Premium_LRS. When
> retiring a dev box, delete the disks too:
> `az disk list -g <rg> --query "[].id" -o tsv | xargs -r az disk delete --yes --ids`
