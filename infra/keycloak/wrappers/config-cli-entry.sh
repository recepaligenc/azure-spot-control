#!/bin/sh
# keycloak-config-cli wrapper (Wave V3): decode the admin login + OIDC client secret, then run the jar exactly
# as the image's own entrypoint does (sh -c "exec java $JAVA_OPTS -jar /app/keycloak-config-cli.jar").
set -e
. /wrappers/decode-env.sh
kc_decode /kc-env/kc.env
exec java $JAVA_OPTS -jar /app/keycloak-config-cli.jar "$@"
