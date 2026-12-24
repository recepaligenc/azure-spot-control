#!/usr/bin/env node
/** User-attended REAL provider feasibility proof. Not a product E2E or a deployment script.
 * node scripts/azure-interactive-discovery-proof.mjs --config public.json --api-container <api> --out proof.json
 * Start only with a test account whose Azure subscription is in a DIFFERENT tenant from bootstrap.
 * The user enters credentials and consent in Microsoft's fresh browser; the runner never fills them.
 */
import process from 'node:process';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { URL, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { setTimeout, clearTimeout } from 'node:timers';
import { interceptExactCallback, validatePublicConfig } from './azure-interactive-provider-smoke.mjs';
const require = createRequire(import.meta.url);
const { validateConfig } = require('./azure-interactive-discovery-proof-worker.cjs');

export async function guardProofRequest(route, activePage) {
  try {
    // Block the FIRST popup/new-target request, before it can redirect around the active page's CDP guard.
    if (!activePage || route.request().frame().page() !== activePage) return await route.abort('blockedbyclient');
    await route.continue();
  } catch { await route.abort('blockedbyclient').catch(() => {}); }
}

export function parseProofArgs(args) {
  const input = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--config', '--api-container', '--out'].includes(args[i]) || Object.hasOwn(input, args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('invalid-arguments');
    input[args[i]] = args[i + 1];
  }
  if (!input['--config'] || !input['--out'] || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(input['--api-container'] ?? '')) throw new Error('invalid-arguments');
  return { configPath: resolve(input['--config']), out: resolve(input['--out']), container: input['--api-container'] };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseProofArgs(args);
  if (existsSync(options.out)) throw new Error('output-exists');
  const text = readFileSync(options.configPath, 'utf8');
  if (text.length > 16_384) throw new Error('invalid-public-config');
  const config = validateConfig(validatePublicConfig(JSON.parse(text)));
  // Playwright debug output contains URLs. Never let ambient diagnostics serialize real OAuth values.
  delete process.env.DEBUG; delete process.env.PWDEBUG; delete process.env.DEBUG_FILE;
  const workerSource = readFileSync(new URL('./azure-interactive-discovery-proof-worker.cjs', import.meta.url), 'utf8');
  const worker = spawn('docker', ['exec', '-i', '-e', 'SPOT_DISCOVERY_PROOF_WORKER=true', options.container, 'node', '-e', workerSource],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity });
  const pending = [];
  let unavailable = false;
  const rejectAll = () => { unavailable = true; for (const waiter of pending.splice(0)) waiter.reject(new Error('proof-worker-unavailable')); };
  worker.on('error', rejectAll);
  worker.on('exit', rejectAll);
  worker.stdin.on('error', rejectAll);
  lines.on('line', line => {
    const waiter = pending.shift();
    if (!waiter) return;
    try {
      if (line.length > 32_768) throw new Error();
      waiter.resolve(JSON.parse(line));
    } catch { waiter.reject(new Error('proof-worker-protocol')); }
  });
  const send = message => new Promise((resolveMessage, reject) => {
    if (unavailable) { reject(new Error('proof-worker-unavailable')); return; }
    pending.push({ resolve: resolveMessage, reject });
    worker.stdin.write(JSON.stringify(message) + '\n');
  });
  let browser, context, result, activePage, stopped = false;
  const phases = [];
  const startedAt = new Date().toISOString();
  const stop = () => { stopped = true; rejectAll(); worker.kill('SIGTERM'); browser?.close().catch(() => {}); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  const deadline = setTimeout(stop, 10 * 60_000);
  try {
    let next = await send({ type: 'start', config });
    if (stopped) throw new Error('proof-cancelled');
    const { chromium } = require('playwright-core');
    if (next.type === 'authorize') {
      browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: false,
        args: ['--disable-background-networking', '--no-first-run'] });
      context = await browser.newContext({ serviceWorkers: 'block' });
      await context.route('**/*', route => guardProofRequest(route, activePage));
    }
    for (let stage = 0; stage < 2 && next.type === 'authorize'; stage++) {
      if (stopped) throw new Error('proof-cancelled');
      const authorize = new URL(next.authorizeUrl);
      if (authorize.origin !== 'https://login.microsoftonline.com' || authorize.searchParams.get('client_id') !== config.clientId ||
          authorize.searchParams.get('redirect_uri') !== config.redirectUri || !['bootstrap', 'resource'].includes(next.purpose)) throw new Error('invalid-worker-authorization');
      phases.push({ purpose: next.purpose, startedAt: new Date().toISOString() });
      process.stdout.write(JSON.stringify({ phase: next.purpose, userAction: 'Complete Microsoft sign-in, MFA and consent in the separate test browser.' }) + '\n');
      const page = await context.newPage();
      activePage = page;
      let response;
      const guard = await interceptExactCallback(page, config.redirectUri, async url => { response = await send({ type: 'callback', url }); });
      const pageClosed = new Promise((_, reject) => page.once('close', () => reject(new Error('test-browser-closed'))));
      // A user can close the page while goto is still pending. Consume immediately, while the
      // original promise remains in the race so cancellation still produces an incomplete result.
      pageClosed.catch(() => {});
      try {
        await page.goto(authorize.href, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        const intercepted = await Promise.race([guard.completion, pageClosed]);
        if (!intercepted.handlerCompleted || !response) throw new Error('callback-not-completed');
        next = response;
      } finally {
        // Attach a rejection consumer before intentional close; real user close still rejects the race.
        pageClosed.catch(() => {});
        await guard.close();
      }
    }
    if (next.type !== 'result') throw new Error('proof-not-completed');
    const verdicts = new Set(['provider-discovery-proven', 'cross-tenant-msa-proof-missing', 'resource-subscription-proof-missing',
      'provider-proof-not-completed', 'worker-unavailable']);
    if (!verdicts.has(next.verdict)) throw new Error('invalid-proof-result');
    // Whitelist every persisted field; never spread IPC objects containing an authorization URL.
    result = { verdict: next.verdict, personalIdentityVerified: next.personalIdentityVerified === true,
      samePersonalAccountVerified: next.samePersonalAccountVerified === true,
      differentTenantDiscovered: next.differentTenantDiscovered === true,
      ...Object.fromEntries(['tenantCount', 'enabledSubscriptionCount', 'resourceGroupCount']
        .filter(key => Number.isSafeInteger(next[key]) && next[key] >= 0 && next[key] <= 1000).map(key => [key, next[key]])) };
  } catch {
    result = { verdict: 'provider-proof-not-completed' };
  } finally {
    clearTimeout(deadline);
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    worker.stdin.end(); worker.kill('SIGTERM'); lines.close();
  }
  const report = { schemaVersion: 1, startedAt, finishedAt: new Date().toISOString(), ...result, phases,
    providerMocked: false, successfulProductE2e: false, productionCallbackDelivered: false,
    connectionPersisted: false, cloudResourcesModified: false, existingBrowserSessionsUsed: false,
    boundary: 'Own confidential client and real Microsoft/ARM; callback intercepted only for isolated provider proof. No product connection is created. User consent may create a Microsoft grant or a configured B2B guest.' };
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  process.stdout.write(JSON.stringify({ verdict: report.verdict, successfulProductE2e: false }) + '\n');
  return report.verdict === 'provider-discovery-proven' ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    process.stderr.write('Provider proof could not start; no successful connection or E2E is claimed.\n'); process.exitCode = 1;
  });
}
