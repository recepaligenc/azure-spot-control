#!/usr/bin/env bash
# Boot an already-built API image without source mounts or any application infrastructure.
# Usage: CI_API_IMAGE=idlezero-api:ci scripts/ci-api-image-smoke.sh [--dry-run]
# Optional: CI_SMOKE_TIMEOUT_SECONDS (30..900), CI_SMOKE_ARTIFACT_DIR (artifact parent).
set -euo pipefail

smoke_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
smoke_timeout="${CI_SMOKE_TIMEOUT_SECONDS:-240}"
[[ "$smoke_timeout" =~ ^[0-9]+$ ]] && (( smoke_timeout >= 30 && smoke_timeout <= 900 )) || {
  echo 'CI_SMOKE_TIMEOUT_SECONDS must be an integer between 30 and 900' >&2
  exit 2
}
[[ $# -eq 0 || ( $# -eq 1 && "$1" == --dry-run ) ]] || {
  echo "Usage: $0 [--dry-run]" >&2
  exit 2
}

smoke_run_id="$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
[[ ${#smoke_run_id} -eq 16 ]] || exit 2
smoke_project="idlezero-api-smoke-${smoke_run_id}"
export CI_API_IMAGE="${CI_API_IMAGE:-idlezero-api:ci}"
smoke_compose=(docker compose --env-file /dev/null --project-directory "$smoke_root"
  --project-name "$smoke_project" --file "$smoke_root/docker-compose.ci-smoke.yml")

if [[ "${1:-}" == --dry-run ]]; then
  "${smoke_compose[@]}" config
  exit 0
fi

smoke_artifacts="${CI_SMOKE_ARTIFACT_DIR:-${RUNNER_TEMP:-/tmp}/api-image-smoke}/$smoke_project"
mkdir -p "$smoke_artifacts"
smoke_deadline=$((SECONDS + smoke_timeout))
smoke_owned=0
smoke_api_id=''

# Every Docker operation consumes the same total budget; a hung daemon or exec cannot
# evade the wait-loop timeout. Cleanup has its own small budget after that expires.
bounded() {
  local remaining=$((smoke_deadline - SECONDS))
  if (( remaining <= 0 )); then
    echo "API image smoke exceeded ${smoke_timeout}s" >&2
    return 124
  fi
  timeout --signal=TERM --kill-after=5s "${remaining}s" "$@"
}
dc() { bounded "${smoke_compose[@]}" "$@"; }

cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if (( smoke_owned )); then
    timeout 15s "${smoke_compose[@]}" ps --all >"$smoke_artifacts/containers.txt" 2>&1 || true
    timeout 15s "${smoke_compose[@]}" logs --no-color --timestamps >"$smoke_artifacts/compose.log" 2>&1 || true
    if [[ -n "$smoke_api_id" ]]; then
      timeout 10s docker inspect --format '{{json .State}} restartCount={{.RestartCount}} image={{.Image}}' \
        "$smoke_api_id" >"$smoke_artifacts/api-state.txt" 2>&1 || true
    fi
    # Only this randomly named project's containers/network/anonymous volumes.
    if ! timeout 30s "${smoke_compose[@]}" down --volumes --remove-orphans >"$smoke_artifacts/cleanup.log" 2>&1; then
      echo "Smoke cleanup failed for $smoke_project; see $smoke_artifacts/cleanup.log" >&2
      result=1
    fi
  fi
  printf '%s\n' "$result" >"$smoke_artifacts/exit-code.txt"
  echo "API image smoke artifacts: $smoke_artifacts"
  if (( result != 0 )) && [[ -f "$smoke_artifacts/compose.log" ]]; then
    tail -n 100 "$smoke_artifacts/compose.log" >&2
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Resolve the tag once. Even a concurrent rebuild cannot change the tested artifact.
CI_API_IMAGE="$(bounded docker image inspect --format '{{.Id}}' "$CI_API_IMAGE")"
export CI_API_IMAGE
printf '%s\n' "$CI_API_IMAGE" >"$smoke_artifacts/image-id.txt"
dc config >"$smoke_artifacts/compose-config.yml"
existing="$(bounded docker ps --all --quiet --filter "label=com.docker.compose.project=$smoke_project")"
[[ -z "$existing" ]] || { echo 'Refusing to reuse an existing smoke project' >&2; exit 1; }
smoke_owned=1
dc up --detach mongo vault >"$smoke_artifacts/start-dependencies.log" 2>&1

until dc exec -T mongo mongosh --quiet --eval 'quit(db.adminCommand({ping:1}).ok === 1 ? 0 : 1)' >/dev/null 2>&1; do
  (( SECONDS < smoke_deadline )) || exit 124
  sleep 2
done
dc exec -T mongo mongosh --quiet --eval \
  'rs.initiate({_id:"smoke",members:[{_id:0,host:"mongo:27017"}]})' >"$smoke_artifacts/mongo-init.json"
until dc exec -T mongo mongosh --quiet --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)' >/dev/null 2>&1; do
  (( SECONDS < smoke_deadline )) || exit 124
  sleep 2
done
until dc exec -T vault vault status >/dev/null 2>&1; do
  (( SECONDS < smoke_deadline )) || exit 124
  sleep 2
done

# Seed only disposable platform values. Cloud/payment secrets are deliberately absent.
dc exec -T vault sh -eu -c '
  vault kv put secret/idlezero-api \
    SESSION_SECRET=ci-smoke-session-secret-0000000000000000 \
    CSRF_SECRET=ci-smoke-csrf-secret-0000000000000000000 \
    COOKIE_SECRET=ci-smoke-cookie-secret-00000000000000000 \
    SECRETS_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    ADMIN_PASSWORD=Ci-Smoke-Only-Password-123456 >/dev/null
  vault policy write ci-api-smoke - >/dev/null <<POLICY
path "secret/data/idlezero-api" { capabilities = ["read"] }
path "secret/data/idlezero-context-public" { capabilities = ["read"] }
POLICY
  vault token create -id=ci-smoke-api-only -policy=ci-api-smoke -no-default-policy -ttl=20m >/dev/null
' >"$smoke_artifacts/vault-seed.log" 2>&1
dc up --detach --no-deps api >"$smoke_artifacts/start-api.log" 2>&1
smoke_api_id="$(dc ps --all --quiet api)"
[[ -n "$smoke_api_id" ]] || { echo 'The API container was not created' >&2; exit 1; }
[[ "$(bounded docker inspect --format '{{.Image}}' "$smoke_api_id")" == "$CI_API_IMAGE" ]] || exit 1
[[ "$(bounded docker inspect --format '{{len .Mounts}}' "$smoke_api_id")" == 0 ]] || {
  # tmpfs /tmp is expected; bind/volume source mounts are never allowed.
  mounts="$(bounded docker inspect --format '{{range .Mounts}}{{println .Type}}{{end}}' "$smoke_api_id")"
  [[ "${mounts//$'\n'/}" == tmpfs ]] || { echo 'Unexpected API filesystem mount' >&2; exit 1; }
}

wait_healthy() {
  local label="$1" state
  while true; do
    state="$(bounded docker inspect --format '{{.State.Status}} {{.RestartCount}}' "$smoke_api_id")"
    [[ "$state" == 'running 0' ]] || { echo "API stopped/restarted unexpectedly: $state" >&2; return 1; }
    if dc exec -T api node -e '
      fetch("http://127.0.0.1:3000/api/health", {signal:AbortSignal.timeout(3000)})
        .then(async r => { const h = await r.json(); if (!r.ok || h.status !== "ok" || h.db !== "up") throw Error("API/Mongo unhealthy"); console.log(JSON.stringify(h)); })
        .catch(e => { console.error(e.message); process.exitCode = 1; });
    ' >"$smoke_artifacts/health-$label.json" 2>"$smoke_artifacts/health-$label-error.log"; then
      return 0
    fi
    (( SECONDS < smoke_deadline )) || return 124
    sleep 2
  done
}

wait_healthy initial
# A 200 from a stale DB handle is not enough: exercise Mongo from the production image,
# and check the user which AppModule's real bootstrap seeded using the Vault password.
dc exec -T api node -e '
  const {MongoClient}=require("mongodb");
  (async()=>{
    const c=new MongoClient(process.env.MONGO_URI); await c.connect();
    try {
      const d=c.db(process.env.MONGO_DB); await d.command({ping:1});
      if(await d.collection("users").countDocuments({username:"ci-image-smoke-admin"})!==1) throw Error("AppModule admin seed missing/duplicated");
      await d.createCollection("ci_image_smoke_transaction");
      const s=c.startSession();
      try { await s.withTransaction(async()=>{ await d.collection("ci_image_smoke_transaction").insertOne({_id:"probe"},{session:s}); }); }
      finally { await s.endSession(); }
      if(await d.collection("ci_image_smoke_transaction").countDocuments({_id:"probe"})!==1) throw Error("Replica-set transaction was not committed");
      console.log(JSON.stringify({database:d.databaseName,ping:true,adminSeed:true,transaction:true}));
    } finally { await c.close(); }
  })().catch(e=>{console.error(e.message);process.exitCode=1;});
' >"$smoke_artifacts/mongo-proof.json"
dc logs --no-color api >"$smoke_artifacts/api-bootstrap.log"
grep -Eq 'Loaded [1-9][0-9]* secret\(s\) from Vault' "$smoke_artifacts/api-bootstrap.log" || {
  echo 'The real main entrypoint did not report loading Vault secrets' >&2
  exit 1
}

started_before="$(bounded docker inspect --format '{{.State.StartedAt}}' "$smoke_api_id")"
dc restart --no-deps api >"$smoke_artifacts/restart.log" 2>&1
[[ "$(bounded docker inspect --format '{{.State.StartedAt}}' "$smoke_api_id")" != "$started_before" ]] || exit 1
wait_healthy restarted
for i in 1 2 3; do
  sleep 2
  wait_healthy "stable-$i"
done
echo "PASS: $CI_API_IMAGE booted from Vault, connected to an isolated Mongo replica set, and survived restart."
