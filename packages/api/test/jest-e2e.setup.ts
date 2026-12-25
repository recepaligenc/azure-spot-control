// E2e suites boot the full app, whose cost-snapshot writer fires a fire-and-forget
// snapshot on bootstrap. Across suites that write can land mid-test and break
// isolation (a stray CostSnapshot row). Disable the loop for ALL e2e — the
// cost-trend suite seeds snapshots directly, so nothing needs the live writer.
process.env.COST_SNAPSHOT_DISABLED = '1';

// Service-principal storage encrypts the secret at rest — give the crypto service a
// valid 32-byte key so the SP-add e2e (and any crypto path) is exercised, not skipped.
process.env.SECRETS_KEY ||= 'base64:' + Buffer.alloc(32, 7).toString('base64');

// Registering a custom domain needs the installation's own public address; without it the API refuses (kept unit test).
process.env.ACTIVATOR_DNS_TARGET ||= 'activator.example.com';

/**
 * EACH JEST WORKER GETS ITS OWN DATABASE — the second half of a hazard whose first half `scripts/e2e.sh` closed.
 *
 * THE FAILURE, measured 2026-09-08 rather than reasoned about. A full run failed with
 * `Cannot create collection … - database is in the process of being dropped`, in `mt-reconcile-isolation`. The
 * same suite passed ALONE. The cause is not that suite: several e2e suites call `dropDatabase()` to prove tenant
 * isolation from a clean slate, jest runs suites in PARALLEL WORKERS, and every worker was pointed at ONE
 * database. So one worker's clean slate is another worker's collection vanishing mid-create.
 *
 * `e2e.sh` already gives each RUN its own database, which is why two concurrent runs are now harmless. This is
 * the same principle one level down: within a run, the collision is between WORKERS. Suites inside one worker
 * execute sequentially, so a per-worker database removes both directions at once.
 *
 * Why this and not "make the isolation suites stop dropping": dropping IS what they are proving — that a fresh
 * namespace contains only what the org under test put there. Taking the drop away to avoid a race would weaken
 * the test to protect the harness, which is backwards. And why not `--runInBand`: that trades every suite's
 * wall-clock for one suite's hygiene, and leaves the hazard in place for anyone who forgets the flag.
 *
 * `e2e.sh` drops everything under the run's unique prefix afterwards, so the extra databases are cleaned up.
 */
const worker = process.env.JEST_WORKER_ID ?? '1';
if (process.env.MONGO_DB && !process.env.MONGO_DB.endsWith(`_w${worker}`)) {
  process.env.MONGO_DB = `${process.env.MONGO_DB}_w${worker}`;
}

/**
 * THE E2E SUITES NEED `--experimental-vm-modules` (SEC-P0-004, 2026-12-24).
 *
 * The MongoDB driver loads Node's `os` module with a native dynamic `import()` since 7.8.0 — every release that
 * fixes the two driver advisories does. Jest runs test code in a vm sandbox, and a native `import()` inside that
 * sandbox only works when Node was started with `--experimental-vm-modules`. Without the flag the import is
 * refused, the driver swallows that and sends an EMPTY client description, and the server refuses every
 * connection with `Missing required sub-document 'driver' in the client metadata document` — measured: all of a
 * file's tests fail at `MongoClient.connect()`, which reads like a broken database and is not one. The same driver
 * connects fine in plain Node (the API, the images), so this is the harness, not the product.
 *
 * `yarn workspace @idlezero/api test:e2e` (and so `scripts/e2e.sh` and CI) sets the flag. This check turns the obscure
 * server error into a clear one for a direct `jest` call.
 *
 * ONE WORKER PROCESS, REPLACED WHEN IT GROWS (TEST-F-005, 2026-12-24) — `maxWorkers: 1` and `workerIdleMemoryLimit`
 * in test/jest-e2e.json, `--max-old-space-size=3072` in the `test:e2e` script.
 *
 * The suite used to run every file in ONE process (`--runInBand`). That process holds about 1.3 GB after its first
 * file (ts-jest's type-checking program) and keeps growing: measured 1.8 GB after 14 files. A machine with 7 GB
 * gives Node about 2 GB, so the first hosted run died after 77 of 145 files with `Reached heap limit`, exit 129 —
 * while a large developer machine (4 GB heap) finished the same run. The files still run one after another, in one
 * worker; jest now replaces that worker once its heap passes the limit after a file, so memory is bounded however
 * many files the suite has. The explicit 3 GB heap is the room one file may use on top of the 2 GB limit; raising
 * it instead of recycling would only move the cliff. `--runInBand` switches the recycling OFF (jest then ignores
 * the limit) — use it for a single file, never for the whole suite.
 */
const vmModules = '--experimental-vm-modules';
if (!(process.env.NODE_OPTIONS ?? '').includes(vmModules) && !process.execArgv.includes(vmModules)) {
  throw new Error(
    `e2e must run with NODE_OPTIONS=${vmModules} — use \`yarn workspace @idlezero/api test:e2e\` or scripts/e2e.sh (see test/jest-e2e.setup.ts)`,
  );
}
