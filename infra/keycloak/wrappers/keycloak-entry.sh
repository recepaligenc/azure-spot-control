#!/bin/sh
# Keycloak wrapper (Wave V3): decode Vault-rendered creds, then exec the image's REAL entrypoint with the
# compose command args unchanged ("start --import-realm ...").
set -e
. /wrappers/decode-env.sh
kc_decode /kc-env/kc.env
exec /opt/keycloak/bin/kc.sh "$@"
