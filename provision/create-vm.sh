#!/usr/bin/env bash
#
# Create a managed spot dev box that the control plane will reconcile.
#
# Sets the tags the reconciler reads (managedBy/project/schedule OR run override)
# and a static IP, persistent data disk, Deallocate eviction policy, and cloud-init
# self-configuration. Idempotent-ish: re-running with the same name errors out
# rather than clobbering an existing VM.
#
# Requires: az CLI (logged in). Does NOT need the control-plane service.
set -euo pipefail

# ---- defaults ----
PROJECT=""
LOCATION="eastus"
SIZE="Standard_F8as_v7"
MAX_PRICE="-1"                # spot cap; -1 = never evicted on price (capacity only)
DATA_DISK_GB="256"
OS_DISK_GB="64"
PREFIX="spot-"                # name prefix → isolates the tool's VMs (MANAGED_NAME_PREFIX gate)
ADMIN_USER="azureuser"
SSH_KEY="${HOME}/.ssh/id_rsa.pub"
IMAGE="Canonical:0001-com-ubuntu-server-jammy:22_04-lts-gen2:latest"
RG=""
NAME_BASE=""
OPEN_UK=""                    # e.g. 08:00
CLOSE_UK=""                   # e.g. 20:00
DAYS="1,2,3,4,5"              # ISO weekdays (1=Mon..7=Sun)
ALWAYS_ON="false"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: create-vm.sh --project <name> [options]

  --project <name>       (required) project label / tag
  --location <region>    default: eastus
  --size <sku>           default: Standard_F8as_v7
  --max-price <usd>      spot price cap; default -1 (capacity-only eviction)
  --data-disk-gb <n>     default: 256
  --os-disk-gb <n>       default: 64
  --schedule <O-C>       auto open/close, e.g. 08:00-20:00 (UK time)
  --days <list>          ISO weekdays for the schedule; default 1,2,3,4,5
  --always-on            no schedule; start with a sticky run override
  --prefix <p>           VM name prefix; default "spot-" (set MANAGED_NAME_PREFIX to match)
  --resource-group <rg>  default: rg-<prefix><project>
  --name <base>          name base; final VM name is <prefix><base>; default <project>
  --admin-user <user>    default: azureuser
  --ssh-key <path>       default: ~/.ssh/id_rsa.pub

This tool is SPOT-ONLY (always --priority Spot, eviction Deallocate). If spot
capacity is unavailable the VM stays down and the control plane keeps retrying;
there is intentionally no on-demand fallback.

If neither --schedule nor --always-on is given, the VM is created with a sticky
"run" override so it is not deallocated immediately after creation.
EOF
}

die() { echo "error: $*" >&2; exit 1; }

# ---- parse args ----
while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT="$2"; shift 2;;
    --location) LOCATION="$2"; shift 2;;
    --size) SIZE="$2"; shift 2;;
    --max-price) MAX_PRICE="$2"; shift 2;;
    --data-disk-gb) DATA_DISK_GB="$2"; shift 2;;
    --os-disk-gb) OS_DISK_GB="$2"; shift 2;;
    --schedule) SCHEDULE="$2"; shift 2;;
    --days) DAYS="$2"; shift 2;;
    --always-on) ALWAYS_ON="true"; shift;;
    --prefix) PREFIX="$2"; shift 2;;
    --resource-group) RG="$2"; shift 2;;
    --name) NAME_BASE="$2"; shift 2;;
    --admin-user) ADMIN_USER="$2"; shift 2;;
    --ssh-key) SSH_KEY="$2"; shift 2;;
    -h|--help) usage; exit 0;;
    *) die "unknown argument: $1";;
  esac
done

# ---- validate ----
[[ -n "$PROJECT" ]] || { usage; die "--project is required"; }
[[ "$PROJECT" =~ ^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$ ]] || die "--project must be lowercase alphanumeric/hyphen"
[[ -f "$SSH_KEY" ]] || die "ssh public key not found: $SSH_KEY"

# Final VM name always starts with the prefix (so the MANAGED_NAME_PREFIX gate matches).
NAME_BASE="${NAME_BASE:-$PROJECT}"
VM_NAME="${PREFIX}${NAME_BASE}"
RG="${RG:-rg-${VM_NAME}}"
IP_NAME="${VM_NAME}-ip"

if [[ -n "${SCHEDULE:-}" ]]; then
  # Hours 00-23, minutes 00-59 — mirrors the reconciler's parseHhmm so a typo
  # can't silently produce a disabled schedule (→ default stopped → deallocated).
  hhmm='([01][0-9]|2[0-3]):[0-5][0-9]'
  [[ "$SCHEDULE" =~ ^(${hhmm})-(${hhmm})$ ]] || die "--schedule must be HH:MM-HH:MM (00:00–23:59)"
  OPEN_UK="${BASH_REMATCH[1]}"
  CLOSE_UK="${BASH_REMATCH[3]}"
  [[ "$OPEN_UK" < "$CLOSE_UK" ]] || die "schedule open must be before close"
fi

# Build the reconciler intent tags.
TAGS=(managedBy=spot-gatekeeper "project=${PROJECT}")
if [[ -n "$OPEN_UK" ]]; then
  TAGS+=(scheduleEnabled=true "openUk=${OPEN_UK}" "closeUk=${CLOSE_UK}" "days=${DAYS}")
else
  # No schedule → sticky run override so adoption doesn't immediately deallocate it.
  TAGS+=(scheduleEnabled=false manualOverride=run "manualOverrideUntil=")
fi

# Spot-only by design — never on-demand.
PRIORITY_ARGS=(--priority Spot --eviction-policy Deallocate --max-price "$MAX_PRICE")

# Render cloud-init. Only PROJECT and ADMIN_USER are substituted, so the embedded
# bash ($dir, $(date)…) is left untouched.
CLOUD_INIT="$(mktemp)"
trap 'rm -f "$CLOUD_INIT"' EXIT
PROJECT="$PROJECT" ADMIN_USER="$ADMIN_USER" \
  envsubst '${PROJECT} ${ADMIN_USER}' < "${SCRIPT_DIR}/cloud-init.template.yaml" > "$CLOUD_INIT"

echo "Creating ${VM_NAME} in ${RG} (${LOCATION}, ${SIZE}, Spot)..."

az group create --name "$RG" --location "$LOCATION" --only-show-errors >/dev/null

# Static public IP survives deallocation so the endpoint is stable across evictions.
az network public-ip create \
  --resource-group "$RG" --name "$IP_NAME" \
  --sku Standard --allocation-method Static --only-show-errors >/dev/null

az vm create \
  --resource-group "$RG" --name "$VM_NAME" --location "$LOCATION" \
  --image "$IMAGE" --size "$SIZE" \
  --admin-username "$ADMIN_USER" --ssh-key-values "$SSH_KEY" \
  --public-ip-address "$IP_NAME" \
  --os-disk-size-gb "$OS_DISK_GB" --os-disk-delete-option Detach \
  --data-disk-sizes-gb "$DATA_DISK_GB" --data-disk-delete-option Detach \
  --storage-sku Premium_LRS \
  --custom-data "$CLOUD_INIT" \
  --tags "${TAGS[@]}" \
  "${PRIORITY_ARGS[@]}" \
  --only-show-errors

echo "Done. Public IP:"
az vm show -d -g "$RG" -n "$VM_NAME" --query publicIps -o tsv
echo "Tags: ${TAGS[*]}"
