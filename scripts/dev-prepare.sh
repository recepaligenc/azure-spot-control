#!/usr/bin/env bash
# Prepare the host-run dev environment (VS Code "Run All" → API preLaunchTask). Everything the host API needs to
# boot cleanly, each step BOUNDED and FAIL-LOUD — so a stuck infra surfaces an error instead of hanging the launch
# forever (which left only Vite up → blank screen). Idempotent; safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."

VAULT_PORT="${VAULT_HOST_PORT:-6503}"
MONGO_PORT="${MONGO_HOST_PORT:-6502}"

die() { echo "✗ dev-prepare: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# corepack yarn (the host PATH yarn is the old 1.x); fall back to plain docker if corepack is absent.
have docker || die "docker not found — start Docker and retry"

echo "▶ infra up (Mongo + Vault) — stopping any prod AND dev app containers first so host ports 6500/6501 are free…"
docker compose stop web api >/dev/null 2>&1 || true
# web-dev/api-dev live in the dev overlay and ALSO publish 6500/6501 (codex R1-MINOR) — stop them too.
docker compose -f docker-compose.yml -f docker-compose.dev.yml stop web-dev api-dev >/dev/null 2>&1 || true
# mongo-env + db-init (SEC-P1-006): the database needs a login; db-init creates the users from Vault's passwords.
docker compose up -d db vault vault-permission-fix vault-init vault-unsealer mongo-env db-init >/dev/null \
  || die "docker compose up (infra) failed — is the Docker daemon running? On a NEW installation run 'docker compose run --rm bootstrap' once first; the reason is in: docker compose logs vault-init"

# 1) Mongo primary (transactions need the single-node replica set to elect). Bounded ~60s.
echo "▶ waiting for Mongo primary on 127.0.0.1:${MONGO_PORT}…"
for i in $(seq 1 30); do
  # `hello` needs no login (SEC-P1-006); rs.status() now does.
  if docker compose exec -T db mongosh --quiet --norc --eval 'quit(db.hello().isWritablePrimary?0:1)' >/dev/null 2>&1; then
    ok_mongo=1; break
  fi
  sleep 2
done
[ "${ok_mongo:-}" = 1 ] || die "Mongo did not become primary in ~60s (check: docker compose logs db)"

# 1b) Database users (SEC-P1-006): the host API logs in as idlezero_api2, so db-init must have FINISHED. Bounded ~150s.
DBI=$(docker compose ps -aq db-init 2>/dev/null | head -1) || true
[ -n "${DBI:-}" ] || die "db-init container not found in THIS compose project"
[ "$(timeout 150 docker wait "$DBI" 2>/dev/null || echo timeout)" = 0 ] \
  || die "db-init did not complete — the database users are not in place (check: docker compose logs db-init)"

# 2) Vault unsealed (the unsealer runs as its own container; just wait for a 200 health). Bounded ~60s.
echo "▶ waiting for Vault unsealed on 127.0.0.1:${VAULT_PORT}…"
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${VAULT_PORT}/v1/sys/health" 2>/dev/null || echo 000)
  [ "$code" = 200 ] && { ok_vault=1; break; }
  sleep 2
done
[ "${ok_vault:-}" = 1 ] || die "Vault not unsealed in ~60s (last health=$code; check: docker compose logs vault vault-unsealer)"

# 3) Export the SCOPED api token from the vault volume to a host file (gitignored) for VAULT_CREDENTIALS_FILE.
#    Volume is derived from THIS compose project's vault-init mount (codex R1-MAJOR2: a bare `grep _vault-api-token$`
#    could pick another project's volume). The write is private + atomic (codex R1-MAJOR1): 0700 dir, umask 077,
#    temp-then-mv, never following a symlink.
echo "▶ exporting the scoped Vault token…"
VI=$(docker compose ps -aq vault-init 2>/dev/null | head -1) || true
[ -n "${VI:-}" ] || die "vault-init container not found in THIS compose project (run infra once first)"
VOL=$(docker inspect "$VI" --format '{{range .Mounts}}{{if eq .Destination "/vault-api"}}{{.Name}}{{end}}{{end}}' 2>/dev/null)
[ -n "${VOL:-}" ] || die "could not resolve this project's vault-api-token volume from vault-init's mounts"
umask 077
install -d -m 700 .vault
DEST=.vault/idlezero-api-token.txt
[ -L "$DEST" ] && die "$DEST is a symlink — refusing to write through it"
for i in $(seq 1 15); do
  if docker run --rm -v "${VOL}:/v:ro" alpine sh -c 'test -s /v/idlezero-api-token.txt' >/dev/null 2>&1; then
    tmp=$(mktemp .vault/.tok.XXXXXX)
    docker run --rm -v "${VOL}:/v:ro" alpine cat /v/idlezero-api-token.txt > "$tmp"
    chmod 600 "$tmp"; mv -f "$tmp" "$DEST"
    break
  fi
  sleep 2
done
grep -q '^SCOPED_TOKEN=' "$DEST" 2>/dev/null \
  || die "scoped token not present yet (vault-init may still be seeding — check: docker compose logs vault-init)"

echo "✓ dev-prepare ready — Mongo primary · Vault unsealed (:${VAULT_PORT}) · scoped token exported. Start the API."
