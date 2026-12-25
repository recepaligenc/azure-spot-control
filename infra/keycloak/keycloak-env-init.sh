#!/bin/sh
# ============================================================
# keycloak-env (one-shot, Wave V3 — design/VAULT-SENSITIVE-KEYS-PLAN.md §6)
# Renders PER-CONSUMER env files from Vault so the non-Vault-aware Keycloak stack (keycloak / its postgres /
# keycloak-config-cli) boots on Vault-sourced credentials with no plaintext secret in compose env or .env.
# - Auth: the SCOPED idlezero-keycloak AppRole token (own mount /vault-kc) — reads ONLY idlezero-keycloak + idlezero-oidc.
# - Values are BASE64-encoded in the files (KEY_B64=...); the per-image entrypoint wrappers decode them —
#   no shell interpretation of arbitrary adopted values, ever (quotes/$/backticks/newlines all safe).
# - Each consumer gets its OWN file on its OWN volume (the volume mount is the isolation boundary), written
#   ATOMICALLY (tmp + mv), chowned to the image's runtime uid, chmod 0400.
# - Required-key validation: an empty/missing field FAILS the job → dependents never start half-configured.
# ============================================================
set -e
export VAULT_ADDR="${VAULT_ADDR:-http://vault:8200}"
TOKEN=$(sed -n 's/^SCOPED_TOKEN=//p' /vault-kc/idlezero-keycloak-token.txt 2>/dev/null || true)
[ -z "$TOKEN" ] && { echo "FATAL: no scoped idlezero-keycloak token — vault-init must run first"; exit 1; }
export VAULT_TOKEN="$TOKEN"

get() { # get <path> <field> — non-empty or die
  g_val=$(vault kv get -field="$2" "secret/$1" 2>/dev/null || true)
  [ -z "$g_val" ] && { echo "FATAL: secret/$1.$2 is missing/empty — seeding incomplete"; exit 1; }
  printf '%s' "$g_val"
}
b64() { printf '%s' "$1" | base64 | tr -d '\n'; }

KC_ADMIN=$(get idlezero-keycloak KC_BOOTSTRAP_ADMIN_PASSWORD)
KC_DB=$(get idlezero-keycloak KC_DB_PASSWORD)
OIDC=$(get idlezero-oidc OIDC_CLIENT_SECRET)

render() { # render <dir> <uid> <content-lines...>
  r_dir=$1; r_uid=$2; shift 2
  r_tmp="$r_dir/.env.tmp"
  printf '%s\n' "$@" > "$r_tmp"
  chown "$r_uid":0 "$r_tmp"
  chmod 0400 "$r_tmp"
  mv -f "$r_tmp" "$r_dir/kc.env"
  echo "  rendered $r_dir/kc.env (uid $r_uid)"
}

# keycloak (quay.io/keycloak — uid 1000): bootstrap admin + DB password
render /kc-env-keycloak 1000 \
  "KC_BOOTSTRAP_ADMIN_PASSWORD_B64=$(b64 "$KC_ADMIN")" \
  "KC_DB_PASSWORD_B64=$(b64 "$KC_DB")"
# keycloak-db (postgres:16-alpine — entrypoint reads env as root before su): the SAME db password, one source
render /kc-env-postgres 0 \
  "POSTGRES_PASSWORD_B64=$(b64 "$KC_DB")"
# keycloak-config-cli (uid 65534 nobody): admin login + the OIDC client secret for realm var-substitution
render /kc-env-config 65534 \
  "KEYCLOAK_PASSWORD_B64=$(b64 "$KC_ADMIN")" \
  "GATEWAY_OIDC_CLIENT_SECRET_B64=$(b64 "$OIDC")"

echo "=== keycloak-env done ==="
