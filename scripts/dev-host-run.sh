#!/usr/bin/env bash
# Starts ONE host-run development process: the VS Code launch profiles call this, and it works by hand too.
#   bash scripts/dev-host-run.sh <api|gateway|web> [extra arguments for the web server]
#
# Why a script (SEC-P2-013): a development server has no business on the local network unless the developer says
# so. The launch profiles used to bind 0.0.0.0 and switch the second sign-in step off. Now:
#   * the process listens on 127.0.0.1 only; DEV_BIND_HOST (private .env) opens it, e.g. DEV_BIND_HOST=0.0.0.0 for
#     an edge proxy that runs in a container;
#   * the API and the gateway get REQUIRE_2FA=true; DEV_REQUIRE_2FA=false (private .env) switches the second step
#     off for host-run development only. REQUIRE_2FA from that file is NOT used here on purpose: Compose reads the
#     same file for the real stack.
# Containers are not started by this script and are not affected by either variable.
# Debug switch: DEV_HOST_RUN_PRINT=1 prints what would be started and exits. It prints no secret.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "✗ dev-host-run: $*" >&2; exit 1; }

what="${1:-}"
host="${DEV_BIND_HOST:-127.0.0.1}"
# These values come from the developer's own environment file. They are only ever compared and exported — never
# evaluated — and only an address literal or `localhost` is accepted.
[[ "$host" =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}|[0-9A-Fa-f]*:[0-9A-Fa-f:.]*|localhost)$ ]] \
  || die "DEV_BIND_HOST must be an IP address or localhost"
second="${DEV_REQUIRE_2FA:-true}"
[[ "$second" == true || "$second" == false ]] || die "DEV_REQUIRE_2FA must be true or false"

case "$what" in
  api)
    export API_HOST="$host" REQUIRE_2FA="$second"
    shown="API_HOST=$API_HOST REQUIRE_2FA=$REQUIRE_2FA"
    cmd=(corepack yarn workspace @idlezero/api start:dev)
    ;;
  gateway)
    export REQUIRE_2FA="$second"
    # "0.0.0.0" means every interface: leave the address out, so the gateway listens exactly as it did before
    # this script existed (IPv4 and IPv6). Any other value is one address.
    if [[ "$host" == 0.0.0.0 ]]; then unset GATEWAY_HOST; else export GATEWAY_HOST="$host"; fi
    shown="GATEWAY_HOST=${GATEWAY_HOST:-<every interface>} REQUIRE_2FA=$REQUIRE_2FA"
    cmd=(corepack yarn workspace @idlezero/gateway start:dev)
    ;;
  web)
    export DEV_BIND_HOST="$host"
    shown="DEV_BIND_HOST=$DEV_BIND_HOST"
    cmd=(corepack yarn workspace @idlezero/web dev --port 6500 "${@:2}")
    ;;
  *) die "usage: dev-host-run.sh <api|gateway|web>" ;;
esac

if [[ "${DEV_HOST_RUN_PRINT:-}" == 1 ]]; then
  echo "process=$what $shown"
  echo "command=${cmd[*]}"
  exit 0
fi
exec "${cmd[@]}"
