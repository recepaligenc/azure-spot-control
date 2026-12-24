import { AzureInteractiveConnectService, type InteractiveCallbackResult } from './azure-interactive-connect.service';
import { EntraOidcProvider, type EntraHomeAccount } from '../../auth/oidc/entra-oidc.provider';
import { FakeEntra } from '../../auth/oidc/test-entra';
import { AzureInteractiveConnectController } from './azure-interactive-connect.controller';

const actor = { userId: 'personal-user', orgId: 'workspace', session: 'api:session' };
const bootstrap = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb', target = 'bbbbbbbb-1111-2222-3333-cccccccccccc';
const other = 'cccccccc-1111-2222-3333-dddddddddddd', consumer = '9188040d-6c67-4c5b-b112-36a304b66dad';
const sub = 'dddddddd-1111-2222-3333-eeeeeeeeeeee';
const home = { uid: 'same-personal-user', utid: consumer };
const originalEnv = { ...process.env }, originalFetch = global.fetch;
let service: AzureInteractiveConnectService, identity: FakeEntra;
let exchange: jest.Mock, sequence: number, homes: Map<string, EntraHomeAccount | undefined>;
const metrics = { startInteractive: jest.fn(), recordInteractiveInventory: jest.fn() };
const history = { list: jest.fn(), remember: jest.fn() };
let directories: Array<Record<string, unknown>>, subscriptions: Array<Record<string, unknown>>;
beforeEach(() => {
  process.env.AZURE_INTERACTIVE_ENABLED = 'true'; process.env.AUTH_SSO_CLIENT_ID = 'discovery-test-app';
  process.env.AUTH_SSO_CLIENT_SECRET = 'test-only-secret'; process.env.AZURE_INTERACTIVE_REDIRECT_URI = 'https://app.test/api/mt/azure-interactive/callback';
  process.env.AZURE_INTERACTIVE_DISCOVERY_TENANT_ID = bootstrap;
  homes = new Map(); sequence = 0;
  identity = new FakeEntra({ clientId: 'discovery-test-app' });
  exchange = jest.fn(async input => ({ ...await identity.exchangeCode(input), ...(homes.has(input.code) ? { homeAccount: homes.get(input.code) } : {}) }));
  metrics.startInteractive.mockReset().mockResolvedValue(undefined); metrics.recordInteractiveInventory.mockReset();
  history.list.mockReset().mockResolvedValue({ available: true, directories: [] }); history.remember.mockReset().mockResolvedValue(true);
  service = new AzureInteractiveConnectService({ exchangeCode: exchange, getJwks: () => identity.getJwks() } as unknown as EntraOidcProvider,
    undefined, metrics as never, undefined, undefined, history as never);
  directories = [{ tenantId: bootstrap }, { tenantId: target, displayName: 'Personal subscription directory' }]; subscriptions = [];
  global.fetch = jest.fn(async input => new Response(JSON.stringify({ value: String(input).includes('/subscriptions?') ? subscriptions : directories })));
});
afterEach(() => { service.onModuleDestroy(); process.env = { ...originalEnv }; global.fetch = originalFetch; jest.restoreAllMocks(); });

function urlOf(next: InteractiveCallbackResult): URL {
  expect(next).toHaveProperty('authorizeUrl'); return new URL((next as { authorizeUrl: string }).authorizeUrl);
}
async function complete(url: URL, tenant: string, account: EntraHomeAccount | null = home, who = actor) {
  const code = 'fixture-code-' + ++sequence;
  identity.primeCode(code, { idToken: identity.mintIdToken({ tid: tenant, oid: `local-object-${tenant}`, nonce: url.searchParams.get('nonce')! }), accessToken: 'never-public-token', expiresIn: 3600 });
  homes.set(code, account ?? undefined);
  return service.callback(url.searchParams.get('state')!, code, who);
}
async function enterDiscovery() {
  const initial = new URL((await service.start(actor)).authorizeUrl);
  const discovery = urlOf(await complete(initial, consumer));
  expect(discovery.pathname).toBe(`/${bootstrap}/oauth2/v2.0/authorize`);
  return { initial, discovery };
}
async function multiple() {
  directories.push({ tenantId: other, displayName: 'Second directory' });
  const { discovery } = await enterDiscovery();
  const result = await complete(discovery, bootstrap);
  expect(result).toMatchObject({ outcome: 'directory-selection-required' });
  return (result as { discoveryId: string }).discoveryId;
}

it('empty MSA workspace discovers a sole real directory, with fresh security bindings and no bootstrap connection/history', async () => {
  const { initial, discovery } = await enterDiscovery();
  expect(exchange.mock.calls[0][0].requestClientInfo).toBe(true);
  expect(exchange.mock.calls[0][0].retainRefreshToken).toBe(false);
  expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
  const resource = urlOf(await complete(discovery, bootstrap));
  expect(resource.pathname).toBe(`/${target}/oauth2/v2.0/authorize`);
  for (const key of ['state', 'nonce', 'code_challenge']) expect(new Set([initial, discovery, resource].map(url => url.searchParams.get(key))).size).toBe(3);
  expect(discovery.searchParams.has('prompt')).toBe(false); expect(resource.searchParams.has('prompt')).toBe(false);
  expect(service.list(actor)).toEqual([]); expect(history.remember).not.toHaveBeenCalled(); expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
  subscriptions = [{ subscriptionId: sub, displayName: 'Real subscription', state: 'Enabled' }];
  await expect(complete(resource, target)).resolves.toHaveProperty('connectionId');
  expect(service.list(actor)).toHaveLength(1); expect(service.list(actor)[0].tenantId).toBe(target);
  expect(history.remember).toHaveBeenCalledWith(actor, target, expect.any(String), expect.any(Date));
  expect(metrics.startInteractive).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(service.list(actor))).not.toMatch(/never-public-token|same-personal-user|homeAccount/);
});

it('a genuine enabled bootstrap subscription can become its own source connection', async () => {
  const { discovery } = await enterDiscovery();
  subscriptions = [{ subscriptionId: sub, state: 'Enabled', displayName: 'Platform-tenant personal subscription' }];
  await expect(complete(discovery, bootstrap)).resolves.toHaveProperty('connectionId');
  expect(service.list(actor)[0]).toMatchObject({ tenantId: bootstrap, subscriptions: [{ id: sub }] });
  expect(service.discoveryStatus(actor).pending).toEqual([]);
});

it.each([undefined, 'Disabled', 'Warned', 'PastDue', 'Deleted'])('bootstrap subscription state %s cannot be promoted merely because a token was issued', async state => {
  const { discovery } = await enterDiscovery();
  subscriptions = [{ subscriptionId: sub, ...(state === undefined ? {} : { state }) }]; directories = [{ tenantId: bootstrap }];
  await expect(complete(discovery, bootstrap)).resolves.toEqual({ outcome: 'discovery-empty' });
  expect(service.list(actor)).toEqual([]); expect(history.remember).not.toHaveBeenCalled();
});

it('an empty selected target does not create a shell or loop back to bootstrap', async () => {
  const { discovery } = await enterDiscovery(), resource = urlOf(await complete(discovery, bootstrap));
  await expect(complete(resource, target)).resolves.toEqual({ outcome: 'discovery-empty' });
  expect(service.list(actor)).toEqual([]); expect(service.discoveryStatus(actor).pending).toEqual([]);
});

it.each(['subscriptions', 'tenants'])('failed %s discovery cannot manufacture a directory or bootstrap connection', async endpoint => {
  const { discovery } = await enterDiscovery();
  global.fetch = jest.fn(async input => String(input).includes(`/${endpoint}?`) ? new Response('{}', { status: 503 }) : new Response(JSON.stringify({ value: directories })));
  await expect(complete(discovery, bootstrap)).resolves.toEqual({ outcome: 'discovery-failed' });
  expect(service.list(actor)).toEqual([]); expect(history.remember).not.toHaveBeenCalled();
});

it('MSA missing home identity fails before entering bootstrap; missing/changed home identity on later phases never reaches ARM', async () => {
  const initial = new URL((await service.start(actor)).authorizeUrl);
  await expect(complete(initial, consumer, null)).rejects.toThrow('original personal account');
  expect(global.fetch).not.toHaveBeenCalled();
  for (const changed of [null, { ...home, uid: 'other-user' }, { ...home, utid: target }]) {
    const { discovery } = await enterDiscovery();
    await expect(complete(discovery, bootstrap, changed)).rejects.toThrow('different home account');
  }
  expect(global.fetch).not.toHaveBeenCalled();
  const { discovery } = await enterDiscovery(), resource = urlOf(await complete(discovery, bootstrap));
  const before = (global.fetch as jest.Mock).mock.calls.length;
  await expect(complete(resource, target, { ...home, uid: 'other-user' })).rejects.toThrow('different home account');
  expect((global.fetch as jest.Mock).mock.calls).toHaveLength(before); expect(service.list(actor)).toEqual([]);
});

it('configured MSA discovery ignores unbound history from another Microsoft account and requires home evidence', async () => {
  history.list.mockResolvedValue({ available: true, directories: [{ id: target, name: 'Remembered' }] });
  const missing = new URL((await service.start(actor)).authorizeUrl);
  await expect(complete(missing, consumer, null)).rejects.toThrow('original personal account');
  const initial = new URL((await service.start(actor)).authorizeUrl), discovery = urlOf(await complete(initial, consumer));
  expect(discovery.pathname).toBe(`/${bootstrap}/oauth2/v2.0/authorize`);
  await expect(complete(discovery, bootstrap, { ...home, uid: 'other-user' })).rejects.toThrow('different home account');
  expect(global.fetch).not.toHaveBeenCalled();
});

it('multiple directories are detached metadata, exclude bootstrap/consumer, dedupe, and require one owned server-listed choice', async () => {
  directories.push({ tenantId: target.toUpperCase() }, { tenantId: consumer }, { tenantId: 'not-a-guid' });
  const id = await multiple(), status = service.discoveryStatus(actor);
  expect(status.pending[0].directories.map(row => row.id).sort()).toEqual([target, other].sort());
  expect(JSON.stringify(status)).not.toMatch(/never-public-token|same-personal-user|verifier|local-object/);
  for (const foreign of [{ ...actor, userId: 'foreign' }, { ...actor, orgId: 'foreign' }, { ...actor, session: 'api:foreign' }]) {
    expect(service.discoveryStatus(foreign).pending).toEqual([]);
    expect(() => service.selectDirectory(foreign, id, target)).toThrow(); expect(() => service.cancelDiscovery(foreign, id)).toThrow();
  }
  status.pending[0].directories[0].id = bootstrap;
  expect(() => service.selectDirectory(actor, id, bootstrap)).toThrow('returned by Azure');
  const next = service.selectDirectory(actor, id, target);
  expect(new URL(next.authorizeUrl).pathname).toBe(`/${target}/oauth2/v2.0/authorize`);
  expect(() => service.selectDirectory(actor, id, target)).toThrow('expired');
  expect(service.discoveryStatus(actor).pending).toEqual([]);
  service.cancelDiscovery(actor, id);
  await expect(complete(new URL(next.authorizeUrl), target)).rejects.toThrow('expired');
});

it('cancel is targeted; disconnect/logout clear all owned pending choices without affecting another session', async () => {
  const first = await multiple(), second = await multiple();
  service.cancelDiscovery(actor, first); expect(service.discoveryStatus(actor).pending.map(row => row.id)).toEqual([second]);
  service.disconnectSession(actor); expect(service.discoveryStatus(actor).pending).toEqual([]);
  expect(() => service.selectDirectory(actor, second, target)).toThrow();
  const third = await multiple(); service.disconnect(actor); expect(() => service.selectDirectory(actor, third, target)).toThrow();
});

it('all phases retain the original ten-minute deadline and consumed callbacks cannot replay', async () => {
  const now = Date.now(), clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  const { discovery } = await enterDiscovery(); clock.mockReturnValue(now + 9 * 60_000);
  directories.push({ tenantId: other });
  const next = await complete(discovery, bootstrap), id = (next as { discoveryId: string }).discoveryId;
  expect(service.discoveryStatus(actor).pending[0].expiresAt).toBe(new Date(now + 600_000).toISOString());
  await expect(complete(discovery, bootstrap)).rejects.toThrow('already used');
  clock.mockReturnValue(now + 600_001);
  expect(() => service.selectDirectory(actor, id, target)).toThrow('expired'); expect(service.discoveryStatus(actor).pending).toEqual([]);
});

it('logout while bootstrap ARM discovery is in flight cannot resurrect selection or a connection', async () => {
  const { discovery } = await enterDiscovery(); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  global.fetch = jest.fn(async input => { await gate; return new Response(JSON.stringify({ value: String(input).includes('/subscriptions?') ? [] : directories })); });
  const callback = complete(discovery, bootstrap); await new Promise(resolve => setImmediate(resolve));
  service.disconnectSession(actor); release();
  await expect(callback).rejects.toThrow('cancelled or expired'); expect(service.list(actor)).toEqual([]); expect(service.discoveryStatus(actor).pending).toEqual([]);
});

it('acknowledged discovery cancellation removes its exact published connection while history completion is pending', async () => {
  const id = await multiple(), resource = new URL(service.selectDirectory(actor, id, target).authorizeUrl);
  subscriptions = [{ subscriptionId: sub, state: 'Enabled' }];
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  history.remember.mockImplementation(async () => { await gate; return true; });
  const callback = complete(resource, target); await new Promise(resolve => setImmediate(resolve));
  expect(service.list(actor)).toHaveLength(1);
  service.cancelDiscovery(actor, id); expect(service.list(actor)).toEqual([]);
  release(); await expect(callback).rejects.toThrow('cancelled or expired'); expect(service.list(actor)).toEqual([]);
});

it('a complete directory set over the selection bound is not silently truncated into an automatic target', async () => {
  const { discovery } = await enterDiscovery();
  directories = Array.from({ length: 101 }, (_, i) => ({ tenantId: `${(i + 1).toString(16).padStart(8, '0')}-1111-2222-3333-ffffffffffff` }));
  await expect(complete(discovery, bootstrap)).resolves.toEqual({ outcome: 'discovery-failed' }); expect(service.discoveryStatus(actor).pending).toEqual([]);
});

it('unconfigured installs retain explicit directory recovery and never request client_info', async () => {
  delete process.env.AZURE_INTERACTIVE_DISCOVERY_TENANT_ID;
  const initial = new URL((await service.start(actor)).authorizeUrl);
  await expect(complete(initial, consumer, null)).resolves.toEqual({ outcome: 'directory-required' });
  expect(exchange.mock.calls[0][0].requestClientInfo).toBeUndefined(); expect(service.discoveryStatus(actor)).toEqual({ configured: false, pending: [] });
});

it.each(['common', consumer, 'not-a-guid', ` ${bootstrap}`])('rejects invalid configured bootstrap %s before OAuth or metrics mutation', async value => {
  process.env.AZURE_INTERACTIVE_DISCOVERY_TENANT_ID = value;
  await expect(service.start(actor)).rejects.toThrow('not configured correctly'); expect(metrics.startInteractive).not.toHaveBeenCalled();
});

it('controller exposes only actor-bound discovery status and dispatches validated selection/cancellation', async () => {
  const id = await multiple(), controller = new AzureInteractiveConnectController(service, {} as never);
  const ctx = { userId: actor.userId, orgId: actor.orgId } as never, req = { sessionID: 'session' } as never;
  const status = await controller.status(ctx, req);
  expect(status.discovery.pending[0].id).toBe(id); expect(status.connections).toEqual([]);
  expect(controller.selectDirectory(ctx, req, { discovery: id, tenantId: target })).toHaveProperty('authorizeUrl');
  expect(controller.cancelDiscovery(ctx, req, { discovery: id })).toEqual({ cancelled: true });
});

it('unavailable choices have a typed recoverable code while an unreturned tenant remains a permission refusal', async () => {
  const responseOf = (fn: () => unknown) => {
    try { fn(); throw new Error('expected refusal'); }
    catch (error) { return (error as { getResponse(): unknown }).getResponse(); }
  };
  const id = await multiple();
  expect(responseOf(() => service.selectDirectory(actor, id, bootstrap))).not.toHaveProperty('code', 'azure-discovery-unavailable');
  service.cancelDiscovery(actor, id);
  expect(responseOf(() => service.selectDirectory(actor, id, target))).toMatchObject({ code: 'azure-discovery-unavailable' });
  expect(responseOf(() => service.cancelDiscovery(actor, id))).toMatchObject({ code: 'azure-discovery-unavailable' });
});
