#!/usr/bin/env bash
# One-command "done" gate: lint + build + unit tests (no DB needed).
#
# Steps run with BOUNDED parallelism. They are mutually independent: `api test` (jest) and
# `web test` (vitest) run from TS SOURCE, not from build output, and @idlezero/contracts is
# consumed as source (exports ./src/index.ts, no dist), so no step needs another step's
# artifact. Concurrency is gated by core count so a many-core dev box runs several steps at
# once (~53% faster) while a small CI runner stays effectively serial and never over-subscribes.
# Each step's elapsed time is printed (VERIFY_TIMING=0 to silence) so the "done" envelope stays
# MEASURED, not guessed (owner efficiency ask 2026-07-23).
#   VERIFY_JOBS=N          max concurrent steps (positive integer)
#   VERIFY_TEST_WORKERS=N  per-suite worker cap, applied to BOTH jest and vitest
#   VERIFY_LOG_DIR=path    evidence parent (default .verify-logs); each run has its own directory
#
# The e2e suite is separate (it needs the test DB) — see CLAUDE.md.
set -uo pipefail
cd "$(dirname "$0")/.."

# Ensure the corepack Yarn 4 shim wins over any system yarn (this host has yarn 1.x at /usr/bin; the corepack shim is in
# ~/.local/bin). Harmless where that dir is absent (CI/Docker put corepack's yarn on PATH the normal way).
export PATH="$HOME/.local/bin:$PATH"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

CORES="$( { command -v nproc >/dev/null 2>&1 && nproc; } || echo 4 )"
# Concurrency gate: plenty of cores → run the heavy steps together; few cores (CI) → serial,
# so we never spawn more test workers than the box can run (that thrash is what makes the web
# suite flake — see vite.config.ts). Test-worker cap per suite is bounded the same way.
if   [ "$CORES" -ge 12 ]; then DEF_JOBS=4
elif [ "$CORES" -ge 6  ]; then DEF_JOBS=2
else                            DEF_JOBS=1
fi
if [ "$CORES" -ge 8 ]; then DEF_TCAP=8; else DEF_TCAP="$CORES"; fi
JOBS="${VERIFY_JOBS:-$DEF_JOBS}"
TCAP="${VERIFY_TEST_WORKERS:-$DEF_TCAP}"

# Validate the overrides BEFORE launching anything. Without this an unparseable value makes the
# `-ge` test error out and — since there is no `set -e` — execution continues UNTHROTTLED, quietly
# recreating the over-subscription this script exists to avoid (codex review 2026-07-23).
is_posint() { case "${1:-}" in ''|*[!0-9]*) return 1;; esac; [ "$1" -ge 1 ]; }
is_posint "$JOBS" || { echo "✗ VERIFY_JOBS must be a positive integer (got '$JOBS')"; exit 2; }
is_posint "$TCAP" || { echo "✗ VERIFY_TEST_WORKERS must be a positive integer (got '$TCAP')"; exit 2; }
command -v setsid >/dev/null 2>&1 || { echo "✗ verify requires setsid to isolate and cancel its own steps"; exit 2; }

umask 077
keep="${VERIFY_LOG_DIR:-.verify-logs}"
mkdir -p "$keep" || { echo "✗ cannot create verify evidence directory"; exit 2; }
WORK="$(mktemp -d "$keep/verify-run-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")" || exit 2
WORK="$(cd "$WORK" && pwd -P)"
labels=(lint old-names realm-split kc-env build api-types api-unit web-unit gateway-unit vaultboot-unit scripts-unit)
evidence_finalized=0
interrupted=0
on_exit() {
  local code=$?
  trap - EXIT
  if [ "$evidence_finalized" -eq 0 ]; then
    local state=incomplete
    [ "$interrupted" -eq 1 ] && state=interrupted
    node scripts/verify-evidence.mjs finish "$WORK" "$state" "$code" || true
    [ "$code" -ne 0 ] || code=1
  fi
  exit "$code"
}
on_signal() {
  trap - INT TERM
  interrupted=1
  # Query live shell-owned jobs; old completed PIDs could have been reused during a long run.
  local active=()
  mapfile -t active < <(jobs -pr)
  for p in "${active[@]}"; do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null
  exit 130
}
trap on_exit EXIT
trap on_signal INT TERM
echo "▶ verify evidence: $WORK/"
node scripts/verify-evidence.mjs start "$WORK" "$JOBS" "$TCAP" "${labels[@]}" || exit 2

# launch <label> <cmd...> — start the step in the background, throttled to at most $JOBS at a
# time. Each job writes its output to "$WORK/<label>.log" and a "<rc> <seconds>" record to
# "$WORK/<label>.status", written to a temp file and renamed so a reader can never see a partial
# record (a truncated "0 " could otherwise read as green). With JOBS=1 this is fully serial (CI-safe).
running=0
launch() {
  local label="$1"; shift
  (
    # Each workload owns a process group: killing only this wrapper leaves Jest/Yarn children alive.
    # Cancel ONLY that owned group, give TERM a bounded grace period, then reap its leader.
    child=""
    stop_step() {
      trap '' INT TERM
      if [ -n "$child" ]; then
        kill -TERM -- "-$child" 2>/dev/null || kill -TERM "$child" 2>/dev/null || true
        for ((attempt=0; attempt<20; attempt++)); do
          kill -0 -- "-$child" 2>/dev/null || break
          sleep 0.05
        done
        kill -KILL -- "-$child" 2>/dev/null || true
        wait "$child" 2>/dev/null || true
      fi
      exit 130
    }
    trap stop_step INT TERM
    s=$(date +%s.%N)
    setsid /bin/bash -c 'WORK="$1"; shift; "$@"' verify-step "$WORK" "$@" >"$WORK/$label.log" 2>&1 &
    child=$!
    if wait "$child"; then rc=0; else rc=$?; fi
    e=$(date +%s.%N)
    printf '%d %s\n' "$rc" "$(awk "BEGIN{printf \"%.1f\", $e - $s}")" >"$WORK/$label.status.tmp" \
      && mv -f "$WORK/$label.status.tmp" "$WORK/$label.status"
  ) &
  running=$((running + 1))
  if [ "$running" -ge "$JOBS" ]; then wait -n 2>/dev/null || wait; running=$((running - 1)); fi
}

# read_status <label> — sets $rc/$dur. Anything unreadable, missing, or not a well-formed record
# is treated as FAILURE, so a step that died without recording can never pass as green.
read_status() {
  rc=""; dur=""
  read -r rc dur <"$WORK/$1.status" 2>/dev/null || true
  case "$rc" in ''|*[!0-9]*) rc=1; dur="${dur:-?}";; esac
  [ -n "$dur" ] || { rc=1; dur="?"; }
}

wall_start=$(date +%s.%N)
echo "▶ verify: ${JOBS} concurrent step(s), test-worker cap ${TCAP} (cores=${CORES}) ..."
launch "lint"        yarn lint
# OSS-P2-005: after the rename, no tracked file may carry an old package scope or an old installation name again,
# except on a line that keeps it on purpose (the marker rename-keep: refusals of old data, the move tool).
launch "old-names"   bash -c 'node scripts/rename-package-scope.mjs --check && node scripts/rename-installation-names.mjs --check'
launch "realm-split" node infra/keycloak/check-realm-split.mjs
launch "kc-env"      sh infra/keycloak/wrappers/decode-env.test.sh
launch "build"       yarn build
# The API's own build leaves out `test/`, so a changed signature used to surface only an hour into the end-to-end run
# (twice during OSS-P2-005). This type-checks source and tests together.
launch "api-types"   yarn workspace @idlezero/api exec tsc -p tsconfig.test.json
launch "api-unit"    yarn workspace @idlezero/api test --maxWorkers="$TCAP"
launch "web-unit"    yarn workspace @idlezero/web test --maxWorkers="$TCAP"
# GW-5/codex (2026-07-26): the GATEWAY suite was never in the blocking path — ~95 tests, including the machine-route
# classifier and the ip-allowlist parity gate, could go red without failing verify. A gate outside the blocking path
# is not a gate (§1.3 "documentation ≠ enforcement").
launch "gateway-unit" yarn workspace @idlezero/gateway test --maxWorkers="$TCAP"
launch "vaultboot-unit" yarn workspace @idlezero/vault-boot test --maxWorkers="$TCAP"
# The scripts/ tests were written and then never run by anything — the same "a gate outside the blocking path is
# not a gate" shape as process-gate and the gateway suite above. dependency-audit.test.mjs pins F09 (a CI audit that
# reported success when the scan never ran); stripe-dev-seed.test.mjs had been orphaned since it was written.
launch "scripts-unit" node --test scripts/dependency-audit.test.mjs scripts/dependency-security.test.mjs scripts/braces-depth-guard.test.mjs scripts/stripe-dev-seed.test.mjs scripts/migrate-gateway-sessions.test.mjs scripts/backfill-managed-usage.test.mjs scripts/cloud-release-preflight.test.mjs scripts/connection-cohort-report.test.mjs scripts/verify.test.mjs scripts/e2e-cleanup.test.mjs scripts/aws-identity/renew-certificate.test.mjs
wait
wall_end=$(date +%s.%N)
wall=$(awk "BEGIN{printf \"%.1f\", $wall_end - $wall_start}")

fail=0
if [ "${VERIFY_TIMING:-1}" != "0" ]; then
  echo
  # NOTE: per-step times are ELAPSED UNDER CONCURRENCY — with JOBS>1 the steps compete for CPU, so
  # an individual figure is NOT comparable to the same step measured serially. Only `wall-clock`
  # is comparable across runs (codex review 2026-07-23).
  printf '  %-12s %9s  %s\n' "STEP" "ELAPSED" "RESULT"
fi
for label in "${labels[@]}"; do
  read_status "$label"
  if [ "$rc" = "0" ]; then
    [ "${VERIFY_TIMING:-1}" != "0" ] && printf '  %-12s %8ss  ok\n' "$label" "$dur"
  else
    [ "${VERIFY_TIMING:-1}" != "0" ] && printf '  %-12s %8ss  FAILED (rc=%s)\n' "$label" "$dur" "$rc"
    fail=1
  fi
done
if [ "${VERIFY_TIMING:-1}" != "0" ]; then
  printf '  %-12s %8ss  <- the comparable number (steps above ran concurrently)\n' "wall-clock" "$wall"
fi

# Every run keeps its full logs, statuses and manifest, including successful and interrupted runs.
# A prior failure can never become the apparent evidence for a later success. Nothing is deleted or overwritten.
if [ "$fail" -ne 0 ]; then
  for label in "${labels[@]}"; do
    read_status "$label"
    [ "$rc" != "0" ] && { echo; echo "── $label output (tail) ──"; tail -25 "$WORK/$label.log" 2>/dev/null || echo "(no output captured — the step died before writing a log)"; }
  done
fi

# Runtime-parity warn (owner gap 2026-07-04): "green in the repo" ≠ "visible in the running
# instance". Best-effort, NEVER fails the build — it makes staleness VISIBLE so the wave report
# can't skip the sync-or-disclose step silently (repo CLAUDE.md DoD).
if command -v docker >/dev/null 2>&1; then
  for svc in web api; do
    cid=$(docker ps -q --filter "name=idlezero-${svc}-1" 2>/dev/null | head -1)
    [ -z "$cid" ] && continue
    img_raw=$(docker inspect "$cid" --format '{{.Image}}' 2>/dev/null | xargs -r docker inspect --format '{{.Created}}' 2>/dev/null)
    img_created=$(date -u -d "$img_raw" '+%Y-%m-%dT%H:%M:%S' 2>/dev/null) # normalize to UTC — docker reports a local offset
    # Only files that actually SHIP. Tests live under src/ but never reach the bundle, so counting them made the check
    # fire on every test edit — a warning that cries wolf gets ignored, which costs exactly the visibility this exists
    # to provide (observed 2026-07-27: the web warning persisted with no shippable change at all).
    newest_src=$(find "packages/${svc}/src" \( -name '*.ts' -o -name '*.tsx' \) \
      ! -name '*.test.ts' ! -name '*.test.tsx' ! -name '*.spec.ts' ! -name '*.spec.tsx' \
      ! -name '*.gatelib.ts' ! -path "packages/${svc}/src/test/*" 2>/dev/null | xargs -r ls -t 2>/dev/null | head -1)
    [ -z "$newest_src" ] && continue
    src_mtime=$(date -u -r "$newest_src" '+%Y-%m-%dT%H:%M:%S' 2>/dev/null)
    if [ -n "$img_created" ] && [ -n "$src_mtime" ] && [ "$src_mtime" \> "$img_created" ]; then
      echo "⚠ runtime-parity: the running '${svc}' container image (${img_created}Z) is OLDER than ${newest_src} (${src_mtime}Z) — rebuild (docker compose build ${svc} && docker compose up -d ${svc}) or disclose staleness in the wave report."
    fi
  done
fi

# Finalization is part of the gate: incomplete evidence or source drift cannot print green.
node scripts/verify-evidence.mjs finish "$WORK" completed "$fail" || fail=1
evidence_finalized=1
echo "── full step logs and manifest: $WORK/ ──"
if [ "$fail" -eq 0 ]; then
  echo "✓ verify green (lint + build + unit). Run e2e separately — it needs the test DB."
else
  echo "✗ verify FAILED — fix before declaring done."
fi
exit "$fail"
