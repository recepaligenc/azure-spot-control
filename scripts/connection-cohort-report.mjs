#!/usr/bin/env node
/** Read-only, bounded connection cohorts. No provider calls, credentials, or individual records are exported. */
import { createRequire } from 'node:module';
import { readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

const DAY = 24 * 60 * 60 * 1000;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const ROUTES = [
  { route: 'azure-interactive', source: 'azureInteractive', collection: 'azure_interactive_attempts', start: 'startedAt', finish: 'firstVmInventoryAt', version: 1 },
  { route: 'azure-express', source: 'express', collection: 'express_attempts', start: 'startedAt', finish: 'firstRuntimeVmInventoryAt', version: 1 },
  { route: 'aws', source: 'cloud', collection: 'cloud_connections', start: 'createdAt', finish: 'firstInventoryAt', provider: 'aws' },
  { route: 'gcp', source: 'cloud', collection: 'cloud_connections', start: 'createdAt', finish: 'firstInventoryAt', provider: 'gcp' },
];

class ReportError extends Error {}

function timestamp(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const normalized = value.includes('.') ? value : value.replace('Z', '.000Z');
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) && date.toISOString() === normalized ? date.getTime() : null;
}

export function validateWindow({ orgId, from, to, now = new Date(), maxRows = 10000 }) {
  if (typeof orgId !== 'string' || !/^[a-z0-9]{1,120}$/i.test(orgId)) throw new ReportError('--org must be one safe organization ID');
  const fromMs = timestamp(from); const toMs = timestamp(to); const nowMs = timestamp(now);
  if (fromMs === null || toMs === null || nowMs === null) throw new ReportError('Dates must be valid ISO UTC timestamps, for example 2026-09-01T00:00:00Z');
  if (fromMs >= toMs) throw new ReportError('--from must be earlier than --to (the end is exclusive)');
  if (toMs > nowMs - DAY) throw new ReportError('Every cohort must have matured for 24 hours: --to must be at least 24 hours old');
  // Interactive attempts expire after 90 days. Leave one day for export/clock/TTL scheduling margins.
  if (fromMs < nowMs - 89 * DAY) throw new ReportError('--from exceeds the fully retained 89-day reporting window');
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 100000) throw new ReportError('--max-rows must be an integer from 1 to 100000 per route');
  return { orgId, fromMs, toMs, nowMs, maxRows };
}

export function parseOptions(args, env = process.env, now = new Date()) {
  const allowed = new Set(['--org', '--from', '--to', '--max-rows', '--input']);
  const values = {};
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (!allowed.has(option)) throw new ReportError('Unknown option; use --org --from --to [--max-rows] [--input]');
    if (Object.hasOwn(values, option)) throw new ReportError('Duplicate options are not allowed');
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new ReportError('Every option requires a value');
    values[option] = value;
  }
  const maxRows = values['--max-rows'] === undefined ? 10000 : (/^\d+$/.test(values['--max-rows']) ? Number(values['--max-rows']) : NaN);
  const options = { orgId: values['--org'], from: values['--from'], to: values['--to'], now, maxRows, input: values['--input'] };
  validateWindow(options);
  if (!options.input && (!env.MONGO_URI || !env.MONGO_DB)) throw new ReportError('Mongo mode requires explicit MONGO_URI and MONGO_DB; offline mode requires --input');
  return { ...options, uri: options.input ? undefined : env.MONGO_URI, db: options.input ? undefined : env.MONGO_DB };
}

function validateDataset(dataset) {
  if (!dataset || typeof dataset !== 'object' || Array.isArray(dataset)
    || !['azureInteractive', 'express', 'cloud'].every((key) => Array.isArray(dataset[key]))) {
    throw new ReportError('Input must contain azureInteractive, express, and cloud arrays, including empty arrays');
  }
}

/** Pure aggregation used by both Mongo and offline exports. Dataset rows never escape this function. */
export function buildCohortReport(dataset, options) {
  validateDataset(dataset);
  const window = validateWindow(options);
  const routes = ROUTES.map((definition) => {
    const issues = new Set(); const ids = new Set(); const included = [];
    for (const row of dataset[definition.source]) {
      if (!row || typeof row !== 'object' || row.orgId !== window.orgId) continue;
      if (definition.version && row.metricVersion !== definition.version) continue;
      if (definition.provider && row.provider !== definition.provider) continue;
      const started = timestamp(row[definition.start]);
      if (started === null) { issues.add('invalid-start-timestamp'); continue; }
      if (started < window.fromMs || started >= window.toMs) continue;
      if (typeof row._id !== 'string' || !row._id) issues.add('invalid-attempt-id');
      else if (ids.has(row._id)) issues.add('duplicate-attempt-id');
      else ids.add(row._id);
      included.push({ started, completion: row[definition.finish] });
    }
    if (included.length > window.maxRows) issues.add('row-limit-exceeded');
    let within = 0; let late = 0; let missing = 0; let earliest = null;
    for (const row of included) {
      earliest = earliest === null ? row.started : Math.min(earliest, row.started);
      if (row.completion === undefined || row.completion === null) { missing++; continue; }
      const completed = timestamp(row.completion);
      if (completed === null || completed < row.started || completed > window.nowMs) { issues.add('invalid-completion-timestamp'); continue; }
      if (completed <= row.started + DAY) within++; else late++;
    }
    const complete = issues.size === 0;
    return {
      route: definition.route,
      coverage: {
        complete, issues: [...issues].sort(), metricVersion: definition.version ?? null,
        legacyAzureAttempts: definition.version ? 'excluded; no historical backfill' : 'not applicable',
        firstIncludedStartAt: earliest === null ? null : new Date(earliest).toISOString(),
      },
      eligibleAttempts: complete ? included.length : null,
      completedWithin24h: complete ? within : null,
      completedAfter24h: complete ? late : null,
      noInventoryAtReport: complete ? missing : null,
      rateWithin24h: complete && included.length ? within / included.length : null,
    };
  });
  return {
    schemaVersion: 1,
    status: routes.every((route) => route.coverage.complete) ? 'complete' : 'incomplete',
    orgId: window.orgId,
    coverage: {
      fromInclusive: new Date(window.fromMs).toISOString(), toExclusive: new Date(window.toMs).toISOString(),
      asOf: new Date(window.nowMs).toISOString(), matureThrough: new Date(window.nowMs - DAY).toISOString(),
      retainedFrom: new Date(window.nowMs - 89 * DAY).toISOString(), maxRowsPerRoute: window.maxRows,
      denominator: 'All eligible logical attempts, including failure, expiry, cancellation, and disconnect; retries reuse one ID',
      numerator: 'First complete VM inventory within 24 hours, including a successful empty inventory',
      limitation: 'Coverage applies to instrumented persisted attempts only; the first observed start is not proof of an instrumentation rollout date',
    },
    routes,
  };
}

/** Only find/sort/limit/toArray are used. maxRows+1 detects truncation without a misleading partial ratio. */
export async function readMongoCohorts(db, options, tenantCollectionName) {
  const window = validateWindow(options);
  const dataset = { azureInteractive: [], express: [], cloud: [] };
  for (const definition of ROUTES) {
    const filter = {
      orgId: window.orgId,
      [definition.start]: { $gte: new Date(window.fromMs), $lt: new Date(window.toMs) },
      ...(definition.version ? { metricVersion: definition.version } : {}),
      ...(definition.provider ? { provider: definition.provider } : {}),
    };
    const projection = { _id: 1, orgId: 1, [definition.start]: 1, [definition.finish]: 1,
      ...(definition.version ? { metricVersion: 1 } : {}), ...(definition.provider ? { provider: 1 } : {}) };
    const rows = await db.collection(tenantCollectionName(window.orgId, definition.collection))
      .find(filter, { projection, maxTimeMS: 30000, readConcern: { level: 'majority' } })
      .sort({ [definition.start]: 1, _id: 1 }).limit(window.maxRows + 1).toArray();
    dataset[definition.source].push(...rows);
  }
  return dataset;
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseOptions(args, env);
  let dataset;
  if (options.input) {
    if ((await stat(options.input)).size > MAX_INPUT_BYTES) throw new ReportError('Offline input exceeds the 32 MiB limit');
    dataset = JSON.parse(await readFile(options.input, 'utf8'));
  } else {
    // Resolve the deployed tenant namespace contract and the API's installed Mongo driver.
    // Build the API first so its whitelist includes azure_interactive_attempts.
    const require = createRequire(new URL('../packages/api/package.json', import.meta.url));
    const { tenantCollectionName } = require('./dist/api/src/org/org-store.js');
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(options.uri, { serverSelectionTimeoutMS: 15000, connectTimeoutMS: 15000, socketTimeoutMS: 35000 });
    try {
      await client.connect();
      dataset = await readMongoCohorts(client.db(options.db), options, tenantCollectionName);
    } finally { await client.close(); }
  }
  const report = buildCohortReport(dataset, options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.status === 'incomplete') process.exitCode = 2;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Driver/file errors can contain credential URLs or raw input; never print them in an export command.
    process.stderr.write(`${error instanceof ReportError ? error.message : 'Cohort report failed; check the input, Mongo connectivity, and current API build'}\n`);
    process.exitCode = 1;
  });
}
