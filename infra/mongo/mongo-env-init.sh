#!/bin/sh
# ============================================================
# mongo-env (one-shot, SEC-P1-006 — ARCHITECTURE.md §8 "Database access")
# Hands the database its credentials from Vault, each to the one place that needs it:
#   /mongo-keyfile/keyfile                          → mounted ONLY by `db` (mongod needs the keyfile and nothing else)
#   /mongo-init-secrets/{root,api,gateway}-password → mounted ONLY by `db-init` (the job that creates the users)
#   /mongo-init-secrets/installation-id             → the installation these credentials belong to (not a secret)
# - Auth: the SCOPED idlezero-mongo AppRole token (own mount /vault-mongo) — reads ONLY secret/idlezero-mongo.
# - Each file is written ATOMICALLY (temp file + mv), owned by uid 999 (the mongo image's user), mode 0400.
#   mongod refuses a keyfile that group or others can read.
# - A missing or empty field FAILS the job, so the database never starts half-configured.
# - Values go from Vault straight into the file; they are never in a variable, an argument or a log line.
# ============================================================
set -e
export VAULT_ADDR="${VAULT_ADDR:-http://vault:8200}"
TOKEN=$(sed -n 's/^SCOPED_TOKEN=//p' /vault-mongo/idlezero-mongo-token.txt 2>/dev/null || true)
[ -z "$TOKEN" ] && { echo "FATAL: no scoped idlezero-mongo token — vault-init must run first"; exit 1; }
export VAULT_TOKEN="$TOKEN"
for d in /mongo-keyfile /mongo-init-secrets; do
  [ -d "$d" ] || { echo "FATAL: $d not mounted — compose wiring broken"; exit 1; }
done
umask 077

render() { # render <vault field> <directory> <file name>
  r_tmp="$2/.$3.tmp"
  if ! vault kv get -field="$1" secret/idlezero-mongo > "$r_tmp" 2>/dev/null || [ ! -s "$r_tmp" ]; then
    rm -f "$r_tmp"
    echo "FATAL: secret/idlezero-mongo.$1 is missing or empty — seeding incomplete"; exit 1
  fi
  chown 999:999 "$r_tmp"
  chmod 0400 "$r_tmp"
  mv -f "$r_tmp" "$2/$3"
  echo "  rendered $2/$3 (uid 999, 0400)"
}

render KEYFILE          /mongo-keyfile      keyfile
render ROOT_PASSWORD    /mongo-init-secrets root-password
render API_PASSWORD     /mongo-init-secrets api-password
render GATEWAY_PASSWORD /mongo-init-secrets gateway-password
# Not a secret: which installation these credentials belong to. db-init compares it with the database's own mark.
render INSTALLATION_ID  /mongo-init-secrets installation-id

echo "=== mongo-env done ==="
