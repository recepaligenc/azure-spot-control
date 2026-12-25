#!/usr/bin/env bash
# Run the api e2e suite in a database NOBODY ELSE IS USING.
#
# WHY THIS EXISTS. The multi-tenant isolation specs call `dropDatabase()`, so two concurrent runs against one
# database delete each other's data mid-flight. The result is not a subtle flake: it is a hundred-plus failures
# across most suites, every one of them a login returning 500, which reads exactly like a catastrophic regression
# and is not one. I did it THREE TIMES in a single session — twice by starting a second envelope while one was
# running, once by editing files under a run.
#
# The fix that had been tried before was discipline ("never run two at once") and then a pre-flight process count.
# Neither is a gate: the count told me two were running and I started anyway, which is the difference between a
# diagnostic and a mechanism. A per-run database name removes the shared resource instead of asking people to be
# careful around it, so a second run is simply harmless (2026-08-31).
#
# AND A SECOND HAZARD THE PER-RUN DATABASE DOES NOT TOUCH: EDITING THE SOURCE WHILE A RUN IS IN FLIGHT.
# The header above lists it as one of the three incidents ("once by editing files under a run") and then fixes
# only the concurrency half. It happened AGAIN on 2026-09-19: thirteen suites failed to compile on a symbol that
# had already been corrected, because the run was reading a tree that no longer existed by the time it finished.
# The failure is worse than a flake — it looks exactly like a real regression, and a PASS earned the same way
# would look exactly like a real pass while proving nothing about the code that is now on disk.
# So the run FINGERPRINTS the source at the start and again at the end, and a tree that moved makes the result
# INVALID rather than pass or fail. Prose asking people to be careful had four chances; this is a mechanism.
#
# Usage: scripts/e2e.sh [jest args...]
set -euo pipefail

# The repository root, from THIS script's own location — never from the caller's cwd (independent pass T-F2,
# 2026-09-24). The fingerprint below used relative paths and swallowed find's errors, so running the script from
# packages/api (which `yarn workspace` tolerates) measured nothing: the "the tree changed under the run" gate could
# not fire, silently, from any directory but one.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

export PATH="$HOME/.local/bin:$PATH"           # the corepack yarn 4 shim; /usr/bin/yarn is 1.x on this host
export SESSION_SECRET="${SESSION_SECRET:-test-session-secret-at-least-32-characters-long-xx}"
export NODE_ENV=test
export E2E_MONGO_REQUIRED=1                     # a disconnected Mongo fails LOUDLY rather than silently skipping
export E2E_LOCAL_MONGO_PORT="${E2E_LOCAL_MONGO_PORT:-27018}"
case "$E2E_LOCAL_MONGO_PORT" in 27018|27019) ;; *) echo "e2e: unsupported isolated local Mongo port" >&2; exit 2 ;; esac
export MONGO_URI="${MONGO_URI:-mongodb://localhost:${E2E_LOCAL_MONGO_PORT}/idlezero_test?directConnection=true}"
# UNIQUE per run. MongoService selects the database from MONGO_DB, not from the URI path.
#
# pid+epoch alone is unique on ONE host and not across CI agents sharing a Mongo: two machines can hold the same
# pid in the same second (review, 2026-08-31). A random 64-bit run id is PROBABILISTICALLY unique wherever it
# runs — collision-resistant, not mathematically unique, and the difference is worth writing down rather than
# claiming the stronger thing. The reserved `idlezero_e2e_` prefix is what a future sweep would key on.
E2E_RUN_ID="$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
# Fail rather than silently fall back to a shared name: a run without its own database is the hazard this exists
# to remove, and a quiet degradation would restore it at exactly the wrong moment.
[ "${#E2E_RUN_ID}" -eq 16 ] || { echo "could not generate a run id" >&2; exit 1; }
export MONGO_DB="${MONGO_DB_OVERRIDE:-idlezero_e2e_${E2E_RUN_ID}}"

echo "e2e database: ${MONGO_DB}"
cleanup() {
  rm -f "${FP_COUNT:-}" 2>/dev/null || true   # the fingerprint's scratch file (see the single-trap note below)
  # BEST-EFFORT, not lifecycle management: a SIGKILL or a dead CI agent leaks one. That is acceptable while Mongo
  # is a disposable local container — a leaked database costs disk there and nothing else. On a SHARED, long-lived
  # Mongo it would accumulate, and the answer is a janitor keyed on the `idlezero_e2e_` prefix with creation
  # metadata, never a decision from age or pid alone (review, 2026-08-31). Recorded rather than pre-built.
  # Every database THIS RUN created. The suites now run one database PER JEST WORKER (see test/jest-e2e.setup.ts),
  # so the run owns `${MONGO_DB}` and `${MONGO_DB}_w1`, `_w2`, … — a set, not a single name.
  #
  # Matching by prefix is safe ONLY because the prefix contains this run's own random id: it can take nothing but
  # this run's databases. A match on the bare `idlezero_e2e_` prefix would take somebody else's run with it, which
  # is why the id is in the name at all.
  #
  # AND ONLY THOSE (same-model falsification T5, 2026-09-22). Two ways this used to delete what it did not create:
  #  · MONGO_DB_OVERRIDE puts a caller's name in place of the random one, so the prefix no longer carries this run's
  #    id — `MONGO_DB_OVERRIDE=idlezero` dropped `idlezero` itself and every concurrent `idlezero_e2e_<id>` run. An
  #    overridden database belongs to whoever named it: it is never dropped here, and the run says so.
  #  · the match was a bare PREFIX. It is now the exact name plus its per-worker `_w<n>` namespace and reserved fixture suffixes, never an arbitrary prefix.
  # And it only ever acts on the local test container: a MONGO_URI pointing anywhere else is not cleaned (and not
  # touched in the wrong place), which is reported rather than implied.
  # The host:port, whatever shape the URI takes: with or without a trailing slash, with a query, with credentials.
  # A `case` on `mongodb://localhost:27018/*` alone missed all three and silently cleaned nothing (T-F8, 2026-09-24).
  local hostport="${MONGO_URI#mongodb://}"
  hostport="${hostport#*@}"      # drop credentials
  hostport="${hostport%%/*}"      # drop the path
  hostport="${hostport%%\?*}"     # drop a query on a path-less URI
  case "$hostport" in
    localhost:"$E2E_LOCAL_MONGO_PORT"|127.0.0.1:"$E2E_LOCAL_MONGO_PORT") ;;
    *) echo "e2e: MONGO_URI is not the local test container (${hostport}) — ${MONGO_DB} was NOT cleaned up there" >&2; return 0 ;;
  esac
  # An OVERRIDDEN name belongs to whoever chose it and is never dropped — but the per-worker databases beside it
  # (`<name>_w1`, `_w2`, …) were created by THIS run and by nobody else, so leaving them was just a leak (T-F8).
  local cleanup_container="${E2E_MONGO_CONTAINER:-spotctl-mongo}"
  if [[ ! "$cleanup_container" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || [[ ! "$MONGO_DB" =~ ^[A-Za-z0-9_-]+$ ]]; then
    echo "e2e: refused cleanup with an unsafe container or database name" >&2; return 0
  fi
  # Derived fixture namespaces (e.g. _w1_interactive) remain inside this run's exact worker boundary.
  local pattern="^${MONGO_DB}(_w[0-9]+(_[A-Za-z0-9]+)*)?\$"
  if [ -n "${MONGO_DB_OVERRIDE:-}" ]; then
    pattern="^${MONGO_DB}_w[0-9]+(_[A-Za-z0-9]+)*\$"
    echo "e2e: MONGO_DB_OVERRIDE=${MONGO_DB_OVERRIDE} — the base database is yours and was NOT dropped; only worker fixture namespaces were" >&2
  fi
  if ! docker exec "$cleanup_container" mongosh --quiet --eval \
    "(async()=>{const re=new RegExp('${pattern}');const names=(await db.adminCommand({listDatabases:1,nameOnly:true})).databases.filter(d=>re.test(d.name));for(const d of names){const r=await db.getSiblingDB(d.name).dropDatabase();if(r.ok!==1)throw new Error('Owned test cleanup failed');}})()" \
    >/dev/null 2>&1; then
    echo "e2e: owned test database cleanup failed for container ${cleanup_container}; manual cleanup is owed" >&2
  fi
}
trap cleanup EXIT

# The CONTENT of exactly what this suite compiles and is configured by (same-model falsification T6, 2026-09-22):
#  · The API compiles its own source, contracts and vault-boot; gateway integration suites also import gateway
#    source. Connection-artifact suites read infra/onboarding templates and session migration suites execute the
#    migration CLI. Include those actual consumers; unrelated web edits do not invalidate the API run.
#  · the configuration counts too: tsconfig, jest and package manifests, the lockfile — the old list could not see a
#    tsconfig edit, which ts-jest reads.
#  · content, not mtime: a copy that preserves the mtime (`cp -p`, `rsync -t`) moved nothing in the old fingerprint.
#    Measured: ~800 files hash in a few hundredths of a second, so it is still cheap enough to run twice.
# Prints "<checksum> <file-count>": the COUNT is part of the answer, so a fingerprint that read nothing cannot pass
# itself off as "unchanged" (T-F2).
fingerprint_src() {
  {
    find "$ROOT/packages/api/src" "$ROOT/packages/api/test" "$ROOT/packages/contracts/src" "$ROOT/packages/vault-boot/src" "$ROOT/packages/gateway/src" "$ROOT/infra/onboarding" \
      -type f -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/coverage/*' -print0
    printf '%s\0' "$ROOT/package.json" "$ROOT/yarn.lock" "$ROOT/scripts/e2e.sh" "$ROOT/scripts/migrate-gateway-sessions.mjs" "$ROOT/scripts/backfill-managed-usage.mjs" \
      "$ROOT/packages/api/package.json" "$ROOT/packages/api/tsconfig.json" "$ROOT/packages/api/nest-cli.json" \
      "$ROOT/packages/contracts/package.json" "$ROOT/packages/vault-boot/package.json" "$ROOT/packages/gateway/package.json" "$ROOT/packages/gateway/tsconfig.json"
  } | sort -z | tee >(tr -dc '\0' | wc -c > "$FP_COUNT") | xargs -0 cksum | cksum | tr -d '\n'
  printf ' %s' "$(cat "$FP_COUNT")"
}
# ONE exit trap, deliberately: a second `trap … EXIT` REPLACES the first, and adding one here silently disabled the
# database cleanup above (caught by measuring it, 2026-09-24). The scratch file is removed by `cleanup` instead.
FP_COUNT="$(mktemp)"
SRC_BEFORE="$(fingerprint_src)"
SRC_COUNT="${SRC_BEFORE##* }"
if [ "${SRC_COUNT:-0}" -lt 100 ]; then
  echo "✗ the freeze check could not read the source tree (saw ${SRC_COUNT:-0} files under $ROOT)." >&2
  echo "  Refusing to run: a run whose 'the tree did not change' check is blind proves nothing." >&2
  exit 4
fi

# RUN FROM THE ROOT THIS SCRIPT BELONGS TO, not from wherever the caller stood (tooling review, 2026-09-25,
# finding 5). The fingerprint was already anchored to $ROOT — that was fixed in September — but the RUN was not, so
# `bash /checkout-A/scripts/e2e.sh` executed from checkout B measured A's tree and tested B's. Both halves have to
# name the same tree or the freeze check is guarding a run it cannot see.
cd "$ROOT"

# A RUN THAT EXECUTED NOTHING IS NOT A PASS (finding 6). Arguments are forwarded to jest, so a mistyped
# `--testPathPattern` — or an explicit `--passWithNoTests` — prints "No tests found" and exits 0, and the wrapper
# reported success for a suite that never ran. That is the same shape as the silent Mongo skip this file's header
# already warns about: a green result proving nothing. The count is read from jest's own JSON summary, so it is
# measured rather than parsed out of prose.
# The summary needs a .json SUFFIX and must be read with readFileSync — `require` on an extensionless file treats it
# as JavaScript and throws, which is how the FIRST version of this guard degraded into a warning and exited 0. That
# is the same defect it exists to catch, one level up, so it is written down rather than quietly corrected.
E2E_SUMMARY="$(mktemp --suffix=.json)"
set +e
yarn workspace @idlezero/api test:e2e --json --outputFile="$E2E_SUMMARY" "$@"
E2E_STATUS=$?
set -e
E2E_RAN="$(node -e "
  const fs = require('node:fs');
  try {
    const r = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    process.stdout.write(String((r.numPassedTests ?? 0) + (r.numFailedTests ?? 0)));
  } catch { process.stdout.write('unknown'); }
" "$E2E_SUMMARY" 2>/dev/null)"
rm -f "$E2E_SUMMARY"
if [ "$E2E_STATUS" -eq 0 ] && [ "$E2E_RAN" = "0" ]; then
  echo "" >&2
  echo "✗ e2e exited 0 having executed ZERO tests — that is not a pass." >&2
  echo "  Usually a --testPathPattern that matches nothing, or --passWithNoTests. Check the filter." >&2
  exit 5
fi
if [ "$E2E_STATUS" -eq 0 ] && [ "$E2E_RAN" = "unknown" ]; then
  # FAIL CLOSED, not a warning. "Exit 0 and I could not confirm a single test ran" is exactly the unverifiable
  # green this guard exists to refuse; a warning beside a 0 is read as a pass by everything downstream.
  echo "" >&2
  echo "✗ e2e exited 0 but how many tests ran could not be read from jest's summary — refusing to call that a pass." >&2
  exit 5
fi

SRC_AFTER="$(fingerprint_src)"
if [ "$SRC_BEFORE" != "$SRC_AFTER" ]; then
  echo "" >&2
  echo "✗ e2e result is INVALID — the source tree changed while the run was in flight." >&2
  echo "  It measured a tree that no longer exists, so neither a pass nor a failure here means anything." >&2
  echo "  (jest exited ${E2E_STATUS}; that number is reported only so nothing is hidden, not as a result.)" >&2
  echo "  Re-run it on a frozen tree." >&2
  exit 3
fi
exit $E2E_STATUS
