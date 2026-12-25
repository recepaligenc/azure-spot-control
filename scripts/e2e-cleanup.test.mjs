/** Exercise the real shell harness with fake workloads and Mongo; never contact Docker or a database. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const commands = `
yarn() { "$E2E_FIXTURE_NODE" "$E2E_FIXTURE_YARN" "$@"; }
docker() { "$E2E_FIXTURE_NODE" "$E2E_FIXTURE_DOCKER" "$@"; }
export -f yarn docker
exec /bin/bash "$1"
`;
function run(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'e2e-cleanup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'packages/api/src', 'packages/api/test', 'packages/contracts/src', 'packages/vault-boot/src', 'packages/gateway/src', 'infra/onboarding']) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'fixture.ts'), 'export {};\n');
  }
  for (const file of ['package.json', 'yarn.lock', 'packages/api/package.json', 'packages/api/tsconfig.json', 'packages/api/nest-cli.json', 'packages/contracts/package.json', 'packages/vault-boot/package.json', 'packages/gateway/package.json', 'packages/gateway/tsconfig.json', 'packages/api/test/jest-e2e.json', 'packages/api/test/jest-e2e.setup.ts', 'scripts/migrate-gateway-sessions.mjs', 'scripts/backfill-managed-usage.mjs']) {
    mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), '{}\n');
  }
  // Keep the actual minimum-source-count guard enabled in this fixture.
  for (let i = 0; i < 120; i++) writeFileSync(join(root, 'packages/api/src', 'source-' + i + '.ts'), 'export {};\n');
  copyFileSync(join(here, 'e2e.sh'), join(root, 'scripts/e2e.sh'));
  const yarn = join(root, 'fake-yarn.cjs'), docker = join(root, 'fake-docker.cjs'), record = join(root, 'cleanup.json');
  writeFileSync(yarn, `const fs=require('node:fs');const a=process.argv.slice(2);const f=a.find(v=>v.startsWith('--outputFile='))?.slice(13);if(!f)throw Error('Missing real runner summary');const failed=process.env.E2E_FIXTURE_YARN_FAIL==='1';fs.writeFileSync(f,JSON.stringify({numPassedTests:failed?0:1,numFailedTests:failed?1:0}));process.exitCode=failed?9:0;`);
  writeFileSync(docker, `const fs=require('node:fs'),vm=require('node:vm');(async()=>{const args=process.argv.slice(2);const base=process.env.MONGO_DB;const names=[base,base+'_w1',base+'_w2_mt',base+'_w3_interactive',base+'_w3_factord',base+'_w1x',base+'_backup','idlezero_e2e_0000000000000000_w1_mt','idlezero'];const completed=[];if(process.env.E2E_FIXTURE_DOCKER_FAIL==='1'){fs.writeFileSync(process.env.E2E_FIXTURE_RECORD,JSON.stringify({args:args.slice(0,5),completed}));process.exitCode=7;return;}const db={adminCommand:()=>({databases:names.map(name=>({name}))}),getSiblingDB:name=>({dropDatabase:async()=>{await new Promise(r=>setTimeout(r,5));completed.push(name);return{ok:1};}})};await vm.runInNewContext(args[args.indexOf('--eval')+1],{db,print:()=>{}});fs.writeFileSync(process.env.E2E_FIXTURE_RECORD,JSON.stringify({base,args:args.slice(0,5),completed:[...completed]}));})().catch(e=>{console.error(e);process.exitCode=1;});`);
  const child = spawnSync('/bin/bash', ['-c', commands, 'fixture', join(root, 'scripts/e2e.sh')], {
    cwd: root, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, MONGO_URI: 'mongodb://127.0.0.1:27018/test?directConnection=true', MONGO_DB_OVERRIDE: '',
      E2E_LOCAL_MONGO_PORT: '27018', E2E_MONGO_CONTAINER: '', E2E_FIXTURE_NODE: process.execPath,
      E2E_FIXTURE_YARN: yarn, E2E_FIXTURE_DOCKER: docker, E2E_FIXTURE_RECORD: record,
      E2E_FIXTURE_DOCKER_FAIL: '', E2E_FIXTURE_YARN_FAIL: '', ...overrides },
  });
  assert.equal(child.error, undefined);
  return { code: child.status, output: child.stdout + child.stderr, record: existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : null };
}

test('cleanup awaits every owned worker/derived database and never selects a neighbouring run or arbitrary suffix', t => {
  const r = run(t); assert.equal(r.code, 0, r.output); assert.ok(r.record, r.output);
  assert.match(r.record.base, /^idlezero_e2e_[a-f0-9]{16}$/);
  assert.deepEqual(r.record.completed, ['', '_w1', '_w2_mt', '_w3_interactive', '_w3_factord'].map(s => r.record.base + s));
  assert.equal(r.record.args[1], 'spotctl-mongo');
});
test('an overridden base is preserved while its exact worker fixture namespaces are cleaned', t => {
  const r = run(t, { MONGO_DB_OVERRIDE: 'owner_database' }); assert.equal(r.code, 0, r.output);
  assert.deepEqual(r.record?.completed, ['_w1', '_w2_mt', '_w3_interactive', '_w3_factord'].map(s => 'owner_database' + s));
});
test('the explicit second loopback endpoint uses the selected owned container', t => {
  const r = run(t, { E2E_LOCAL_MONGO_PORT: '27019', MONGO_URI: 'mongodb://127.0.0.1:27019/test', E2E_MONGO_CONTAINER: 'owned-evi-mongo' });
  assert.equal(r.code, 0, r.output); assert.equal(r.record?.args[1], 'owned-evi-mongo'); assert.equal(r.record?.completed.length, 5);
});
test('a foreign URI does not invoke cleanup or disclose its credential', t => {
  const r = run(t, { MONGO_URI: 'mongodb://fixture:fixture-secret@foreign.invalid:27018/test' });
  assert.equal(r.code, 0, r.output); assert.equal(r.record, null); assert.ok(!r.output.includes('fixture-secret'));
});
test('an unsafe override cannot inject a regex into database selection', t => {
  const r = run(t, { MONGO_DB_OVERRIDE: 'owner.*' }); assert.equal(r.code, 0, r.output); assert.equal(r.record, null); assert.match(r.output, /unsafe container or database name/);
});
test('a container option cannot become a Docker exec flag', t => {
  const r = run(t, { E2E_MONGO_CONTAINER: '--privileged' }); assert.equal(r.code, 0, r.output); assert.equal(r.record, null); assert.match(r.output, /unsafe container or database name/);
});
test('best-effort cleanup failure is disclosed and does not fabricate a failing workload', t => {
  const r = run(t, { E2E_FIXTURE_DOCKER_FAIL: '1' }); assert.equal(r.code, 0, r.output); assert.match(r.output, /manual cleanup is owed/);
});
test('cleanup failure never masks the original failing test status', t => {
  const r = run(t, { E2E_FIXTURE_DOCKER_FAIL: '1', E2E_FIXTURE_YARN_FAIL: '1' }); assert.equal(r.code, 9, r.output); assert.match(r.output, /manual cleanup is owed/);
});
test('unsupported local ports fail before running workloads or cleanup', t => {
  const r = run(t, { E2E_LOCAL_MONGO_PORT: '27020' }); assert.equal(r.code, 2, r.output); assert.equal(r.record, null); assert.match(r.output, /unsupported isolated local Mongo port/);
});
