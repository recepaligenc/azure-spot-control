import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildCohortReport, parseOptions, readMongoCohorts, validateWindow } from './connection-cohort-report.mjs';

const options = { orgId: 'org123', from: '2026-09-01T00:00:00Z', to: '2026-09-03T00:00:00Z', now: new Date('2026-09-05T00:00:00Z'), maxRows: 10 };
const empty = () => ({ azureInteractive: [], express: [], cloud: [] });
const attempt = (id, extra = {}) => ({ _id: id, orgId: options.orgId, metricVersion: 1, startedAt: '2026-09-01T12:00:00Z', ...extra });
const route = (data, id) => buildCohortReport(data, options).routes.find((row) => row.route === id);

test('requires explicit mature retained bounds and safe bounded organization scope', () => {
  assert.doesNotThrow(() => validateWindow(options));
  assert.throws(() => validateWindow({ ...options, to: '2026-09-04T00:00:00.001Z' }), /matured/);
  assert.doesNotThrow(() => validateWindow({ ...options, to: '2026-09-04T00:00:00Z' }));
  assert.throws(() => validateWindow({ ...options, from: '2026-01-01T00:00:00Z' }), /retained/);
  assert.throws(() => validateWindow({ ...options, from: options.to }), /earlier/);
  assert.throws(() => validateWindow({ ...options, from: '2026-02-30T00:00:00Z' }), /valid ISO/);
  assert.throws(() => validateWindow({ ...options, orgId: '../other' }), /safe organization/);
  for (const maxRows of [0, -1, 1.5, 100001, Infinity]) assert.throws(() => validateWindow({ ...options, maxRows }), /max-rows/);
});

test('Mongo requires explicit settings, offline input does not, and mutation flags are refused', () => {
  const args = ['--org', options.orgId, '--from', options.from, '--to', options.to];
  assert.throws(() => parseOptions(args, {}, options.now), /MONGO_URI/);
  const parsed = parseOptions([...args, '--input', '/tmp/cohort.json'], {}, options.now);
  assert.equal(parsed.input, '/tmp/cohort.json');
  assert.equal(parsed.uri, undefined);
  assert.equal(parseOptions(args, { MONGO_URI: 'mongodb://localhost:27017', MONGO_DB: 'reporting' }, options.now).db, 'reporting');
  assert.throws(() => parseOptions([...args, '--apply'], {}, options.now), /Unknown option/);
  assert.throws(() => parseOptions([...args, '--org', 'other'], {}, options.now), /Duplicate/);
  assert.throws(() => parseOptions([...args, '--max-rows', '2e3'], {}, options.now), /max-rows/);
});

test('empty denominator is complete with null ratio rather than zero or division by zero', () => {
  const report = buildCohortReport(empty(), options);
  assert.equal(report.status, 'complete');
  assert.equal(report.routes.length, 4);
  for (const row of report.routes) {
    assert.equal(row.eligibleAttempts, 0); assert.equal(row.completedWithin24h, 0); assert.equal(row.rateWithin24h, null);
  }
  assert.throws(() => buildCohortReport({ express: [] }, options), /arrays/);
});

test('interactive denominator retains every outcome and late success fails the 24-hour metric', () => {
  const data = empty();
  data.azureInteractive = [
    attempt('empty-success', { firstVmInventoryAt: '2026-09-02T12:00:00Z', returnedVmCount: 0, state: 'disconnected' }),
    attempt('late', { firstVmInventoryAt: '2026-09-02T12:00:00.001Z' }),
    attempt('failed', { state: 'failed' }), attempt('cancelled', { state: 'cancelled' }), attempt('expired', { expiresAt: '2026-09-01T13:00:00Z' }),
  ];
  const row = route(data, 'azure-interactive');
  assert.equal(row.eligibleAttempts, 5); assert.equal(row.completedWithin24h, 1);
  assert.equal(row.completedAfter24h, 1); assert.equal(row.noInventoryAtReport, 3); assert.equal(row.rateWithin24h, 0.2);
});

test('Azure legacy, installer discovery, wrong organization, and range edges cannot create runtime success', () => {
  const data = empty();
  data.express = [
    attempt('runtime', { firstRuntimeVmInventoryAt: '2026-09-01T13:00:00Z', state: 'revoked' }),
    attempt('installer-only', { firstInventoryAt: '2026-09-01T13:00:00Z', discovery: { subscriptionId: 'subscription' } }),
    attempt('legacy', { metricVersion: undefined, firstRuntimeVmInventoryAt: '2026-09-01T13:00:00Z' }),
    attempt('other-version', { metricVersion: 2 }), attempt('foreign', { orgId: 'other' }),
    attempt('before', { startedAt: '2026-08-31T23:59:59.999Z' }), attempt('end-exclusive', { startedAt: options.to }),
  ];
  const row = route(data, 'azure-express');
  assert.equal(row.eligibleAttempts, 2); assert.equal(row.completedWithin24h, 1); assert.equal(row.rateWithin24h, 0.5);
  assert.equal(route(data, 'azure-interactive').eligibleAttempts, 0);
});

test('AWS/GCP are separated and count created connections including disconnected failures', () => {
  const data = empty();
  data.cloud = [
    { _id: 'aws1', orgId: options.orgId, provider: 'aws', createdAt: options.from, firstInventoryAt: '2026-09-01T01:00:00Z', status: 'disconnected' },
    { _id: 'aws2', orgId: options.orgId, provider: 'aws', createdAt: options.from, firstInventoryAt: null, status: 'error' },
    { _id: 'gcp1', orgId: options.orgId, provider: 'gcp', createdAt: options.from, firstInventoryAt: null },
    { _id: 'azure', orgId: options.orgId, provider: 'azure', createdAt: options.from, firstInventoryAt: '2026-09-01T01:00:00Z' },
  ];
  assert.equal(route(data, 'aws').rateWithin24h, 0.5);
  assert.equal(route(data, 'gcp').eligibleAttempts, 1); assert.equal(route(data, 'gcp').rateWithin24h, 0);
});

test('overflow, duplicate attempts and invalid evidence suppress counts and ratio for the affected route', () => {
  const data = empty(); data.express = [attempt('same'), attempt('same')];
  const duplicate = route(data, 'azure-express');
  assert.deepEqual(duplicate.coverage.issues, ['duplicate-attempt-id']); assert.equal(duplicate.rateWithin24h, null); assert.equal(duplicate.eligibleAttempts, null);
  data.express = [attempt('a'), attempt('b')];
  const capped = buildCohortReport(data, { ...options, maxRows: 1 });
  assert.equal(capped.status, 'incomplete'); assert.deepEqual(capped.routes[1].coverage.issues, ['row-limit-exceeded']);
  for (const completion of ['not-a-date', '2026-09-01T11:59:59Z', '2026-09-06T00:00:00Z']) {
    data.express = [attempt('a', { firstRuntimeVmInventoryAt: completion })];
    assert.deepEqual(route(data, 'azure-express').coverage.issues, ['invalid-completion-timestamp']);
  }
  data.express = [attempt('a', { startedAt: 'invalid' })];
  assert.deepEqual(route(data, 'azure-express').coverage.issues, ['invalid-start-timestamp']);
});

test('report cannot leak input credentials, person IDs, scopes, or attempt IDs', () => {
  const data = empty(); data.express = [attempt('private-attempt', { initiatingUserId: 'private-user', token: 'private-token', credential: 'private-credential', scope: 'private-scope' })];
  const output = JSON.stringify(buildCohortReport(data, options));
  assert.doesNotMatch(output, /private-/);
});

test('Mongo path uses four bounded, projected, read-only queries without status/success filtering', async () => {
  const calls = [];
  const db = { collection(name) { return { find(filter, findOptions) {
    const call = { name, filter, findOptions }; calls.push(call);
    return { sort(sort) { call.sort = sort; return this; }, limit(limit) { call.limit = limit; return this; }, async toArray() { return []; } };
  } }; } };
  const data = await readMongoCohorts(db, options, (orgId, collection) => `o_${orgId}_${collection}`);
  assert.deepEqual(data, empty()); assert.equal(calls.length, 4);
  assert.deepEqual(calls.map((call) => call.name), ['o_org123_azure_interactive_attempts', 'o_org123_express_attempts', 'o_org123_cloud_connections', 'o_org123_cloud_connections']);
  for (const call of calls) {
    assert.equal(call.limit, options.maxRows + 1); assert.equal(call.filter.orgId, options.orgId);
    assert.equal(call.findOptions.maxTimeMS, 30000);
    assert.deepEqual(call.findOptions.readConcern, { level: 'majority' });
    assert.equal(call.filter.status, undefined); assert.equal(call.filter.state, undefined);
    assert.equal(call.filter.firstInventoryAt, undefined); assert.equal(call.filter.firstRuntimeVmInventoryAt, undefined);
    assert.equal(call.findOptions.projection.token, undefined); assert.equal(call.findOptions.projection.actor, undefined);
  }
  assert.equal(calls[0].filter.metricVersion, 1); assert.equal(calls[1].filter.metricVersion, 1);
  assert.equal(calls[2].filter.provider, 'aws'); assert.equal(calls[3].filter.provider, 'gcp');
});

test('offline CLI exports aggregates and uses exit 2 when a capped cohort cannot produce a ratio', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'connection-cohort-report-'));
  try {
    const from = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const to = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const input = join(directory, 'input.json');
    const data = empty();
    data.express = [attempt('private-first', { startedAt: from, token: 'private-token' }), attempt('private-second', { startedAt: from })];
    await writeFile(input, JSON.stringify(data));
    const args = [fileURLToPath(new URL('./connection-cohort-report.mjs', import.meta.url)), '--org', options.orgId, '--from', from, '--to', to, '--input', input];
    const complete = spawnSync(process.execPath, args, { encoding: 'utf8', env: {} });
    assert.equal(complete.status, 0, complete.stderr);
    assert.equal(JSON.parse(complete.stdout).routes[1].eligibleAttempts, 2);
    assert.doesNotMatch(complete.stdout, /private-/);
    const capped = spawnSync(process.execPath, [...args, '--max-rows', '1'], { encoding: 'utf8', env: {} });
    assert.equal(capped.status, 2, capped.stderr);
    const report = JSON.parse(capped.stdout);
    assert.equal(report.status, 'incomplete'); assert.equal(report.routes[1].rateWithin24h, null);
    assert.equal(report.routes[1].eligibleAttempts, null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
