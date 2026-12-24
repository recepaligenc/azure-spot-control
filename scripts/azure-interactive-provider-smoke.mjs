#!/usr/bin/env node
/** Anonymous Microsoft preauthentication only. Never exchanges a code or submits credentials.
 * Usage: node scripts/azure-interactive-provider-smoke.mjs --config public-config.json --out evidence.json
 * Public config: { clientId, redirectUri, bootstrapTenant? }. Optional CLI overrides use kebab-case.
 * Each case uses separate, empty browser contexts for preauth and prompt=none. Nothing is persisted
 * from those contexts. A successful smoke is NOT successful sign-in, consent, token acquisition or ARM access.
 */
import process from 'node:process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL, URL, URLSearchParams } from 'node:url';
import { setTimeout, clearTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const MICROSOFT = 'https://login.microsoftonline.com';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONSUMER = '9188040d-6c67-4c5b-b112-36a304b66dad';
const ERRORS = new Set(['login_required', 'interaction_required', 'consent_required', 'access_denied',
  'invalid_request', 'invalid_client', 'unauthorized_client', 'invalid_scope', 'invalid_resource',
  'server_error', 'temporarily_unavailable']);
const PUBLIC_KEYS = new Set(['clientId', 'redirectUri', 'bootstrapTenant']);
const OPTIONS = new Map([['--config', 'config'], ['--client-id', 'clientId'], ['--redirect-uri', 'redirectUri'],
  ['--bootstrap-tenant', 'bootstrapTenant'], ['--out', 'out'], ['--browser', 'browser'], ['--timeout-ms', 'timeoutMs']]);

export function validatePublicConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !PUBLIC_KEYS.has(key))) throw new Error('invalid_public_config');
  if (typeof input.clientId !== 'string' || !GUID.test(input.clientId)) throw new Error('invalid_client_id');
  let redirect;
  try { redirect = new URL(input.redirectUri); } catch { throw new Error('invalid_redirect_uri'); }
  if (typeof input.redirectUri !== 'string' || input.redirectUri.length > 2048 || redirect.protocol !== 'https:'
    || redirect.username || redirect.password || redirect.search || redirect.hash || redirect.origin === MICROSOFT
    || redirect.href !== input.redirectUri) throw new Error('invalid_redirect_uri');
  if (input.bootstrapTenant !== undefined && (typeof input.bootstrapTenant !== 'string'
    || !GUID.test(input.bootstrapTenant) || input.bootstrapTenant.toLowerCase() === CONSUMER)) throw new Error('invalid_bootstrap_tenant');
  return { clientId: input.clientId.toLowerCase(), redirectUri: redirect.href,
    ...(input.bootstrapTenant ? { bootstrapTenant: input.bootstrapTenant.toLowerCase() } : {}) };
}

export function parseArgs(argv, read = path => readFileSync(path, 'utf8')) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = OPTIONS.get(argv[i]);
    if (!key || Object.hasOwn(options, key) || typeof argv[i + 1] !== 'string' || argv[i + 1].startsWith('--')) throw new Error('invalid_arguments');
    options[key] = argv[i + 1];
  }
  let fromFile = {};
  if (options.config) {
    try { const raw = read(options.config); if (raw.length > 16_384) throw new Error(); fromFile = JSON.parse(raw); }
    catch { throw new Error('invalid_public_config_file'); }
    // Refuse secret-bearing/unknown keys even when a CLI value would otherwise replace them.
    validatePublicConfig(fromFile);
  }
  const config = validatePublicConfig({ ...fromFile, ...Object.fromEntries(Object.entries(options).filter(([key]) => PUBLIC_KEYS.has(key))) });
  const timeoutMs = options.timeoutMs === undefined ? 30_000 : Number(options.timeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000) throw new Error('invalid_timeout');
  if (!options.out) throw new Error('output_required');
  return { config, out: resolve(options.out), browser: options.browser, timeoutMs };
}

export function probeCases(config) {
  return [
    { id: 'identity-common', authority: 'common', scopes: ['openid', 'profile'] },
    { id: 'arm-common', authority: 'common', scopes: ['openid', 'profile', 'offline_access', 'https://management.azure.com/user_impersonation'] },
    ...(config.bootstrapTenant ? [{ id: 'arm-bootstrap', authority: config.bootstrapTenant,
      scopes: ['openid', 'profile', 'offline_access', 'https://management.azure.com/user_impersonation'] }] : []),
  ];
}

export function buildAuthorizeRequest(configInput, definition, mode) {
  const config = validatePublicConfig(configInput);
  const selected = probeCases(config).find(item => item.id === definition.id);
  if (!selected || selected.authority !== definition.authority || JSON.stringify(selected.scopes) !== JSON.stringify(definition.scopes)
    || !['preauth', 'silent'].includes(mode)) throw new Error('invalid_probe_case');
  const state = randomBytes(32).toString('base64url'), nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL(`${MICROSOFT}/${selected.authority}/oauth2/v2.0/authorize`);
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri,
    response_type: 'code', response_mode: 'query', scope: selected.scopes.join(' '),
    state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', prompt: mode === 'silent' ? 'none' : 'select_account' }).toString();
  return { url: url.href, state, nonce, verifier }; // These ephemeral values must never be serialized as evidence.
}

export function aadstsCodes(text) {
  if (typeof text !== 'string' || text.length > 4096) return [];
  return [...new Set([...text.matchAll(/\bAADSTS(\d{4,10})\b/g)].map(match => match[1]))].slice(0, 4);
}

/** Fixed-schema result: never returns supplied URL, arbitrary errors/descriptions, tokens or state. */
export function createCallbackValidator(redirectUri, expectedState) {
  const redirect = new URL(redirectUri);
  if (!/^[A-Za-z0-9_-]{43}$/.test(expectedState)) throw new Error('invalid_expected_state');
  let consumed = false;
  return (rawUrl, method = 'GET') => {
    const reject = reason => ({ category: 'callback_rejected', reason });
    if (typeof rawUrl !== 'string' || rawUrl.length > 16_384) return reject('callback_size');
    let url; try { url = new URL(rawUrl); } catch { return reject('malformed_callback'); }
    if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.username || url.password) return reject('foreign_callback');
    if (consumed) return reject('replayed_callback');
    consumed = true;
    if (method !== 'GET' || url.hash) return reject('callback_format');
    for (const name of ['state', 'error', 'code', 'error_description', 'access_token', 'id_token']) {
      if (url.searchParams.getAll(name).length > 1) return reject('duplicate_parameter');
    }
    const state = url.searchParams.get('state');
    if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || !timingSafeEqual(Buffer.from(state), Buffer.from(expectedState))) return reject('state_mismatch');
    if (url.searchParams.has('access_token') || url.searchParams.has('id_token')) return reject('unexpected_token_response');
    const code = url.searchParams.get('code'), error = url.searchParams.get('error');
    if (code !== null && error !== null) return reject('ambiguous_response');
    if (code !== null) return { category: 'unexpected_authorization_code', stateMatched: true, tokenExchangeAttempted: false };
    const description = url.searchParams.get('error_description') ?? '';
    if (!error || !/^[a-z][a-z0-9_]{0,63}$/.test(error) || description.length > 4096) return reject('invalid_error_response');
    return { category: 'oauth_error', error: ERRORS.has(error) ? error : 'unrecognized_error',
      aadsts: aadstsCodes(description), stateMatched: true };
  };
}

/** All callback-origin traffic is blocked, including unrelated paths and HTTP redirect hops.
 * Only GETs to the pinned Microsoft login host, its exact consumer SSO host, and passive Microsoft
 * CDN assets may reach the network. The common identity endpoint uses login.live.com for an anonymous
 * consumer-session check; blocking that iframe strands prompt=none before it can report no session.
 * A dedicated Chromium Fetch interceptor enforces this before each network request; it does not fulfill
 * provider replies and is not a fixture. Never attach this smoke to an existing browser session.
 */
export function requestPolicy(rawUrl, method, resourceType, redirectUri) {
  let url; try { url = new URL(rawUrl); } catch { return 'block'; }
  if (url.origin === new URL(redirectUri).origin) return 'callback';
  if (url.protocol !== 'https:' || url.username || url.password || method !== 'GET') return 'block';
  if (url.origin === MICROSOFT) return 'allow';
  if (url.origin === 'https://login.live.com') return 'allow';
  const passive = ['Script', 'Stylesheet', 'Image', 'Font'].includes(resourceType);
  if (passive && ['aadcdn.msauth.net', 'aadcdn.msftauth.net', 'logincdn.msauth.net', 'logincdn.msftauth.net'].includes(url.hostname)
    && url.port === '') return 'allow';
  return 'block';
}

/** Reusable callback boundary for a separately authorized, user-attended proof runner.
 * onUrl receives the URL in memory only, once. The caller owns state/code validation and its deadline.
 * No provider response is mocked: only delivery to the live application's callback is intercepted.
 * Do not log onUrl's argument or enable browser tracing/HAR in a credential-bearing proof runner.
 */
export async function interceptExactCallback(page, redirectUri, onUrl) {
  const redirect = new URL(validatePublicConfig({ clientId: '00000000-0000-0000-0000-000000000000', redirectUri }).redirectUri);
  if (typeof onUrl !== 'function') throw new Error('callback_handler_required');
  const cdp = await page.context().newCDPSession(page);
  const mainFrameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
  let consumed = false, closed = false;
  let settle;
  const completion = new Promise(resolve => { settle = resolve; });
  const body = Buffer.from('<!doctype html><meta charset="utf-8"><title>Microsoft return received</title>'
    + '<script>history.replaceState(null,"",location.pathname)</script>'
    + '<p>Microsoft return received. Continue in the test runner.</p>').toString('base64');
  const listener = async event => {
    try {
      const url = new URL(event.request.url);
      if (closed || consumed || event.frameId !== mainFrameId || event.request.method !== 'GET' || event.resourceType !== 'Document'
        || url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.username || url.password || url.hash) {
        await cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
        return;
      }
      consumed = true;
      await cdp.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 200, responseHeaders: [
        { name: 'Content-Type', value: 'text/html; charset=utf-8' },
        { name: 'Cache-Control', value: 'no-store' }, { name: 'Referrer-Policy', value: 'no-referrer' },
        { name: 'Content-Security-Policy', value: "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" },
      ], body });
      await onUrl(event.request.url);
      settle({ intercepted: true, handlerCompleted: true });
    } catch { settle({ intercepted: consumed, handlerCompleted: false }); }
  };
  cdp.on('Fetch.requestPaused', listener);
  try { await cdp.send('Fetch.enable', { patterns: [{ urlPattern: redirect.origin + '/*', requestStage: 'Request' }] }); }
  catch { await cdp.detach().catch(() => {}); throw new Error('callback_interceptor_unavailable'); }
  return { completion, close: async () => {
    closed = true;
    settle({ intercepted: consumed, handlerCompleted: false });
    // Caller closes its dedicated page/context first; detaching a paused request must never send it live.
    await page.close().catch(() => {});
    cdp.off('Fetch.requestPaused', listener);
    await cdp.detach().catch(() => {});
  } };
}

async function runProbe(browser, config, definition, mode, timeoutMs) {
  const request = buildAuthorizeRequest(config, definition, mode);
  const validateCallback = createCallbackValidator(config.redirectUri, request.state);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const mainFrameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
  let outcome, providerRequests = 0, blockedRequests = 0;
  const started = Date.now();
  const finish = value => { outcome ??= value; };
  const deadline = setTimeout(() => {
    finish({ category: 'timeout' });
    context.close().catch(() => {}); // Also interrupts an in-flight page evaluation/navigation.
  }, timeoutMs);
  try {
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    cdp.on('Fetch.requestPaused', async event => {
      try {
        const policy = requestPolicy(event.request.url, event.request.method, event.resourceType, config.redirectUri);
        if (policy === 'callback') {
          // Abort BEFORE classification, so even malformed/foreign/replayed callbacks cannot hit the application.
          await cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
          if (event.resourceType === 'Document' && event.frameId === mainFrameId) finish(validateCallback(event.request.url, event.request.method));
        } else if (policy === 'allow') {
          providerRequests++;
          await cdp.send('Fetch.continueRequest', { requestId: event.requestId });
        } else {
          blockedRequests++;
          await cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
          if (event.resourceType === 'Document' && event.frameId === mainFrameId) {
            const host = new URL(event.request.url).hostname;
            finish({ category: 'navigation_blocked', destinationCategory: host === 'login.live.com' ? 'microsoft_consumer_login' : 'other' });
          }
        }
      } catch { finish({ category: 'interception_failed' }); }
    });
    page.goto(request.url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(error => {
      // Callback interception intentionally aborts navigation. Do not serialize Playwright's URL-bearing error.
      if (!outcome && error.name === 'TimeoutError') finish({ category: 'timeout' });
    });
    while (!outcome && Date.now() - started < timeoutMs) {
      try {
        if (await page.locator('input[name="loginfmt"]').isVisible()) {
          finish({ category: mode === 'preauth' ? 'sign_in_form' : 'unexpected_interactive_form' });
        } else {
          const codes = await page.evaluate(() => {
            // eslint-disable-next-line no-undef
            const text = (document.body?.innerText ?? '').slice(0, 4096);
            return [...new Set([...text.matchAll(/\bAADSTS(\d{4,10})\b/g)].map(match => match[1]))].slice(0, 4);
          });
          if (codes.length) finish({ category: 'provider_error_page', aadsts: codes });
        }
      } catch { /* navigation replaces the document; the finite deadline still applies */ }
      if (!outcome) await delay(100);
    }
    outcome ??= { category: 'timeout' };
    return { case: definition.id, mode, ...outcome, providerRequests, blockedRequests, durationMs: Date.now() - started };
  } finally { clearTimeout(deadline); await context.close(); }
}

export function assess(probes, expectedCases = ['identity-common', 'arm-common']) {
  const completeMatrix = expectedCases.length >= 2 && new Set(expectedCases).size === expectedCases.length
    && probes.length === expectedCases.length * 2
    && expectedCases.every(id => ['preauth', 'silent'].every(mode => probes.filter(probe => probe.case === id && probe.mode === mode).length === 1));
  const completed = completeMatrix && probes.every(probe => probe.providerRequests > 0
    && (probe.mode === 'preauth' ? probe.category === 'sign_in_form'
      : probe.category === 'oauth_error' && ['login_required', 'interaction_required', 'consent_required'].includes(probe.error)));
  return { result: completed ? 'PREAUTH_SMOKE_COMPLETE' : 'PREAUTH_SMOKE_INCOMPLETE',
    successfulSignIn: false, consentCompleted: false, tokenExchangeAttempted: false,
    azureAccessValidated: false, automaticDirectoryDiscoveryValidated: false };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (existsSync(options.out)) throw new Error('output_exists');
  const root = realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  // Playwright debug output can include full authorization/callback URLs. This CLI never emits it.
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  const { chromium } = require('playwright-core');
  let browser;
  const probes = [];
  try {
    browser = await chromium.launch({ ...(options.browser ? { executablePath: options.browser }
      : existsSync('/usr/bin/google-chrome') ? { executablePath: '/usr/bin/google-chrome' } : {}),
      headless: true, timeout: 15_000, args: ['--disable-background-networking', '--no-first-run'] });
    for (const definition of probeCases(options.config)) {
      for (const mode of ['preauth', 'silent']) probes.push(await runProbe(browser, options.config, definition, mode, options.timeoutMs));
    }
    const redirect = new URL(options.config.redirectUri);
    const result = { schemaVersion: 1, observedAt: new Date().toISOString(), root, browserVersion: browser.version(),
      publicConfig: { clientId: options.config.clientId, redirectOrigin: redirect.origin, redirectPath: redirect.pathname,
        bootstrapTenant: options.config.bootstrapTenant ?? null },
      boundary: 'Genuine Microsoft preauthentication in fresh anonymous contexts. No credentials, consent, token exchange, ARM calls, existing profiles or application callbacks.',
      credentialsSubmitted: false, existingSessionsUsed: false, providerMocked: false, applicationCallbackDelivered: false,
      ...assess(probes, probeCases(options.config).map(item => item.id)), probes };
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ result: result.result, probes: probes.length }) + '\n');
    return result.result === 'PREAUTH_SMOKE_COMPLETE' ? 0 : 1;
  } finally { await browser?.close(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    // Runtime/parse errors can contain URLs, command arguments or configuration contents.
    process.stderr.write('Microsoft preauth smoke failed; no authentication or Azure acceptance is claimed.\n');
    process.exitCode = 1;
  });
}
