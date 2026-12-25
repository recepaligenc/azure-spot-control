#!/bin/sh
# ============================================================
# VAULT INIT (one-shot) — mirrors the ai-platform auth-vault pattern.
# Initializes Vault (5 key shares, threshold 3), persists the root token + 3 unseal keys to a credentials volume
# (the vault-unsealer reads them to auto-unseal), enables KV-v2 at secret/, and SEEDS this project's application
# secrets at secret/idlezero-api — GENERATED here (openssl) so no plaintext secret ever lives in .env or the repo.
# Re-running is safe: it skips init if already initialized and skips the seed if secret/idlezero-api already exists.
#
# INSTALLATION RECORD (OSS-P2-005 wave 3): before anything is written this script decides WHICH installation it is
# looking at. An empty store is initialised only with a ticket from `docker compose run --rm bootstrap`
# (infra/install/ticket.sh); an initialised store must carry secret/idlezero-installation. Everything else stops with
# a plain sentence, because the alternative is a silent, empty second installation beside the real data.
# ============================================================
set -e
export VAULT_ADDR=http://vault:8200
CREDS=/vault-credentials/idlezero-vault-keys.txt

# Private scratch folder (mode 0700) for values on their way into Vault: a value is handed to the Vault CLI as
# `field=@file`, never as a command-line argument. Removed on every exit, also on failure.
SEED_TMP=$(mktemp -d)
trap 'rm -rf "$SEED_TMP"' EXIT

# --- generator (SEC-P3-015) ---
# The ONE random generator of this script. The hashicorp/vault image has NO openssl, so: /dev/urandom + base64.
# gen_checked <bytes> → GEN = the base64 of <bytes> random bytes (27 → 36 characters, 32 → 44, 36 → 48, 96 → 128).
# It checks the number of RAW bytes read before encoding — the encoded length alone proves nothing (25, 26 and 27
# bytes all encode to 36 characters) — and then the encoded length. It is called as a plain command, never inside
# $( ), so its `exit` stops the script: a short or empty secret is never handed to a write.
gen_checked() {
  gc_raw="$SEED_TMP/raw"; GEN=
  head -c "$1" /dev/urandom > "$gc_raw" 2>/dev/null || true
  gc_n=$(wc -c < "$gc_raw" 2>/dev/null | tr -d ' ')
  if [ "$gc_n" = "$1" ]; then GEN=$(base64 < "$gc_raw" | tr -d '\n') || GEN=; fi
  rm -f "$gc_raw"
  [ "${#GEN}" -eq $(( ($1 + 2) / 3 * 4 )) ] || { GEN=; echo "  FATAL: could not generate a random secret — it was not stored"; exit 1; }
}
# --- end generator ---

# --- admin password helpers (SEC-P1-009) ---
# The platform bootstrap admin password has NO built-in default. It is the operator's ADMIN_PASSWORD when one is
# given, taken byte for byte; otherwise a random value from gen_checked, like every other secret seeded here. Blank input
# and the placeholder that older example files shipped count as "not given", so neither a value published in this
# repository nor an untouched example can become a stored password. The value is never printed.
ADMIN_PASSWORD_PLACEHOLDER='CHANGE_ME_admin_password'
admin_password_given() {
  [ -n "$(printf '%s' "${ADMIN_PASSWORD:-}" | tr -d ' \t\r\n')" ] && [ "${ADMIN_PASSWORD:-}" != "$ADMIN_PASSWORD_PLACEHOLDER" ]
}
# Sets ADMIN_PW (and ADMIN_PW_GENERATED=1 when it was generated). gen_checked stops the script when the random
# source fails or returns a short value: an empty or short password must never be stored.
resolve_admin_password() {
  if admin_password_given; then
    ADMIN_PW="$ADMIN_PASSWORD"; ADMIN_PW_GENERATED=0
  else
    gen_checked 27; ADMIN_PW=$GEN; GEN=; ADMIN_PW_GENERATED=1
  fi
}
# --- end admin password helpers ---

# --- secret helpers (SEC-P1-006, SEC-P3-015) ---
# The ONE way this script reads and writes a secret field. Rules:
#  * A failed read is never taken for "absent". Measured Vault 1.15 CLI answers: metadata of an absent path = exit 2
#    "No value found"; a field absent from an existing secret = exit 1 "not present in secret"; anything else
#    (sealed, unreachable, token refused, a deleted latest version) is an error and STOPS the script.
#  * A field that exists is never written — also when its value is empty.
#  * The answer and the write belong to the SAME version: the version is read first, the field is read AT that
#    version, and the write carries that version (`put -cas=0` on a new path, `patch -cas=<version>` otherwise; patch
#    keeps the other fields). A writer that got in between makes the write fail instead of being overwritten.
#  * Values never appear on a command line: they travel in shell variables, builtins and `field=@file` (which also
#    keeps a value that starts with `@` or `-` from being read as a file or stdin reference).
# There is no transaction across paths: a stop leaves the fields written so far, each one complete; a re-run
# continues with the fields that are still absent.
kv_field_state() { # <path> <field> → KV_STATE = present | no-field | no-path, KV_VALUE, KV_VERSION (0 for no-path)
  # "Absent" is accepted only when BOTH the exit status and the message are the measured ones; every other
  # combination is an error.
  ks_err="$SEED_TMP/err"; KV_STATE=; KV_VALUE=; KV_VERSION=
  ks_rc=0; ks_meta=$(vault kv metadata get -format=json "$1" 2>"$ks_err") || ks_rc=$?
  if [ "$ks_rc" -eq 0 ]; then
    KV_VERSION=$(printf '%s' "$ks_meta" | tr -d '\n\r' | sed -n 's/.*"current_version": *\([0-9][0-9]*\).*/\1/p')
    ks_meta=
    [ -n "$KV_VERSION" ] || { echo "  FATAL: could not read the version of $1 — nothing was written"; exit 1; }
    if [ "$KV_VERSION" -eq 0 ]; then KV_STATE=no-path; return 0; fi
    ks_rc=0; KV_VALUE=$(vault kv get -version="$KV_VERSION" -field="$2" "$1" 2>"$ks_err") || ks_rc=$?
    if [ "$ks_rc" -eq 0 ]; then KV_STATE=present
    elif [ "$ks_rc" -eq 1 ] && grep -q '^Field ".*" not present in secret' "$ks_err"; then KV_STATE=no-field; KV_VALUE=
    else KV_VALUE=; echo "  FATAL: could not read $1 (field $2) — nothing was written"; exit 1
    fi
  elif [ "$ks_rc" -eq 2 ] && grep -q '^No value found at ' "$ks_err"; then KV_STATE=no-path; KV_VERSION=0
  else echo "  FATAL: could not read $1 (field $2) — nothing was written"; exit 1
  fi
}
kv_write_field() { # <path> <field> <value> — uses the KV_STATE and KV_VERSION of the read the caller just made
  kw_tmp="$SEED_TMP/w"
  printf '%s' "$3" > "$kw_tmp"
  if [ "$KV_STATE" = no-path ]; then kw_verb=put; kw_cas=0; else kw_verb=patch; kw_cas=$KV_VERSION; fi
  if vault kv "$kw_verb" -cas="$kw_cas" "$1" "$2=@$kw_tmp" > /dev/null 2>&1; then rm -f "$kw_tmp"
  else rm -f "$kw_tmp"; echo "  FATAL: $1.$2 was not written — the secret changed meanwhile or Vault refused the write; start again"; exit 1
  fi
}
ensure_field() { # <path> <field> <value> — writes the field only when it is absent
  kv_field_state "$1" "$2"
  if [ "$KV_STATE" = present ]; then
    [ -n "$KV_VALUE" ] || echo "  WARNING: $1.$2 is present but empty — left unchanged"
    KV_VALUE=; return 0
  fi
  [ -n "$3" ] || { echo "  FATAL: no value to store for $1.$2 — nothing was written"; exit 1; }
  kv_write_field "$1" "$2" "$3"
  echo "  seeded $1.$2"
}
ensure_secret() { # <path> <field> <random bytes> <adopted value or empty> — an absent field gets the adopted value, else a generated one
  kv_field_state "$1" "$2"
  if [ "$KV_STATE" = present ]; then
    [ -n "$KV_VALUE" ] || echo "  WARNING: $1.$2 is present but empty — left unchanged"
    KV_VALUE=; return 0
  fi
  if [ -n "$4" ]; then es_val=$4; else gen_checked "$3"; es_val=$GEN; GEN=; fi
  kv_write_field "$1" "$2" "$es_val"
  unset es_val
  echo "  seeded $1.$2"
}
seed_generated() { # <path> <field> <random bytes> <expected length> — database credentials: generated once, never replaced
  kv_field_state "$1" "$2"
  if [ "$KV_STATE" = present ]; then
    # The database job needs a value, and replacing one the database already uses locks the stack out of its data.
    [ -n "$KV_VALUE" ] || { echo "  FATAL: $1.$2 is present but empty — not replaced; repair it by hand"; exit 1; }
  else
    gen_checked "$3"
    [ "${#GEN}" -eq "$4" ] || { GEN=; echo "  FATAL: could not generate $1.$2 — nothing was stored"; exit 1; }
    kv_write_field "$1" "$2" "$GEN"
    GEN=
    echo "  seeded $1.$2"
  fi
  KV_VALUE=
}
kv_sync_field() { # <path> <field> <value> — makes a COPY equal to its source, then reads it back
  kv_field_state "$1" "$2"
  if [ "$KV_STATE" != present ] || [ "$KV_VALUE" != "$3" ]; then
    kv_write_field "$1" "$2" "$3"
    echo "  synced $1.$2 from its source"
  fi
  kv_field_state "$1" "$2"
  if [ "$KV_STATE" != present ] || [ "$KV_VALUE" != "$3" ]; then
    echo "  FATAL: $1.$2 does not equal its source after the write"; exit 1
  fi
  KV_VALUE=
}
kv_copy_once() { # <source path> <source field> <path> <field> — copies a value another consumer needs; an existing copy is left
  kv_field_state "$1" "$2"
  { [ "$KV_STATE" = present ] && [ -n "$KV_VALUE" ]; } || { echo "  FATAL: $1.$2 could not be read for its copy — nothing was written"; exit 1; }
  kc_val=$KV_VALUE
  ensure_field "$3" "$4" "$kc_val"
  unset kc_val
}
# --- end secret helpers ---

# Proves the random source works before anything is initialized or written.
gen_checked 32; GEN=

# --- installation ticket and refusals (OSS-P2-005 wave 3) ---
. /install/ticket.sh
MOVE_HINT="Updating an installation that ran under the name azure-spot-control: run scripts/idlezero-move (README, \"Updating\")." # rename-keep
refuse() { # <plain sentence> — a decision, not a fault: nothing was written and a restart will not change the answer
  echo ""
  echo "REFUSED: $1"
  echo "Nothing was changed."
  exit 1
}
# --- end installation ticket and refusals ---

echo "=== spot vault init ==="

echo "[1/5] waiting for Vault API..."
until vault status > /dev/null 2>&1 || [ "$?" -eq "2" ]; do sleep 2; done
echo "  ready"

INITIALIZED=$(vault status -format=json 2>/dev/null | sed -n 's/.*"initialized":\([^,}]*\).*/\1/p' | tr -d ' ')
[ -z "$INITIALIZED" ] && INITIALIZED="false"

ticket_read
if [ "$INITIALIZED" = "false" ]; then
  [ -n "$TICKET_ID" ] || refuse "no installation exists under this project name. New installation: docker compose run --rm bootstrap   $MOVE_HINT"
  [ "$TICKET_STAGE" = authorised ] || refuse "the secret store of an existing installation ($TICKET_ID, stage $TICKET_STAGE) is missing or empty. Restore the volume vault-data from a backup. This script never creates a new, empty store for an installation that already had one."
  echo "[2/5] initializing (5 shares, threshold 3)..."
  INIT_OUTPUT=$(vault operator init -key-shares=5 -key-threshold=3 -format=json)
  INIT_SINGLE=$(echo "$INIT_OUTPUT" | tr -d '\n\r' | tr -s ' ')
  ROOT_TOKEN=$(echo "$INIT_SINGLE" | sed 's/.*"root_token": *"\([^"]*\)".*/\1/')
  UNSEAL_KEY_1=$(echo "$INIT_SINGLE" | sed 's/.*"unseal_keys_b64": *\[ *"\([^"]*\)".*/\1/')
  UNSEAL_KEY_2=$(echo "$INIT_SINGLE" | sed 's/.*"unseal_keys_b64": *\[ *"[^"]*", *"\([^"]*\)".*/\1/')
  UNSEAL_KEY_3=$(echo "$INIT_SINGLE" | sed 's/.*"unseal_keys_b64": *\[ *"[^"]*", *"[^"]*", *"\([^"]*\)".*/\1/')
  cat > "$CREDS" <<EOF
ROOT_TOKEN=$ROOT_TOKEN
UNSEAL_KEY_1=$UNSEAL_KEY_1
UNSEAL_KEY_2=$UNSEAL_KEY_2
UNSEAL_KEY_3=$UNSEAL_KEY_3
# Vault unseal keys + root token — the seal. Group-0 readable so the api (runs gid 0) can read the token at boot;
# NOT world-readable. Production hardening: hand the api a SCOPED AppRole token instead of mounting these root creds.
EOF
  chgrp 0 "$CREDS" 2>/dev/null || true
  chmod 0640 "$CREDS"
  echo "  initialized → keys at $CREDS (group-0 readable)"
else
  echo "[2/5] already initialized"
fi

# load the root token (either just-created or from the persisted creds) to seed secrets
. "$CREDS"
export VAULT_TOKEN="$ROOT_TOKEN"

echo "[3/5] waiting for unseal (the unsealer sidecar handles it)..."
i=0; while [ "$(vault status -format=json 2>/dev/null | sed -n 's/.*"sealed":\([^,}]*\).*/\1/p' | tr -d ' ')" = "true" ]; do
  i=$((i+1)); [ "$i" -gt 60 ] && { echo "  still sealed after 2m — is the unsealer running?"; exit 1; }; sleep 2
done
echo "  unsealed"

echo "[4/5] enable KV-v2 at secret/ (idempotent)"
vault secrets list 2>/dev/null | grep -q "^secret/" || vault secrets enable -path=secret kv-v2

echo "[4b/5] installation record (secret/idlezero-installation) — checked before anything is seeded"
# Names from before the rename all start with `spot-`. One of them in this store means the store was not moved by
# the tool, and seeding beside it would produce a second, empty set of secrets.
kl_rc=0; kl_out=$(vault kv list -format=json secret/ 2>"$SEED_TMP/err") || kl_rc=$?
if [ "$kl_rc" -eq 0 ]; then
  if printf '%s' "$kl_out" | tr -d ' \n\r' | grep -q '[\[,]"spot-'; then
    refuse "this secret store holds entries named secret/spot-… from before the rename. $MOVE_HINT"
  fi
elif [ "$kl_rc" -eq 2 ] && [ "$(printf '%s' "$kl_out" | tr -d ' \n\r')" = '{}' ]; then :   # an empty store (measured, Vault 1.15: exit 2, `{}`, nothing on stderr)
else echo "  FATAL: could not list the secret store — nothing was written"; exit 1
fi
kl_out=
RECORD=secret/idlezero-installation
kv_field_state "$RECORD" INSTALLATION_ID
if [ "$KV_STATE" = present ]; then
  INSTALL_ID=$KV_VALUE; KV_VALUE=
  valid_installation_id "$INSTALL_ID" || { echo "  FATAL: $RECORD has no valid installation id — nothing was written"; exit 1; }
  kv_field_state "$RECORD" ORIGIN; REC_ORIGIN=$KV_VALUE
  kv_field_state "$RECORD" STATE;  REC_STATE=$KV_VALUE; KV_VALUE=
  case "$REC_ORIGIN:$REC_STATE" in
    fresh:ready|moved:enabled) ;;
    moved:copied) refuse "the move of this installation is complete but not enabled. Check it, then run: python3 scripts/idlezero-move/move.py enable" ;;
    moved:reversed) refuse "this installation was taken back to the version before the rename (move.py reverse); its data lives on under the project name given there. These volumes are an older copy and must not be started." ;;
    *) refuse "the installation record ($RECORD) has a state this version does not know (origin '$REC_ORIGIN', state '$REC_STATE')." ;;
  esac
  if [ -z "$TICKET_ID" ]; then
    # The small install-state volume was lost. The record is the authority; `complete` is the stage that lets
    # nothing be initialised, so an empty database next to this store is still refused.
    ticket_write "$INSTALL_ID" complete
    echo "  the installation ticket was missing — restored from the record (stage: complete)"
  elif [ "$TICKET_ID" != "$INSTALL_ID" ]; then
    refuse "the installation ticket ($TICKET_ID) and this secret store ($INSTALL_ID) belong to different installations."
  fi
  echo "  installation $INSTALL_ID ($REC_ORIGIN)"
elif [ "$KV_STATE" = no-field ]; then
  echo "  FATAL: $RECORD exists without an installation id — nothing was written"; exit 1
else
  # No record. Only a first start that bootstrap authorised may write one.
  [ "$TICKET_STAGE" = authorised ] || refuse "this secret store is initialised but carries no installation record: an interrupted move, or a store this version did not create. $MOVE_HINT"
  INSTALL_ID=$TICKET_ID
  printf '%s' "$INSTALL_ID" > "$SEED_TMP/id"
  vault kv put -cas=0 "$RECORD" INSTALLATION_ID=@"$SEED_TMP/id" ORIGIN=fresh STATE=ready > /dev/null
  rm -f "$SEED_TMP/id"
  echo "  first start of installation $INSTALL_ID — record written"
fi

echo "[5/5] seed secret/idlezero-api (only if absent — never overwrite a live secret)"
kv_field_state secret/idlezero-api SESSION_SECRET
KV_VALUE=
if [ "$KV_STATE" != no-path ]; then
  echo "  secret/idlezero-api already exists — leaving it"
else
  resolve_admin_password
  if [ "$ADMIN_PW_GENERATED" = 1 ]; then
    echo "  ADMIN_PASSWORD not given — generated a random bootstrap admin password (stored only in Vault: secret/idlezero-api, field ADMIN_PASSWORD)"
  fi
  # Each value is checked by gen_checked, then goes to Vault through a private file — never as an argument.
  gen_checked 36; printf '%s' "$GEN" > "$SEED_TMP/a1"
  gen_checked 27; printf '%s' "$GEN" > "$SEED_TMP/a2"
  gen_checked 27; printf '%s' "$GEN" > "$SEED_TMP/a3"
  gen_checked 32; printf '%s' "$GEN" > "$SEED_TMP/a4"
  GEN=
  printf '%s' "$ADMIN_PW" > "$SEED_TMP/a5"
  # ONE write for the five fields, -cas=0 = create only: when the path exists after all, the write is refused instead
  # of replacing a live secret (losing SECRETS_KEY would make every stored account credential unreadable).
  vault kv put -cas=0 secret/idlezero-api \
    SESSION_SECRET=@"$SEED_TMP/a1" \
    CSRF_SECRET=@"$SEED_TMP/a2" \
    COOKIE_SECRET=@"$SEED_TMP/a3" \
    SECRETS_KEY=@"$SEED_TMP/a4" \
    ADMIN_PASSWORD=@"$SEED_TMP/a5" > /dev/null
  rm -f "$SEED_TMP/a1" "$SEED_TMP/a2" "$SEED_TMP/a3" "$SEED_TMP/a4" "$SEED_TMP/a5"
  echo "  seeded secret/idlezero-api (generated — no plaintext in .env)"
fi

echo "[6/8] seed gateway + oidc secrets (Wave V1 — design/VAULT-SENSITIVE-KEYS-PLAN.md §3: adopt-existing legacy env else generate, PER-FIELD merge — existing non-empty fields are NEVER replaced; kv patch fills only the missing fields)"
# AppRole must exist BEFORE any role write (codex V1-B1 — on a FRESH install the api section's enable ran too late).
vault auth list 2>/dev/null | grep -q "^approle/" || vault auth enable approle
# Adopt-existing (legacy env passed by compose FOR THE MIGRATION WINDOW): non-empty legacy value wins, else
# generate. CSRF mirrors the legacy CSRF→SESSION fallback ONCE at seed time (config.ts:79 parity), so the
# gateway's REQUIRED CSRF_SECRET always exists and post-migration behavior is identical.
ensure_secret secret/idlezero-gateway SESSION_SECRET 36 "${SESSION_SECRET:-}"
ensure_secret secret/idlezero-gateway CSRF_SECRET 27 "${CSRF_SECRET:-${SESSION_SECRET:-}}"
# Separate from cookie signing. Seed once; existing key rings are preserved across reruns/rotation.
kv_field_state secret/idlezero-gateway GATEWAY_SESSION_KEYRING_JSON
if [ "$KV_STATE" = present ]; then
  [ -n "$KV_VALUE" ] || echo "  WARNING: secret/idlezero-gateway.GATEWAY_SESSION_KEYRING_JSON is present but empty — left unchanged"
else
  gen_checked 32
  kv_write_field secret/idlezero-gateway GATEWAY_SESSION_KEYRING_JSON '{"activeKid":"initial","keys":{"initial":"'"$GEN"'"}}'
  GEN=
  echo "  seeded secret/idlezero-gateway.GATEWAY_SESSION_KEYRING_JSON"
fi
KV_VALUE=
ensure_secret secret/idlezero-oidc OIDC_CLIENT_SECRET 36 "${GATEWAY_OIDC_CLIENT_SECRET:-}"
# Wave V3 (plan §3): Keycloak credentials — adopt the legacy .env values (an existing keycloak-db keeps
# opening; the bootstrap admin stays valid) else generate.
ensure_secret secret/idlezero-keycloak KC_BOOTSTRAP_ADMIN_PASSWORD 27 "${KEYCLOAK_ADMIN_PASSWORD:-}"
ensure_secret secret/idlezero-keycloak KC_DB_PASSWORD 27 "${KEYCLOAK_DB_PASSWORD:-}"

echo "[7/8] scoped gateway policy + PERIODIC AppRole token (own volume — never root material, never api paths)"
GW_CREDS=/vault-gateway/idlezero-gateway-token.txt
# Missing mount = FATAL (codex V1-NB6): compose is required to mount the gateway token volume; a silent skip
# would let a wiring regression pass service_completed_successfully with no credentials issued.
if [ ! -d /vault-gateway ]; then echo "  FATAL: /vault-gateway not mounted — compose wiring broken"; exit 1; fi
if [ -d /vault-gateway ]; then
  vault policy write idlezero-gateway - <<'HCL'
path "secret/data/idlezero-gateway"         { capabilities = ["read"] }
path "secret/data/idlezero-oidc"            { capabilities = ["read"] }
path "secret/data/idlezero-gateway-context" { capabilities = ["read"] }
HCL
  vault delete auth/approle/role/idlezero-gateway > /dev/null 2>&1 || true
  vault write auth/approle/role/idlezero-gateway token_policies="idlezero-gateway" token_period=720h token_ttl=720h token_max_ttl=768h secret_id_ttl=0 secret_id_num_uses=0 > /dev/null
  GW_ROLE_ID=$(vault read -field=role_id auth/approle/role/idlezero-gateway/role-id)
  GW_SECRET_ID=$(vault write -f -field=secret_id auth/approle/role/idlezero-gateway/secret-id)
  # `|| true`: on the FIRST run the creds file does not exist yet — busybox sed exits non-zero and `set -e`
  # would kill the whole init mid-step (the crash-loop root cause, 2026-07-19).
  GW_CUR=$(sed -n 's/^SCOPED_TOKEN=//p' "$GW_CREDS" 2>/dev/null || true)
  if [ -n "$GW_CUR" ] && vault token lookup "$GW_CUR" > /dev/null 2>&1; then
    echo "  scoped gateway token still valid — leaving it"
    GW_TOKEN="$GW_CUR"
  else
    GW_TOKEN=$(vault write -field=token auth/approle/login role_id="$GW_ROLE_ID" secret_id="$GW_SECRET_ID")
    echo "  issued a scoped PERIODIC gateway token via AppRole (policy=idlezero-gateway)"
  fi
  { echo "SCOPED_TOKEN=$GW_TOKEN"; echo "VAULT_ROLE_ID=$GW_ROLE_ID"; echo "VAULT_SECRET_ID=$GW_SECRET_ID"; } > "$GW_CREDS"
  chgrp 0 "$GW_CREDS" 2>/dev/null || true
  chmod 0640 "$GW_CREDS"
  echo "  gateway scoped token written to $GW_CREDS"
else
  echo "  /vault-gateway not mounted — skipping gateway token issuance (compose wiring pending)"
fi

echo "[7b/8] scoped keys-init policy + PERIODIC AppRole token (Wave V2 — the context-key convergence job's ONLY capabilities)"
KI_CREDS=/vault-keys/idlezero-keys-init-token.txt
if [ ! -d /vault-keys ]; then echo "  FATAL: /vault-keys not mounted — compose wiring broken"; exit 1; fi
vault policy write idlezero-keys-init - <<'HCL'
path "secret/data/idlezero-gateway-context" { capabilities = ["create", "read", "update"] }
path "secret/data/idlezero-context-public"  { capabilities = ["create", "read", "update"] }
HCL
vault delete auth/approle/role/idlezero-keys-init > /dev/null 2>&1 || true
vault write auth/approle/role/idlezero-keys-init token_policies="idlezero-keys-init" token_period=720h token_ttl=720h token_max_ttl=768h secret_id_ttl=0 secret_id_num_uses=0 > /dev/null
KI_ROLE_ID=$(vault read -field=role_id auth/approle/role/idlezero-keys-init/role-id)
KI_SECRET_ID=$(vault write -f -field=secret_id auth/approle/role/idlezero-keys-init/secret-id)
KI_CUR=$(sed -n 's/^SCOPED_TOKEN=//p' "$KI_CREDS" 2>/dev/null || true)
if [ -n "$KI_CUR" ] && vault token lookup "$KI_CUR" > /dev/null 2>&1; then
  echo "  scoped keys-init token still valid — leaving it"
  KI_TOKEN="$KI_CUR"
else
  KI_TOKEN=$(vault write -field=token auth/approle/login role_id="$KI_ROLE_ID" secret_id="$KI_SECRET_ID")
  echo "  issued a scoped PERIODIC keys-init token via AppRole (policy=idlezero-keys-init)"
fi
{ echo "SCOPED_TOKEN=$KI_TOKEN"; echo "VAULT_ROLE_ID=$KI_ROLE_ID"; echo "VAULT_SECRET_ID=$KI_SECRET_ID"; } > "$KI_CREDS"
chgrp 0 "$KI_CREDS" 2>/dev/null || true
chmod 0640 "$KI_CREDS"
echo "  keys-init scoped token written to $KI_CREDS"

echo "[7c/8] scoped keycloak policy + PERIODIC AppRole token (Wave V3 — the env-render job's ONLY capabilities)"
KC_CREDS=/vault-kc/idlezero-keycloak-token.txt
if [ ! -d /vault-kc ]; then echo "  FATAL: /vault-kc not mounted — compose wiring broken"; exit 1; fi
vault policy write idlezero-keycloak - <<'HCL'
path "secret/data/idlezero-keycloak" { capabilities = ["read"] }
path "secret/data/idlezero-oidc"     { capabilities = ["read"] }
HCL
vault delete auth/approle/role/idlezero-keycloak > /dev/null 2>&1 || true
vault write auth/approle/role/idlezero-keycloak token_policies="idlezero-keycloak" token_period=720h token_ttl=720h token_max_ttl=768h secret_id_ttl=0 secret_id_num_uses=0 > /dev/null
KC_ROLE_ID=$(vault read -field=role_id auth/approle/role/idlezero-keycloak/role-id)
KC_SECRET_ID=$(vault write -f -field=secret_id auth/approle/role/idlezero-keycloak/secret-id)
KC_CUR=$(sed -n 's/^SCOPED_TOKEN=//p' "$KC_CREDS" 2>/dev/null || true)
if [ -n "$KC_CUR" ] && vault token lookup "$KC_CUR" > /dev/null 2>&1; then
  echo "  scoped keycloak token still valid — leaving it"
  KC_TOKEN="$KC_CUR"
else
  KC_TOKEN=$(vault write -field=token auth/approle/login role_id="$KC_ROLE_ID" secret_id="$KC_SECRET_ID")
  echo "  issued a scoped PERIODIC keycloak token via AppRole (policy=idlezero-keycloak)"
fi
{ echo "SCOPED_TOKEN=$KC_TOKEN"; echo "VAULT_ROLE_ID=$KC_ROLE_ID"; echo "VAULT_SECRET_ID=$KC_SECRET_ID"; } > "$KC_CREDS"
chgrp 0 "$KC_CREDS" 2>/dev/null || true
chmod 0640 "$KC_CREDS"
echo "  keycloak scoped token written to $KC_CREDS"

echo "[7d/8] AWS adapter secret + scoped policy + PERIODIC AppRole token (PLAT-P2-014, design/AWS-CSHARP-ADAPTER-PLAN.md §3.4)"
# The adapter (C#) holds the vendor identity, so it gets its OWN path and its OWN read-only token, never the api's.
# SERVICE_CREDENTIAL: the shared value the api presents on every adapter request; generated once, copied into
# idlezero-api (AWS_ADAPTER_SERVICE_CREDENTIAL) so the api can read it with its existing token. Never overwritten.
# VENDOR_ACCESS_KEY_ID / VENDOR_SECRET_ACCESS_KEY are NOT generated here: they belong to an IAM user the owner creates
# in the vendor AWS account (only sts:AssumeRole on the vendor role, owner decision KIMLIK=VAULT-KEY) and adds with
# `vault kv patch`. Until then the adapter answers vendor-unconfigured and makes no AWS call.
if [ ! -d /vault-aws-adapter ]; then echo "  FATAL: /vault-aws-adapter not mounted — compose wiring broken"; exit 1; fi
ensure_secret secret/idlezero-aws-adapter SERVICE_CREDENTIAL 36 ""
kv_copy_once secret/idlezero-aws-adapter SERVICE_CREDENTIAL secret/idlezero-api AWS_ADAPTER_SERVICE_CREDENTIAL
vault policy write idlezero-aws-adapter - <<'HCL'
path "secret/data/idlezero-aws-adapter" { capabilities = ["read"] }
HCL
vault delete auth/approle/role/idlezero-aws-adapter > /dev/null 2>&1 || true
vault write auth/approle/role/idlezero-aws-adapter token_policies="idlezero-aws-adapter" token_period=720h token_ttl=720h token_max_ttl=768h secret_id_ttl=0 secret_id_num_uses=0 > /dev/null
AD_ROLE_ID=$(vault read -field=role_id auth/approle/role/idlezero-aws-adapter/role-id)
AD_SECRET_ID=$(vault write -f -field=secret_id auth/approle/role/idlezero-aws-adapter/secret-id)
AD_CREDS=/vault-aws-adapter/idlezero-aws-adapter-token.txt
AD_CUR=$(sed -n 's/^SCOPED_TOKEN=//p' "$AD_CREDS" 2>/dev/null || true)
if [ -n "$AD_CUR" ] && vault token lookup "$AD_CUR" > /dev/null 2>&1; then
  echo "  scoped aws-adapter token still valid — leaving it"
  AD_TOKEN="$AD_CUR"
else
  AD_TOKEN=$(vault write -field=token auth/approle/login role_id="$AD_ROLE_ID" secret_id="$AD_SECRET_ID")
  echo "  issued a scoped PERIODIC aws-adapter token via AppRole (policy=idlezero-aws-adapter)"
fi
{ echo "SCOPED_TOKEN=$AD_TOKEN"; echo "VAULT_ROLE_ID=$AD_ROLE_ID"; echo "VAULT_SECRET_ID=$AD_SECRET_ID"; } > "$AD_CREDS"
chgrp 0 "$AD_CREDS" 2>/dev/null || true
chmod 0640 "$AD_CREDS"
echo "  aws-adapter scoped token written to $AD_CREDS"

echo "[7e/8] assistant bridge secret + scoped policy + PERIODIC AppRole token (ASSIST-F-004, design/ui-redesign-2026-12/ASSIST-F-004-PLAN.md §2.2)"
# Same pattern as 7d. BRIDGE_TOKEN: the shared value the api presents on every bridge request; generated once and
# copied into idlezero-api (ASSISTANT_BRIDGE_TOKEN). CLAUDE_CODE_OAUTH_TOKEN is NOT generated here: the owner creates it
# with `claude setup-token` and adds it with a masked `vault kv patch`. Until then the bridge answers "unconfigured".
if [ ! -d /vault-assistant-bridge ]; then echo "  FATAL: /vault-assistant-bridge not mounted — compose wiring broken"; exit 1; fi
ensure_secret secret/idlezero-assistant-bridge BRIDGE_TOKEN 36 ""
kv_copy_once secret/idlezero-assistant-bridge BRIDGE_TOKEN secret/idlezero-api ASSISTANT_BRIDGE_TOKEN
vault policy write idlezero-assistant-bridge - <<'HCL'
path "secret/data/idlezero-assistant-bridge" { capabilities = ["read"] }
HCL
vault delete auth/approle/role/idlezero-assistant-bridge > /dev/null 2>&1 || true
vault write auth/approle/role/idlezero-assistant-bridge token_policies="idlezero-assistant-bridge" token_period=720h token_ttl=720h token_max_ttl=768h secret_id_ttl=0 secret_id_num_uses=0 > /dev/null
AB_ROLE_ID=$(vault read -field=role_id auth/approle/role/idlezero-assistant-bridge/role-id)
AB_SECRET_ID=$(vault write -f -field=secret_id auth/approle/role/idlezero-assistant-bridge/secret-id)
AB_CREDS=/vault-assistant-bridge/idlezero-assistant-bridge-token.txt
AB_CUR=$(sed -n 's/^SCOPED_TOKEN=//p' "$AB_CREDS" 2>/dev/null || true)
if [ -n "$AB_CUR" ] && vault token lookup "$AB_CUR" > /dev/null 2>&1; then
  echo "  scoped assistant-bridge token still valid — leaving it"
  AB_TOKEN="$AB_CUR"
else
  AB_TOKEN=$(vault write -field=token auth/approle/login role_id="$AB_ROLE_ID" secret_id="$AB_SECRET_ID")
  echo "  issued a scoped PERIODIC assistant-bridge token via AppRole (policy=idlezero-assistant-bridge)"
fi
{ echo "SCOPED_TOKEN=$AB_TOKEN"; echo "VAULT_ROLE_ID=$AB_ROLE_ID"; echo "VAULT_SECRET_ID=$AB_SECRET_ID"; } > "$AB_CREDS"
chgrp 0 "$AB_CREDS" 2>/dev/null || true
chmod 0640 "$AB_CREDS"
echo "  assistant-bridge scoped token written to $AB_CREDS"

echo "[7f/8] database keyfile + passwords, scoped policy + PERIODIC AppRole token (SEC-P1-006, ARCHITECTURE.md §8)"
# MongoDB requires a login. secret/idlezero-mongo is the ONE source of the replica-set keyfile and the three passwords;
# only the mongo-env job's own token can read it. The api and the gateway each get a COPY of their own password in
# their existing path, re-made equal to the source on every run, so database, source and copy cannot drift apart.
# The api can therefore never read the administrator password, the keyfile or the gateway's password, and vice versa.
if [ ! -d /vault-mongo ]; then echo "  FATAL: /vault-mongo not mounted — compose wiring broken"; exit 1; fi
seed_generated secret/idlezero-mongo KEYFILE 96 128          # 96 random bytes → 128 base64 characters (MongoDB allows 6–1024)
seed_generated secret/idlezero-mongo ROOT_PASSWORD 27 36
seed_generated secret/idlezero-mongo API_PASSWORD 27 36
seed_generated secret/idlezero-mongo GATEWAY_PASSWORD 27 36
# The database job reads only secret/idlezero-mongo, so it gets a COPY of the installation id there. A different id
# in that place is never overwritten: it means the database credentials belong to another installation.
kv_field_state secret/idlezero-mongo INSTALLATION_ID
if [ "$KV_STATE" = present ]; then
  [ "$KV_VALUE" = "$INSTALL_ID" ] || { KV_VALUE=; echo "  FATAL: secret/idlezero-mongo carries another installation id than $RECORD — nothing was changed"; exit 1; }
else
  kv_write_field secret/idlezero-mongo INSTALLATION_ID "$INSTALL_ID"
  echo "  seeded secret/idlezero-mongo.INSTALLATION_ID"
fi
KV_VALUE=
kv_field_state secret/idlezero-mongo API_PASSWORD
[ "$KV_STATE" = present ] || { echo "  FATAL: secret/idlezero-mongo.API_PASSWORD missing after seeding"; exit 1; }
kv_sync_field secret/idlezero-api MONGO_PASSWORD "$KV_VALUE"
kv_field_state secret/idlezero-mongo GATEWAY_PASSWORD
[ "$KV_STATE" = present ] || { echo "  FATAL: secret/idlezero-mongo.GATEWAY_PASSWORD missing after seeding"; exit 1; }
kv_sync_field secret/idlezero-gateway MONGO_PASSWORD "$KV_VALUE"
vault policy write idlezero-mongo - <<'HCL'
path "secret/data/idlezero-mongo" { capabilities = ["read"] }
HCL
vault delete auth/approle/role/idlezero-mongo > /dev/null 2>&1 || true
vault write auth/approle/role/idlezero-mongo token_policies="idlezero-mongo" token_period=720h token_ttl=720h token_max_ttl=768h secret_id_ttl=0 secret_id_num_uses=0 > /dev/null
MG_ROLE_ID=$(vault read -field=role_id auth/approle/role/idlezero-mongo/role-id)
MG_SECRET_ID=$(vault write -f -field=secret_id auth/approle/role/idlezero-mongo/secret-id)
MG_CREDS=/vault-mongo/idlezero-mongo-token.txt
MG_CUR=$(sed -n 's/^SCOPED_TOKEN=//p' "$MG_CREDS" 2>/dev/null || true)
if [ -n "$MG_CUR" ] && vault token lookup "$MG_CUR" > /dev/null 2>&1; then
  echo "  scoped mongo token still valid — leaving it"
  MG_TOKEN="$MG_CUR"
else
  MG_TOKEN=$(vault write -field=token auth/approle/login role_id="$MG_ROLE_ID" secret_id="$MG_SECRET_ID")
  echo "  issued a scoped PERIODIC mongo token via AppRole (policy=idlezero-mongo)"
fi
{ echo "SCOPED_TOKEN=$MG_TOKEN"; echo "VAULT_ROLE_ID=$MG_ROLE_ID"; echo "VAULT_SECRET_ID=$MG_SECRET_ID"; } > "$MG_CREDS"
chgrp 0 "$MG_CREDS" 2>/dev/null || true
chmod 0640 "$MG_CREDS"
echo "  mongo scoped token written to $MG_CREDS"

echo "[8/8] scoped api policy + PERIODIC AppRole token (defense-in-depth — the api never uses the ROOT token or a mount holding it)"
API_CREDS=/vault-api/idlezero-api-token.txt   # a SEPARATE mount: the api gets ONLY this, never the root/unseal keys file
# A LEAST-PRIVILEGE policy with TIGHT globs (codex): single-segment `+` matches EXACTLY orgs/<org>/accounts/<id> (not
# arbitrary nested paths), and only the capabilities the app uses — create/read/update on /data, delete on /metadata
# (= destroy-all-versions). No sys/, auth/, other mounts, list, or policy mgmt. Vault denies by default, so this IS the
# whole allow-list: a leaked api token can touch only the app's own account-secret paths + read its own boot config.
vault policy write idlezero-api - <<'HCL'
path "secret/data/idlezero-api"                { capabilities = ["read"] }
path "secret/data/idlezero-context-public"     { capabilities = ["read"] }
path "secret/data/orgs/+/accounts/+"       { capabilities = ["create", "read", "update"] }
path "secret/metadata/orgs/+/accounts/+"   { capabilities = ["delete"] }
HCL
# AppRole issuer (idempotent). token_period makes the token PERIODIC — renewable INDEFINITELY (the api's VaultClient
# renews it on a timer), so there is NO 32-day hard expiry / fail-closed. secret_id_ttl=0 + secret_id_num_uses=0 = the
# api's login credential never expires + is reusable, so a boot-time re-login (self-heal) always works.
vault auth list 2>/dev/null | grep -q "^approle/" || vault auth enable approle
# Recreate the role from a CLEAN slate: an AppRole role write MERGES (doesn't replace), so a stale field from an
# earlier definition (e.g. a too-large token_max_ttl) would linger and make Vault emit a WARNING — and `set -e` + the
# Vault CLI's non-zero exit on a warning would crash-loop this init. Deleting first guarantees exactly the fields below.
# token_max_ttl=768h == the mount's default max (not "greater than"), so no warning; the PERIODIC token renews forever
# regardless of max_ttl. Existing tokens survive a role delete (they outlive it), so this is safe to re-run.
vault delete auth/approle/role/idlezero-api > /dev/null 2>&1 || true
vault write auth/approle/role/idlezero-api token_policies="idlezero-api" token_period=720h token_ttl=720h token_max_ttl=768h secret_id_ttl=0 secret_id_num_uses=0 > /dev/null
ROLE_ID=$(vault read -field=role_id auth/approle/role/idlezero-api/role-id)
# Reuse a still-valid persisted token; else mint a fresh one. ALWAYS (re)write role_id + a fresh secret_id so the api
# can re-login at boot if its token ever expired (self-heal) — the login credential lives ONLY in the api's own mount.
# `|| true`: on a FRESH volume the creds file does not exist — busybox sed exits non-zero and `set -e` would
# kill the init here (same first-run crash class fixed on the gateway line, 2026-07-19; caught by the
# fresh-volume compose test).
CUR_SCOPED=$(sed -n 's/^SCOPED_TOKEN=//p' "$API_CREDS" 2>/dev/null || true)
SECRET_ID=$(vault write -f -field=secret_id auth/approle/role/idlezero-api/secret-id)
if [ -n "$CUR_SCOPED" ] && vault token lookup "$CUR_SCOPED" > /dev/null 2>&1; then
  echo "  scoped api token still valid — leaving it"
  SCOPED_TOKEN="$CUR_SCOPED"
else
  SCOPED_TOKEN=$(vault write -field=token auth/approle/login role_id="$ROLE_ID" secret_id="$SECRET_ID")
  echo "  issued a scoped PERIODIC api token via AppRole (policy=idlezero-api)"
fi
# Write the api's scoped material to its OWN mount (group-0 readable so the api at gid 0 can read it; NOT world). The
# ROOT token + unseal keys stay ONLY in $CREDS (vault-credentials), which the api does NOT mount.
{ echo "SCOPED_TOKEN=$SCOPED_TOKEN"; echo "VAULT_ROLE_ID=$ROLE_ID"; echo "VAULT_SECRET_ID=$SECRET_ID"; } > "$API_CREDS"
chgrp 0 "$API_CREDS" 2>/dev/null || true
chmod 0640 "$API_CREDS"
sed -i '/^SCOPED_TOKEN=/d' "$CREDS" 2>/dev/null || true   # strip any legacy scoped token from the root keys file
echo "  api scoped token written to $API_CREDS (root/unseal NOT in the api's mount)"
# The store is complete for this installation; from now on the database start script may initialise an empty database.
if [ "$TICKET_STAGE" = authorised ]; then
  ticket_write "$INSTALL_ID" store-done
  echo "  installation ticket: store-done"
fi
echo "=== done ==="
