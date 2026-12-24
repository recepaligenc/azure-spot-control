#!/bin/sh
# keycloak-db wrapper (Wave V3): decode POSTGRES_PASSWORD, then exec the postgres image's real entrypoint
# with its original CMD (compose re-states `command: ["postgres"]` — an entrypoint override clears image CMD).
set -e
. /wrappers/decode-env.sh
kc_decode /kc-env/kc.env
exec docker-entrypoint.sh "$@"
