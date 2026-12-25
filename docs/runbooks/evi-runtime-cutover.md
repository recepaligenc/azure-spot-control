# Durable stop-cause runtime activation

`STOP_RUNTIME_MODE=legacy` is the default. `durable-v1` is one startup choice for
Azure producer capture, the bounded local runtime/effect/retention scheduler,
published counts and consumer provenance. It makes no cloud requests itself.
The existing reconcile and authenticated event adapters remain responsible for
cloud reads and their existing source/account/nonce gates.

Activation is not complete merely because these classes are registered. Complete
independent implementation review and the release checks, take a verified backup,
and recheck the actual Dev data inventory before changing the running API mode.
The environment is forwarded by both compose API definitions. Restart all API
replicas together: mixed writer versions/modes are unsupported.

The startup preflight walks organizations in bounded pages. Unknown publication,
manifest and assignment schemas fail closed. Pending legacy Azure deliveries must
finish under their original version or receive an explicit reviewed migration;
they are never silently relabelled. New durable deliveries and their resumed
decisions do not call legacy eviction/recovery marker writers. Reconcile stops
clearing the old eviction marker when its durable Azure observer is installed.
AWS/GCP worker paths do not enter the Azure observation adapter.

The scheduler processes one organization per pass and bounded durable phases;
resource/group cursors preserve fairness, leases serialize replicas, and shutdown
stops admission and drains its active pass. It has no cloud client. The platform
system-health response exposes the same scheduler instance's enabled/armed,
last-run and backlog/blocked/error state. Pending work is not a completed pass.

Retention first publishes a server-time90-day horizon, invalidates old projection
generations, and appends coverage-limited unresolved corrections. Only then can
reclamation remove obsolete raw input/structure/member pages and expired original
facts. Pending captures, transfers, projections or installed effects block it.
Current retained references are checked. Compact digest-only capture receipts stop
expired redelivery from recreating facts; provider capture acknowledges their
retention limitation. Historical metadata remains readable and explicitly not
replayable; expiry does not create a power transition or recovery.

Counts read one transactional published view, including atomic transfer visibility.
Only the latest final non-retired confirmed classification contributes. Expired
context and provisional results are excluded; pending/coverage status is returned.
A capacity failure refuses the whole count, never a partial total. Missing
occurrence-time SKU/region stays unrecorded. No placement recommendation is inferred
from the current VM's potentially changed metadata. No eviction-rate SLO is produced
without measured running exposure.

After reviewed rollout, verify with normal organization identities: public summary,
current-incarnation box summary, notices/timeline, exports and platform scheduler
status. Verify wrong-org/anonymous reads are refused and that replay/restart adds
no duplicate correction/audit. Record actual image/source identities and behavior.
Any real Azure timing observation still requires its own scoped cost approval.

## Rollback

Stop new producers and runtime/effect workers before restoring an older writer.
Preserve all immutable facts, publications, receipts and backup. A default/legacy
startup refuses a database containing durable raw captures, publications or pending capture work;
returning to old writers needs a reviewed compatibility migration. Do not delete
new collections or clear pending obligations to bypass the preflight. Restoring a
backup is a separately reviewed data decision, not the automatic image rollback.

## Local release verification

Use a task-owned, disposable Mongo7 replica set rather than a shared QA catalog.
For this validation, `isolated-mongo-environment.json` records the immutable image,
loopback endpoint27019, container memory6GB/2CPU, Mongo cache1GB and ownership label.
Those test resources do not establish performance at the shared instance's256MB
cache or a production throughput SLO. Do not stop or clear other users' databases.

Set `E2E_LOCAL_MONGO_PORT=27019`, `E2E_MONGO_CONTAINER` to that owned container's
immutable ID, and `MONGO_URI=mongodb://127.0.0.1:27019/idlezero_test?directConnection=true`.
Then run `E2E_LIVE_AZURE=0 scripts/e2e.sh --verbose` using the default serial runner.
The recorded parallel runs exposed fixture preparation contention and are not the
release PASS; the final serial run passes131suites/1729cases with19explicit skips.
The default reserved local endpoint27018 remains supported;27019 requires explicit
selection. CI retains its test-process/loopback27017/reserved-worker namespace
exception. Remote hosts, application DB names and arbitrary ports are refused.

The integration-case deadline is120seconds for cold physical schemas; it is not an
API latency SLO. Explicit account-race/VM-route30second deadlines and internal
runtime/read/page capacity guards remain separate. Keep source frozen throughout.
Record the terminal result and named live-test skips; filtered/interrupted runs are
not a complete release pass. Cleanup awaits exact run/worker/derived namespaces,
preserves an overridden base, validates selector names and discloses failures.
Verify no test namespaces remain, then remove only the task-owned container after
checking its run label. The original shared QA service remains intact.

## Current limits

The local targeted checks are recorded under
`process/review-logs/2026-11-05-evi-horizon/`. The final frozen local full regression and project verify pass, as recorded in
`release-summary.json`. Those checks do not establish independent review, running Dev
activation or live Azure acceptance.
The upstream event-delivery journal has its own retention policy; this reclaimer
owns the durable cause runtime's raw copies, not that journal's unrelated records.
