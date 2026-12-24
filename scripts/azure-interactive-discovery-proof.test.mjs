import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { URL, URLSearchParams } from 'node:url';
import { Buffer } from 'node:buffer';
import { parseProofArgs } from './azure-interactive-discovery-proof.mjs';
const { createProofSession, validateConfig, callbackCode, homeAccount } = createRequire(import.meta.url)('./azure-interactive-discovery-proof-worker.cjs');
const bootstrap = '11111111-1111-4111-8111-111111111111';
const resource = '22222222-2222-4222-8222-222222222222';
const subscription = '33333333-3333-4333-8333-333333333333';
const config = { clientId: '44444444-4444-4444-8444-444444444444', bootstrapTenant: bootstrap,
  redirectUri: 'https://application.example/api/mt/azure-interactive/callback' };
function returned(request, additions = {}) {
  const u = new URL(config.redirectUri);
  u.search = new URLSearchParams({ state: new URL(request.authorizeUrl).searchParams.get('state'), code: 'private-test-code', ...additions }).toString();
  return u.href;
}
function fixture(overrides = {}) {
  const calls = []; let clock = 1000;
  const session = createProofSession({ config, now: () => clock,
    identity: { async exchangeCode(input) {
      calls.push({ type: 'exchange', input });
      const tid = overrides.wrongTenant || new URL(input.authority).pathname.slice(1);
      const isResource = tid === resource;
      const claims = { tid, idp: overrides.workAccount || (isResource && overrides.resourceWorkAccount) ? input.authority : 'live.com' };
      const clientInfo = overrides.noClientInfo ? undefined : Buffer.from(JSON.stringify({
        uid: isResource && overrides.changedAccount ? 'different-personal-user' : 'same-personal-user',
        utid: '9188040d-6c67-4c5b-b112-36a304b66dad',
      })).toString('base64url');
      return { idToken: 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature', accessToken: 'private-arm-token', expiresIn: 3600, clientInfo };
    }, async getJwks() { return { keys: [] }; } },
    // This is explicitly a unit fixture; the real worker loads the existing cryptographic verifier.
    verifyIdToken(input) {
      calls.push({ type: 'verify', clientId: input.expectedClientId, nonce: input.expectedNonce });
      return { tid: JSON.parse(Buffer.from(input.idToken.split('.')[1], 'base64url')).tid, oid: 'fixture' };
    },
    async armGet(url, token) {
      calls.push({ type: 'arm', url, token });
      if (overrides.armGet) return overrides.armGet(url, token);
      if (url.includes('/tenants?')) return { value: [{ tenantId: bootstrap }, ...(overrides.sameTenantOnly ? [] : [{ tenantId: resource }])] };
      if (url.includes('/subscriptions?')) return { value: [{ subscriptionId: subscription, state: 'Enabled' }] };
      return { value: [{ name: 'test-rg' }] };
    } });
  return { session, calls, advance: () => { clock += 601_000; } };
}
test('only configured HTTPS interactive callback and nonconsumer directory accepted', () => {
  assert.deepEqual(validateConfig(config), config);
  for (const redirectUri of ['http://application.example/api/mt/azure-interactive/callback', config.redirectUri + '?code=secret',
    'https://application.example/not-the-callback', 'https://user:secret@application.example/api/mt/azure-interactive/callback']) {
    assert.throws(() => validateConfig({ ...config, redirectUri }));
  }
  assert.throws(() => validateConfig({ ...config, bootstrapTenant: '9188040d-6c67-4c5b-b112-36a304b66dad' }));
});
test('live runner requires explicit operator config, container and new output path arguments', () => {
  assert.throws(() => parseProofArgs([]));
  assert.throws(() => parseProofArgs(['--config', 'public.json', '--out', 'proof.json', '--api-container', '--privileged']));
  assert.throws(() => parseProofArgs(['--config', 'public.json', '--out', 'proof.json', '--api-container', 'api', '--config', 'different.json']));
  assert.equal(parseProofArgs(['--config', 'public.json', '--out', 'proof.json', '--api-container', 'api']).container, 'api');
});
test('callback rejects foreign origin, duplicate state/code and provider refusal without echoing secrets', () => {
  for (const uri of ['https://evil.example/api/mt/azure-interactive/callback?state=good&code=secret',
    config.redirectUri + '?state=good&state=bad&code=secret', config.redirectUri + '?state=good&code=one&code=secret',
    config.redirectUri + '?state=good&error=access_denied&error_description=private-value']) {
    assert.throws(() => callbackCode(uri, config.redirectUri, 'good'), error => !error.message.includes('secret') && !error.message.includes('private-value'));
  }
});
test('same-tenant MSA success cannot pass unknown cross-tenant acceptance', async () => {
  const { session, calls } = fixture({ sameTenantOnly: true });
  const result = await session.accept(returned(session.start()));
  assert.equal(result.verdict, 'cross-tenant-msa-proof-missing');
  assert.equal(result.differentTenantDiscovered, false);
  assert.equal(calls.filter(c => c.type === 'exchange').length, 1);
  assert.equal(result.productE2ePassed, false);
  assert.equal(result.connectionPersisted, false);
});
test('work account success does not stand in for personal account acceptance', async () => {
  const { session } = fixture({ workAccount: true });
  const result = await session.accept(returned(session.start()));
  assert.equal(result.verdict, 'cross-tenant-msa-proof-missing');
  assert.equal(result.personalIdentityVerified, false);
});
test('successful fixture needs own-client authorization in both distinct tenants and actual resource reads', async () => {
  const { session, calls } = fixture();
  const initial = session.start();
  const next = await session.accept(returned(initial));
  assert.equal(next.purpose, 'resource');
  assert.equal(new URL(next.authorizeUrl).pathname, `/${resource}/oauth2/v2.0/authorize`);
  assert.notEqual(new URL(next.authorizeUrl).searchParams.get('state'), new URL(initial.authorizeUrl).searchParams.get('state'));
  await assert.rejects(session.accept(returned(initial)), /invalid-callback/);
  const result = await session.accept(returned(next));
  assert.equal(result.verdict, 'provider-discovery-proven');
  assert.equal(result.samePersonalAccountVerified, true);
  assert.equal(result.enabledSubscriptionCount, 1);
  assert.equal(result.resourceGroupCount, 1);
  assert.equal(result.productE2ePassed, false);
  assert.equal(result.cloudResourcesModified, false);
  assert.equal(calls.filter(c => c.type === 'exchange').length, 2);
  assert.ok(calls.filter(c => c.type === 'arm').every(c => c.token === 'private-arm-token'));
  assert.ok(!JSON.stringify(result).includes('private-'));
  await assert.rejects(session.accept(returned(next)), /expired-or-consumed/);
});
test('second-leg work or different personal account cannot establish same-MSA discovery proof', async () => {
  for (const overrides of [{ resourceWorkAccount: true }, { changedAccount: true }]) {
    const { session, calls } = fixture(overrides);
    const next = await session.accept(returned(session.start()));
    await assert.rejects(session.accept(returned(next)), /different-personal-account/);
    assert.equal(calls.filter(c => c.type === 'arm').length, 1);
  }
});
test('absent or malformed home-account evidence never becomes continuity proof', async () => {
  for (const value of [undefined, '', 'not:base64', Buffer.from('{}').toString('base64url'),
    Buffer.from(JSON.stringify({ uid: 'someone', utid: bootstrap })).toString('base64url')]) assert.equal(homeAccount(value), undefined);
  const { session } = fixture({ noClientInfo: true });
  const result = await session.accept(returned(session.start()));
  assert.equal(result.verdict, 'cross-tenant-msa-proof-missing');
});
test('wrong signed tenant never reaches ARM', async () => {
  const { session, calls } = fixture({ wrongTenant: resource });
  await assert.rejects(session.accept(returned(session.start())), /invalid-authorization/);
  assert.equal(calls.filter(c => c.type === 'arm').length, 0);
});
test('foreign pagination cannot receive the delegated token', async () => {
  const { session, calls } = fixture({ armGet: async () => ({ value: [{ tenantId: bootstrap }], nextLink: 'https://evil.example/tenants' }) });
  await assert.rejects(session.accept(returned(session.start())), /invalid-arm-page/);
  assert.equal(calls.filter(c => c.type === 'arm').length, 1);
});
test('late discovery cannot produce a new redirect or accepted proof', async () => {
  let advance;
  const f = fixture({ armGet: async () => { advance(); return { value: [{ tenantId: resource }] }; } });
  advance = f.advance;
  await assert.rejects(f.session.accept(returned(f.session.start())), /expired-or-consumed/);
});
test('provider authorization code replay is rejected while exchange is in progress', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { session } = fixture({ armGet: async () => { await gate; return { value: [{ tenantId: bootstrap }] }; } });
  const callback = returned(session.start());
  const first = session.accept(callback);
  await assert.rejects(session.accept(callback), /expired-or-consumed/);
  release(); await first;
});
