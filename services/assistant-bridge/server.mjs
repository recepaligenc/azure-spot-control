// ASSIST-F-004 — the personal Claude bridge for the Assistant (design/ui-redesign-2026-12/ASSIST-F-004-PLAN.md).
//
// One job: turn one authenticated POST /v1/complete into ONE run of the Claude Code CLI with EVERY tool off, and
// return its structured output. Planner-owned (authentication + a live-external call, global §1.17 2(b)).
//
// - Auth: header `x-assistant-bridge-token: <BRIDGE_TOKEN>`, compared in constant time; anything else gets 401. The network
//   only narrows who can try (plan §2.1) — this check is the boundary.
// - The CLI runs with no tools, no MCP servers, no settings files, no slash commands, no session saved, in a fresh
//   empty directory (no CLAUDE.md to discover), with the caller's system prompt and JSON schema. The prompt goes on
//   stdin, never on the command line.
// - Secrets (the subscription token, the bridge token) come from Vault at start through this container's own scoped
//   token, or from the environment in tests. They are never logged, and any error text is scrubbed of them.
// - One run at a time; a queue of 2; beyond that 503.
// - ASSISTANT_BRIDGE_DEBUG=true logs start/end, request id, duration and outcome — never prompt, reply or secrets.

import { spawn } from 'node:child_process';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.BRIDGE_PORT || 8090);
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const RUN_TIMEOUT_MS = 25_000;
const MAX_BODY = 512 * 1024;
const MAX_QUEUE = 2;
const DEBUG = process.env.ASSISTANT_BRIDGE_DEBUG === 'true';
const MODEL_RE = /^claude-[a-z0-9.-]{1,60}$/;

const log = (event, fields = {}) => {
  if (DEBUG || event === 'error' || event === 'listening') console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
};

/** Reads this container's two secrets: Vault (scoped token file) in the stack, plain env in tests. */
export async function loadSecrets(env = process.env) {
  if (env.VAULT_ADDR && env.VAULT_CREDENTIALS_FILE) {
    const creds = readFileSync(env.VAULT_CREDENTIALS_FILE, 'utf8');
    const token = /^SCOPED_TOKEN=(.+)$/m.exec(creds)?.[1]?.trim();
    if (!token) throw new Error('bridge: no SCOPED_TOKEN in the Vault credentials file');
    const res = await fetch(`${env.VAULT_ADDR}/v1/${env.VAULT_SECRET_PATH || 'secret/data/idlezero-assistant-bridge'}`, {
      headers: { 'X-Vault-Token': token },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`bridge: Vault read failed with HTTP ${res.status}`);
    const data = (await res.json())?.data?.data ?? {};
    return { bridgeToken: String(data.BRIDGE_TOKEN || ''), oauthToken: String(data.CLAUDE_CODE_OAUTH_TOKEN || '') };
  }
  return { bridgeToken: String(env.BRIDGE_TOKEN || ''), oauthToken: String(env.CLAUDE_CODE_OAUTH_TOKEN || '') };
}

const digest = (s) => createHash('sha256').update(s).digest();
export const TOKEN_HEADER = 'x-assistant-bridge-token';
/** Constant-time token check (hash both sides so lengths never leak). */
export function tokenOk(header, expected) {
  if (!expected || typeof header !== 'string' || header.length === 0) return false;
  return timingSafeEqual(digest(header), digest(expected));
}

/** The exact CLI arguments — every capability off. Exported so a test pins them. */
export function cliArgs({ system, schema, model }) {
  return [
    '-p',
    '--tools', '',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt', system,
    '--json-schema', JSON.stringify(schema),
    '--output-format', 'json',
    '--model', model,
  ];
}

const scrub = (text, secrets) => {
  let out = String(text ?? '');
  for (const s of secrets) if (s) out = out.split(s).join('[secret]');
  return out.slice(0, 300);
};

/** Classifies a failed run without exposing its text to the caller. */
function category(stderr, stdout) {
  const t = `${stderr}\n${stdout}`.toLowerCase();
  if (/oauth|unauthori[sz]ed|invalid.*token|token.*expired|not logged in|login/.test(t)) return 'auth';
  if (/rate.?limit|usage limit|quota|429/.test(t)) return 'limit';
  return 'failed';
}

/** Runs the CLI once. Resolves `{ok:true, output}` or `{ok:false, category}`; never throws. */
export function runClaude({ system, prompt, schema, model }, secrets, spawnImpl = spawn) {
  return new Promise((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), 'ab-'));
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      CLAUDE_CONFIG_DIR: join(dir, '.claude'),
      CLAUDE_CODE_OAUTH_TOKEN: secrets.oauthToken,
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    const child = spawnImpl(CLAUDE_BIN, cliArgs({ system, schema, model }), { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      resolve(r);
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ ok: false, category: 'timeout' }); }, RUN_TIMEOUT_MS);
    child.stdout.on('data', (b) => { if (stdout.length < 1_000_000) stdout += b; });
    child.stderr.on('data', (b) => { if (stderr.length < 100_000) stderr += b; });
    child.on('error', () => finish({ ok: false, category: 'failed' }));
    child.on('close', (code) => {
      if (code !== 0) {
        log('error', { stage: 'cli', code, detail: scrub(stderr || stdout, [secrets.oauthToken, secrets.bridgeToken]) });
        return finish({ ok: false, category: category(stderr, stdout) });
      }
      try {
        const j = JSON.parse(stdout);
        if (j.is_error || j.structured_output === undefined || j.structured_output === null) {
          return finish({ ok: false, category: category(String(j.result ?? ''), '') === 'failed' ? 'unusable' : category(String(j.result ?? ''), '') });
        }
        finish({ ok: true, output: j.structured_output, durationMs: j.duration_ms });
      } catch {
        finish({ ok: false, category: 'unusable' });
      }
    });
    child.stdin.end(prompt);
  });
}

/** Validates the request body shape (the api is trusted for content, not for shape). */
export function parseBody(raw) {
  let b;
  try { b = JSON.parse(raw); } catch { return null; }
  if (!b || typeof b !== 'object') return null;
  const { system, prompt, schema, model } = b;
  if (typeof system !== 'string' || system.length < 1 || system.length > 20_000) return null;
  if (typeof prompt !== 'string' || prompt.length < 1 || prompt.length > 400_000) return null;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;
  if (typeof model !== 'string' || !MODEL_RE.test(model)) return null;
  return { system, prompt, schema, model };
}

export function createBridge(secrets, runner = runClaude) {
  let active = 0;
  let admitted = 0; // requests accepted and not yet finished (reading body, waiting or running)
  const waiting = [];
  const acquire = () => new Promise((res) => { if (active === 0) { active = 1; res(); } else waiting.push(res); });
  const release = () => { const next = waiting.shift(); if (next) next(); else active = 0; };

  return createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, configured: Boolean(secrets.oauthToken && secrets.bridgeToken) });
    if (req.method !== 'POST' || req.url !== '/v1/complete') return send(404, { ok: false, category: 'not-found' });
    if (!tokenOk(req.headers[TOKEN_HEADER], secrets.bridgeToken)) return send(401, { ok: false, category: 'unauthorized' });
    if (!secrets.oauthToken) return send(503, { ok: false, category: 'unconfigured' });
    if (admitted >= MAX_QUEUE + 1) return send(503, { ok: false, category: 'busy' });
    admitted += 1;
    let counted = true;
    const leave = () => { if (counted) { counted = false; admitted -= 1; } };
    res.on('close', leave);

    let raw = '';
    let tooBig = false;
    req.on('data', (c) => { raw += c; if (raw.length > MAX_BODY) { tooBig = true; req.destroy(); } });
    req.on('end', async () => {
      if (tooBig) return;
      const body = parseBody(raw);
      if (!body) return send(400, { ok: false, category: 'bad-request' });
      const id = randomUUID();
      await acquire();
      const t0 = Date.now();
      log('run-start', { id, model: body.model, promptChars: body.prompt.length });
      try {
        const r = await runner(body, secrets);
        log('run-end', { id, ok: r.ok, category: r.ok ? undefined : r.category, ms: Date.now() - t0 });
        send(r.ok ? 200 : 502, r);
      } finally {
        release();
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--healthcheck')) {
    fetch(`http://127.0.0.1:${PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
  } else {
    const secrets = await loadSecrets();
    if (!secrets.bridgeToken) { console.error('bridge: BRIDGE_TOKEN missing — refusing to start'); process.exit(1); }
    createBridge(secrets).listen(PORT, () => log('listening', { port: PORT, configured: Boolean(secrets.oauthToken) }));
  }
}
