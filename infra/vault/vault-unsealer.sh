#!/bin/sh
# ============================================================
# VAULT AUTO-UNSEALER — continuous monitor (mirrors the ai-platform auth-vault-unsealer).
# Vault SEALS itself at rest (encrypted); this sidecar watches the seal status and re-unseals with the 3 stored
# keys whenever it finds Vault sealed (on boot or after a restart) — so the sealed store survives restarts without
# a human running `vault operator unseal` each time. The keys live on the credentials volume written by vault-init.
# ============================================================
export VAULT_ADDR=http://vault:8200
CREDS=/vault-credentials/idlezero-vault-keys.txt

echo "=== spot vault auto-unsealer ==="
echo "waiting for credentials..."
while [ ! -f "$CREDS" ]; do sleep 2; done
. "$CREDS"
echo "credentials loaded"

while true; do
  STATUS=$(vault status -format=json 2>/dev/null || echo '{"sealed":true}')
  SEALED=$(echo "$STATUS" | grep -o '"sealed":[^,}]*' | head -1 | cut -d':' -f2 | tr -d ' ')
  [ -z "$SEALED" ] && SEALED="true"

  if [ "$SEALED" = "true" ]; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] sealed → unsealing..."
    vault operator unseal "$UNSEAL_KEY_1" > /dev/null 2>&1 || true
    vault operator unseal "$UNSEAL_KEY_2" > /dev/null 2>&1 || true
    vault operator unseal "$UNSEAL_KEY_3" > /dev/null 2>&1 || true
    sleep 2
    NEW=$(vault status -format=json 2>/dev/null | grep -o '"sealed":[^,}]*' | cut -d':' -f2 | tr -d ' ')
    [ "$NEW" = "false" ] && echo "  ✓ unsealed" || echo "  ✗ retry next tick"
  fi
  sleep 30
done
