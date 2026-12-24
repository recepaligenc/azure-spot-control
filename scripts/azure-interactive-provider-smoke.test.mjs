import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { validatePublicConfig, parseArgs, probeCases, buildAuthorizeRequest, createCallbackValidator,
  requestPolicy, assess, aadstsCodes, interceptExactCallback } from './azure-interactive-provider-smoke.mjs';

const config = { clientId: '11111111-2222-3333-4444-555555555555', redirectUri: 'https://app.example/api/mt/azure-interactive/callback' };
const bootstrapTenant = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const canary = 'SECRET_CANARY_NEVER_SERIALIZE';
const state = 'x'.repeat(43);
const callback = params => config.redirectUri + '?' + new URLSearchParams({ state, ...params });
const validator = () => createCallbackValidator(config.redirectUri, state);

test('CLI reads only public configuration and rejects unknown, secret-bearing, duplicate and incomplete arguments', () => {
  const read = () => JSON.stringify({ ...config, bootstrapTenant });
  const result = parseArgs(['--config', 'public.json', '--out', 'evidence.json', '--timeout-ms', '1500'], read);
  assert.deepEqual(result.config, { ...config, bootstrapTenant }); assert.equal(result.timeoutMs, 1500);
  assert.deepEqual(parseArgs(['--client-id', config.clientId, '--redirect-uri', config.redirectUri, '--out', 'evidence.json']).config, config);
  for (const args of [[], ['--out'], ['--out', 'one', '--out', 'two'], ['--secret', canary], ['--profile', canary]]) assert.throws(() => parseArgs(args));
  for (const timeout of ['0', '999', '60001', 'NaN', '1000.5']) assert.throws(() => parseArgs(['--config', 'x', '--out', 'y', '--timeout-ms', timeout], read));
  assert.throws(() => parseArgs(['--config', 'x', '--out', 'y'], () => JSON.stringify({ ...config, clientSecret: canary })));
  assert.throws(() => parseArgs(['--config', 'x', '--out', 'y'], () => ' '.repeat(16_385)));
});

test('configuration never accepts alternate authority, consumer bootstrap, ambiguous callback or embedded credentials', () => {
  for (const redirectUri of ['http://app.example/callback', 'https://user:secret@app.example/callback',
    config.redirectUri + '?state=' + canary, config.redirectUri + '#token=' + canary,
    'https://login.microsoftonline.com/callback', 'https://APP.example/callback']) assert.throws(() => validatePublicConfig({ ...config, redirectUri }));
  for (const bootstrapTenant of ['common', 'consumers', 'customer.example', '9188040d-6c67-4c5b-b112-36a304b66dad', '../common']) assert.throws(() => validatePublicConfig({ ...config, bootstrapTenant }));
  assert.throws(() => validatePublicConfig({ ...config, authority: 'https://attacker.example' }));
});

test('identity and ARM probes use exact registered callback, fresh state/nonce and correctly derived S256 PKCE', () => {
  const configured = { ...config, bootstrapTenant }, seen = new Set();
  const cases = probeCases(configured); assert.deepEqual(cases.map(item => item.id), ['identity-common', 'arm-common', 'arm-bootstrap']);
  assert.equal(probeCases(config).length, 2);
  for (const definition of cases) for (const mode of ['preauth', 'silent']) {
    const request = buildAuthorizeRequest(configured, definition, mode), url = new URL(request.url);
    assert.equal(url.origin, 'https://login.microsoftonline.com');
    assert.equal(url.pathname, `/${definition.authority}/oauth2/v2.0/authorize`);
    assert.equal(url.searchParams.get('redirect_uri'), config.redirectUri);
    assert.equal(url.searchParams.get('response_type'), 'code'); assert.equal(url.searchParams.get('response_mode'), 'query');
    assert.equal(url.searchParams.get('scope'), definition.id === 'identity-common' ? 'openid profile' : 'openid profile offline_access https://management.azure.com/user_impersonation');
    assert.equal(url.searchParams.get('prompt'), mode === 'silent' ? 'none' : 'select_account');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(request.verifier).digest('base64url'));
    assert.equal(url.searchParams.has('client_secret'), false);
    for (const value of [request.state, request.nonce, request.verifier]) { assert.equal(seen.has(value), false); seen.add(value); }
  }
  assert.throws(() => buildAuthorizeRequest(config, { ...cases[0], authority: 'attacker.example' }, 'silent'));
  assert.throws(() => buildAuthorizeRequest(config, cases[0], 'consent'));
});

test('silent callback safely records expected error and numeric diagnostic only, consuming its state once', () => {
  const check = validator();
  const url = callback({ error: 'login_required', error_description: `AADSTS50058: ${canary}`, correlation_id: canary, code_verifier: canary });
  const result = check(url);
  assert.deepEqual(result, { category: 'oauth_error', error: 'login_required', aadsts: ['50058'], stateMatched: true });
  assert.equal(JSON.stringify(result).includes(canary), false); assert.equal(JSON.stringify(result).includes(state), false);
  assert.deepEqual(check(url), { category: 'callback_rejected', reason: 'replayed_callback' });
});

test('foreign origin/path do not match registered callback and cannot consume a later valid state', () => {
  const check = validator();
  for (const foreign of ['https://evil.example/api/mt/azure-interactive/callback', config.redirectUri + '/suffix',
    'https://user:secret@app.example/api/mt/azure-interactive/callback', 'http://app.example/api/mt/azure-interactive/callback']) {
    assert.equal(check(foreign + '?' + new URLSearchParams({ state, error: 'login_required' })).reason, 'foreign_callback');
  }
  assert.equal(check(callback({ error: 'interaction_required' })).category, 'oauth_error');
});

test('mismatched, duplicated, absent, fragment and wrong-method callback data are rejected without raw output', () => {
  const cases = [
    [callback({ state: 'wrong', error: 'login_required' }), 'GET', 'state_mismatch'],
    [callback({ state: 'é'.repeat(43), error: 'login_required' }), 'GET', 'state_mismatch'],
    [config.redirectUri + '?error=login_required', 'GET', 'state_mismatch'],
    [callback({ error: 'login_required' }) + '&state=' + state, 'GET', 'duplicate_parameter'],
    [callback({ error: 'login_required' }) + '&error=access_denied', 'GET', 'duplicate_parameter'],
    [callback({ error: 'login_required' }) + '#' + canary, 'GET', 'callback_format'],
    [callback({ error: 'login_required' }), 'POST', 'callback_format'],
    [callback({ error: 'login_required', code: canary }), 'GET', 'ambiguous_response'],
    [callback({ access_token: canary }), 'GET', 'unexpected_token_response'],
    [callback({ id_token: canary }), 'GET', 'unexpected_token_response'],
  ];
  for (const [url, method, reason] of cases) { const result = validator()(url, method); assert.equal(result.reason, reason); assert.equal(JSON.stringify(result).includes(canary), false); }
});

test('unexpected authorization code cannot be confused with successful sign-in or token exchange', () => {
  const result = validator()(callback({ code: canary }));
  assert.deepEqual(result, { category: 'unexpected_authorization_code', stateMatched: true, tokenExchangeAttempted: false });
  assert.equal(JSON.stringify(result).includes(canary), false);
  assert.equal(assess([{ ...result, mode: 'silent', providerRequests: 1 }]).result, 'PREAUTH_SMOKE_INCOMPLETE');
});

test('error output is bounded, allowlisted and never echoes arbitrary provider fields', () => {
  assert.equal(validator()(callback({ error: canary })).reason, 'invalid_error_response');
  assert.equal(validator()(callback({ error: 'unknown_but_syntactic_error', error_description: canary })).error, 'unrecognized_error');
  assert.equal(validator()(callback({ error: 'x'.repeat(65) })).reason, 'invalid_error_response');
  assert.equal(validator()(callback({ error: 'access_denied', error_description: 'x'.repeat(4097) })).reason, 'invalid_error_response');
  assert.equal(validator()(config.redirectUri + '?' + 'x'.repeat(16_385)).reason, 'callback_size');
  assert.deepEqual(aadstsCodes('AADSTS50058 AADSTS50058 AADSTS1234 AADSTS5678 AADSTS9012 AADSTS3456'), ['50058', '1234', '5678', '9012']);
  assert.deepEqual(aadstsCodes('AADSTS12345678901 AADSTS123'), []);
});

test('network policy blocks live-app callbacks, credential POSTs, foreign navigation and lookalike hosts', () => {
  assert.equal(requestPolicy(callback({ code: canary }), 'GET', 'Document', config.redirectUri), 'callback');
  assert.equal(requestPolicy('https://app.example/unrelated', 'POST', 'Document', config.redirectUri), 'callback');
  assert.equal(requestPolicy('https://login.microsoftonline.com/common/oauth2/v2.0/authorize', 'GET', 'Document', config.redirectUri), 'allow');
  for (const [url, method, resource] of [
    ['https://login.microsoftonline.com/common/GetCredentialType', 'POST', 'XHR'],
    ['https://login.microsoftonline.com.attacker.example/x', 'GET', 'Document'],
    ['https://login.microsoftonline.com:444/x', 'GET', 'Document'],
    ['https://login.live.com/ppsecure/post.srf', 'POST', 'Document'],
    ['https://login.live.com.attacker.example/', 'GET', 'Document'],
    ['https://aadcdn.msauth.net/x', 'GET', 'Document'],
    ['https://attacker.example/x', 'GET', 'Script'],
    ['http://login.microsoftonline.com/x', 'GET', 'Document'],
  ]) assert.equal(requestPolicy(url, method, resource, config.redirectUri), 'block');
  assert.equal(requestPolicy('https://aadcdn.msauth.net/asset.js', 'GET', 'Script', config.redirectUri), 'allow');
  assert.equal(requestPolicy('https://login.live.com/oauth20_authorize.srf', 'GET', 'Document', config.redirectUri), 'allow');
});

test('completed preauth is explicitly distinct from consent, Azure access and automatic directory discovery', () => {
  const good = ['identity-common', 'arm-common'].flatMap(id => [
    { case: id, mode: 'preauth', category: 'sign_in_form', providerRequests: 1 },
    { case: id, mode: 'silent', category: 'oauth_error', error: 'login_required', providerRequests: 1 }]);
  const report = assess(good);
  assert.equal(report.result, 'PREAUTH_SMOKE_COMPLETE');
  for (const key of ['successfulSignIn', 'consentCompleted', 'tokenExchangeAttempted', 'azureAccessValidated', 'automaticDirectoryDiscoveryValidated']) assert.equal(report[key], false);
  for (const invalid of [[], good.slice(0, 1), good.slice(0, 3), [good[0], good[0], ...good.slice(2)],
    [...good, { mode: 'preauth', category: 'timeout', providerRequests: 1 }],
    [{ mode: 'silent', category: 'oauth_error', error: 'invalid_client', providerRequests: 1 }],
    [{ mode: 'preauth', category: 'sign_in_form', providerRequests: 0 }]]) assert.equal(assess(invalid).result, 'PREAUTH_SMOKE_INCOMPLETE');
});

test('CDP callback boundary fulfills once without secrets, blocks foreign/replayed requests and closes before detaching', async () => {
  const calls = [], delivered = [];
  const cdp = new EventEmitter();
  cdp.send = async (method, params) => { calls.push({ method, params }); return method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'top-frame' } } } : {}; };
  cdp.detach = async () => { calls.push({ method: 'detach' }); };
  const page = { context: () => ({ newCDPSession: async () => cdp }), close: async () => { calls.push({ method: 'page.close' }); } };
  const boundary = await interceptExactCallback(page, config.redirectUri, url => { delivered.push(url); });
  assert.deepEqual(calls.find(call => call.method === 'Fetch.enable').params, { patterns: [{ urlPattern: 'https://app.example/*', requestStage: 'Request' }] });
  const fire = async (url, method = 'GET', resourceType = 'Document', frameId = 'top-frame') => {
    await cdp.listeners('Fetch.requestPaused')[0]({ requestId: 'local-request', request: { url, method }, resourceType, frameId });
  };
  await fire('https://app.example/foreign?code=' + canary);
  await fire(callback({ code: canary }), 'POST');
  await fire(callback({ code: canary }), 'GET', 'Image');
  await fire(callback({ code: canary }), 'GET', 'Document', 'subframe');
  assert.equal(delivered.length, 0);
  const exact = callback({ code: canary }); await fire(exact); await fire(exact);
  assert.deepEqual(delivered, [exact]);
  assert.deepEqual(await boundary.completion, { intercepted: true, handlerCompleted: true });
  const fulfilled = calls.filter(call => call.method === 'Fetch.fulfillRequest'); assert.equal(fulfilled.length, 1);
  assert.equal(JSON.stringify(calls).includes(canary), false);
  const html = Buffer.from(fulfilled[0].params.body, 'base64').toString();
  assert.ok(html.includes('history.replaceState')); assert.equal(html.includes(state), false); assert.equal(html.includes(canary), false);
  assert.equal(calls.some(call => call.method === 'Fetch.continueRequest'), false);
  await boundary.close();
  assert.deepEqual(calls.slice(-2).map(call => call.method), ['page.close', 'detach']);
});
