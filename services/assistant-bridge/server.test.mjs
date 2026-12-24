// ASSIST-F-004 — the personal Claude bridge, happy path (§1.22) plus the token refusal the plan names (A5).
// Run: node --test services/assistant-bridge/server.test.mjs. No CLI is started and no network leaves this machine:
// the runner and the spawn are fakes, and the server listens on an ephemeral loopback port.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { cliArgs, createBridge, runClaude } from './server.mjs';

const secrets = { bridgeToken: 'bridge-token-not-real', oauthToken: 'oauth-token-not-real' };
const body = { model: 'claude-sonnet-5-5', system: 'sys', prompt: '<user>\nhello\n</user>', schema: { type: 'object' } };

async function withBridge(runner, fn) {
  const server = createBridge(secrets, runner);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('cliArgs turns every capability off and passes the given system prompt, schema and model', () => {
  const schema = { type: 'object', properties: { kind: { type: 'string' } } };
  assert.deepEqual(cliArgs({ system: 'the system', schema, model: 'claude-sonnet-5-5' }), [
    '-p',
    '--tools', '',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt', 'the system',
    '--json-schema', JSON.stringify(schema),
    '--output-format', 'json',
    '--model', 'claude-sonnet-5-5',
  ]);
});

test('POST /v1/complete with the token runs once and returns the output; without it, 401 and no run (A5)', async () => {
  const runs = [];
  const runner = async (b, s) => {
    runs.push({ b, s });
    return { ok: true, output: { kind: 'answer', text: 'x' }, durationMs: 5 };
  };
  await withBridge(runner, async (base) => {
    const ok = await fetch(`${base}/v1/complete`, {
      method: 'POST',
      headers: { 'x-assistant-bridge-token': secrets.bridgeToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, output: { kind: 'answer', text: 'x' }, durationMs: 5 });
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].b, body);
    assert.equal(runs[0].s, secrets);

    const refused = await fetch(`${base}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(refused.status, 401);
    assert.deepEqual(await refused.json(), { ok: false, category: 'unauthorized' });
    assert.equal(runs.length, 1);
  });
});

test('GET /health reports a configured bridge', async () => {
  await withBridge(async () => assert.fail('the health check must not run the CLI'), async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, configured: true });
  });
});

test('runClaude runs the CLI in a clean env and returns its structured output', async () => {
  const spawns = [];
  let stdinText = '';
  const spawnImpl = (bin, args, opts) => {
    spawns.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', (c) => { stdinText += c; });
    child.stdin.on('finish', () => {
      child.stdout.write('{"is_error":false,"structured_output":{"kind":"answer","text":"x"},"duration_ms":5}');
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  };

  const r = await runClaude(body, secrets, spawnImpl);

  assert.equal(r.ok, true);
  assert.deepEqual(r.output, { kind: 'answer', text: 'x' });
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, cliArgs(body));
  assert.equal(stdinText, body.prompt);
  const { cwd, env } = spawns[0].opts;
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, secrets.oauthToken);
  assert.equal(env.HOME, cwd);
  assert.deepEqual(Object.keys(env).sort(), [
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR',
    'DISABLE_AUTOUPDATER',
    'DISABLE_TELEMETRY',
    'HOME',
    'PATH',
  ]);
});
