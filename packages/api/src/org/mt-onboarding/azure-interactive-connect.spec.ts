import { AzureInteractiveConnectService } from './azure-interactive-connect.service';
import { EntraOidcProvider } from '../../auth/oidc/entra-oidc.provider';
import { FakeEntra } from '../../auth/oidc/test-entra';
import { TenantResolver } from './tenant-resolver';
import { MSA_CONSUMERS_TENANT } from './express-signin';
import { AzureInteractiveVmService } from '../mt-vms/azure-interactive-vm.service';
import type { MongoAuditRepo } from '../repos/audit.repo';
import type { OrgContext } from '../org.service';

const actor = { userId: 'u1', orgId: 'o1', session: 'api:s1' };
const tenant = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const subscription = '22222222-2222-3333-4444-555555555555';
const env = { ...process.env };
const originalFetch = global.fetch;
let service: AzureInteractiveConnectService, identity: FakeEntra, resolver: TenantResolver;
let sequence = 0;
const metrics = { startInteractive: jest.fn(), recordInteractiveInventory: jest.fn() };
async function start(who = actor, directory = tenant, oid = 'azure-person') {
  const url = new URL((await service.start(who, undefined, directory)).authorizeUrl), code = `code-${++sequence}`;
  identity.primeCode(code, { idToken: identity.mintIdToken({ tid: directory, oid, nonce: url.searchParams.get('nonce')! }), accessToken: 'only-in-memory', expiresIn: 3600 });
  return { state: url.searchParams.get('state')!, code };
}
function reply(value: unknown) { return new Response(JSON.stringify(value), { status: 200 }); }
beforeEach(() => {
  process.env.AZURE_INTERACTIVE_ENABLED = 'true'; process.env.AUTH_SSO_CLIENT_ID = 'test-app';
  process.env.AUTH_SSO_CLIENT_SECRET = 'test-secret'; process.env.AZURE_INTERACTIVE_REDIRECT_URI = 'https://test/api/mt/azure-interactive/callback';
  identity = new FakeEntra({ clientId: 'test-app' });
  metrics.startInteractive.mockReset().mockResolvedValue(undefined);
  metrics.recordInteractiveInventory.mockReset().mockResolvedValue(undefined);
  resolver = new TenantResolver();
  service = new AzureInteractiveConnectService(identity as unknown as EntraOidcProvider, undefined, metrics as never, resolver);
  global.fetch = jest.fn(async input => reply({ value: String(input).includes('/subscriptions?') ? [{ subscriptionId: subscription }] : [{ tenantId: tenant }] }));
});

describe('independent named Azure connections and saved scopes', () => {
  const secondSub = '33333333-2222-3333-4444-555555555555';
  const vmId = (group = 'dev', sub = subscription) => `/subscriptions/${sub}/resourceGroups/${group}/providers/Microsoft.Compute/virtualMachines/spot`;
  async function connect(who = actor, directory = tenant, oid = 'azure-person') {
    const p = await start(who, directory, oid);
    const result = await service.callback(p.state, p.code, who);
    expect(result).toHaveProperty('connectionId');
    return service.list(who)[0].id;
  }
  beforeEach(() => {
    global.fetch = jest.fn(async input => reply({ value: String(input).includes('/subscriptions?')
      ? [{ subscriptionId: subscription }, { subscriptionId: secondSub }]
      : String(input).includes('/resourcegroups?') ? [{ name: 'dev' }, { name: 'prod' }]
        : [{ tenantId: tenant }] }));
  });
  it('keeps same-tenant distinct accounts, repeat accounts and different tenants with newest-first IDs', async () => {
    const first = await connect(), sameTenant = await connect(actor, tenant, 'second-person');
    const samePerson = await connect(), otherTenant = await connect(actor, secondSub);
    expect(service.list(actor).map(c => c.id)).toEqual([otherTenant, samePerson, sameTenant, first]);
    expect(JSON.stringify(service.list(actor))).not.toMatch(/only-in-memory|second-person|azure-person|token|verifier/);
  });
  it('returns detached public metadata that cannot mutate authorization scope or discovery', async () => {
    const id = await connect();
    const value = await service.configure(actor, { connection: id, name: '  Development  ', subscriptionId: subscription, resourceGroup: 'DEV' });
    expect(value.name).toBe('Development'); expect(value.scope).toEqual({ subscriptionId: subscription, resourceGroup: 'dev' });
    value.scope!.resourceGroup = 'prod'; value.subscriptions[0].id = secondSub;
    expect(service.list(actor)[0].scope?.resourceGroup).toBe('dev');
    expect(service.list(actor)[0].subscriptions[0].id).toBe(subscription);
  });
  it('disconnects exactly the owned connection and preserves siblings, pending additions and other actors', async () => {
    const first = await connect(), second = await connect();
    const foreign = { ...actor, session: 'api:another-session' }, foreignId = await connect(foreign);
    const pending = await start();
    expect(() => service.disconnect(actor, foreignId)).toThrow('Reconnect');
    service.disconnect(actor, first);
    expect(service.list(actor).map(c => c.id)).toEqual([second]);
    expect(service.list(foreign).map(c => c.id)).toEqual([foreignId]);
    await service.callback(pending.state, pending.code, actor);
    expect(service.list(actor)).toHaveLength(2);
    service.disconnect(actor); expect(service.list(actor)).toEqual([]); expect(service.list(foreign)).toHaveLength(1);
  });
  it('targeted disconnect cancels a directory-switch attempt belonging to that connection', async () => {
    const id = await connect();
    const url = new URL((await service.start(actor, id, tenant)).authorizeUrl);
    service.disconnect(actor, id);
    await expect(service.callback(url.searchParams.get('state')!, 'unused', actor)).rejects.toThrow('expired or was already used');
  });
  it('allows Microsoft SSO for an explicit discovered-directory switch while a new account still asks for account choice', async () => {
    global.fetch = jest.fn(async input => reply({ value: String(input).includes('/subscriptions?')
      ? [{ subscriptionId: subscription }] : [{ tenantId: tenant }, { tenantId: secondSub }] }));
    const id = await connect();
    const first = new URL((await service.start(actor)).authorizeUrl);
    expect(first.searchParams.get('prompt')).toBe('select_account');
    const withoutDirectory = new URL((await service.start(actor, id)).authorizeUrl);
    expect(withoutDirectory.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(withoutDirectory.searchParams.get('prompt')).toBe('select_account');
    const switched = new URL((await service.start(actor, id, secondSub)).authorizeUrl);
    expect(switched.pathname).toBe(`/${secondSub}/oauth2/v2.0/authorize`);
    expect(switched.searchParams.has('prompt')).toBe(false);
    expect(switched.searchParams.get('code_challenge_method')).toBe('S256');
    for (const parameter of ['state', 'nonce', 'code_challenge']) expect(switched.searchParams.get(parameter)).not.toBe(first.searchParams.get(parameter));
    identity.primeCode('other-directory-sso', { idToken: identity.mintIdToken({ tid: secondSub, oid: 'tenant-local-guest-object', nonce: switched.searchParams.get('nonce')! }), accessToken: 'only-in-memory', expiresIn: 3600 });
    await expect(service.callback(switched.searchParams.get('state')!, 'other-directory-sso', actor)).resolves.toHaveProperty('connectionId');
    expect(service.list(actor).map(c => c.tenantId)).toEqual([secondSub, tenant]);
  });
  it('an SSO directory switch still rejects a token for the previous directory and preserves the original connection', async () => {
    global.fetch = jest.fn(async input => reply({ value: String(input).includes('/subscriptions?')
      ? [{ subscriptionId: subscription }] : [{ tenantId: tenant }, { tenantId: secondSub }] }));
    const id = await connect();
    const switched = new URL((await service.start(actor, id, secondSub)).authorizeUrl);
    identity.primeCode('wrong-sso-directory', { idToken: identity.mintIdToken({ tid: tenant, oid: 'azure-person', nonce: switched.searchParams.get('nonce')! }), accessToken: 'only-in-memory', expiresIn: 3600 });
    await expect(service.callback(switched.searchParams.get('state')!, 'wrong-sso-directory', actor)).rejects.toThrow('different directory');
    expect(service.list(actor).map(c => c.id)).toEqual([id]);
  });
  it.each(['', ' ', '\nHidden', 'bad\u0000name', 'bad\u0085name', 'x'.repeat(81), null])('rejects invalid connection name %j', async name => {
    const id = await connect();
    await expect(service.configure(actor, { connection: id, name: name as string, subscriptionId: subscription })).rejects.toThrow('connection name');
    expect(service.list(actor)[0].name).toBeUndefined();
  });
  it('applies the 80-character bound after trimming ordinary surrounding spaces', async () => {
    const id = await connect(), name = 'x'.repeat(80);
    await expect(service.configure(actor, { connection: id, name: ` ${name} `, subscriptionId: subscription })).resolves.toMatchObject({ name });
  });
  it('rejects foreign actors, undiscovered subscriptions, invalid and nonexistent resource groups', async () => {
    const id = await connect();
    const input = { connection: id, name: 'Development', subscriptionId: subscription };
    await expect(service.configure({ ...actor, orgId: 'foreign' }, input)).rejects.toThrow('Reconnect');
    await expect(service.configure(actor, { ...input, subscriptionId: tenant })).rejects.toThrow('Subscription is outside');
    await expect(service.configure(actor, { ...input, resourceGroup: '../prod' })).rejects.toThrow('Invalid resource group');
    await expect(service.configure(actor, { ...input, resourceGroup: 'missing' })).rejects.toThrow('returned by Azure');
    expect(service.list(actor)[0].scope).toBeUndefined();
  });
  it('freshly validates each selected group and leaves the previous configuration intact on revoked discovery', async () => {
    const id = await connect(), input = { connection: id, name: 'Development', subscriptionId: subscription, resourceGroup: 'dev' };
    await service.configure(actor, input);
    global.fetch = jest.fn(async () => new Response('{}', { status: 403 }));
    await expect(service.configure(actor, { ...input, name: 'Rename' })).rejects.toThrow('does not have permission');
    expect(service.list(actor)[0].name).toBe('Development');
  });
  it('scope confines inventory, details, enrollment and power; omitted inventory group defaults to saved group', async () => {
    const id = await connect();
    await service.configure(actor, { connection: id, name: 'Development', subscriptionId: subscription, resourceGroup: 'dev' });
    const fetch = jest.fn(async () => reply({ value: [{ id: vmId() }] })); global.fetch = fetch;
    await service.listResources(actor, id, subscription);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/resourceGroups/dev/providers/'), expect.any(Object));
    await expect(service.listResources(actor, id, secondSub)).rejects.toThrow('saved connection scope');
    await expect(service.listResources(actor, id, subscription, 'prod')).rejects.toThrow('saved connection scope');
    await expect(service.vmRequest(actor, id, vmId('prod'))).rejects.toThrow('saved connection scope');
    await expect(service.vmRequest(actor, id, vmId('prod'), 'start')).rejects.toThrow('saved connection scope');
    expect(() => service.enroll(actor, id, vmId('prod'))).toThrow('saved connection scope');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('allows scope editing discovery across subscriptions while preserving enrollment only for the same scope', async () => {
    const id = await connect(), input = { connection: id, name: 'Development', subscriptionId: subscription, resourceGroup: 'dev' };
    await service.configure(actor, input); service.enroll(actor, id, vmId());
    await expect(service.resourceGroups(actor, id, secondSub)).resolves.toEqual([{ name: 'dev' }, { name: 'prod' }]);
    await service.configure(actor, { ...input, name: 'New label', resourceGroup: 'DEV' });
    expect(service.enrolled(actor, id, vmId())).toBe(true);
    await service.configure(actor, { ...input, resourceGroup: undefined });
    expect(service.enrolled(actor, id, vmId())).toBe(false);
    service.enroll(actor, id, vmId());
    await service.configure(actor, { ...input, subscriptionId: secondSub });
    expect(() => service.enrolled(actor, id, vmId())).toThrow('saved connection scope');
    expect(service.enrolled(actor, id, vmId('dev', secondSub))).toBe(false);
  });
  it('changing scope away and back cannot revive an operation that captured an older connection revision', async () => {
    const id = await connect(), input = { connection: id, name: 'Development', subscriptionId: subscription };
    await service.configure(actor, input);
    const guard = service.operationGuard(actor, id, vmId());
    await service.configure(actor, { ...input, subscriptionId: secondSub });
    await service.configure(actor, input);
    expect(guard).toThrow('connection changed');
  });
  it.each(['configure', 'disconnect'] as const)('an in-flight configure cannot overwrite %s', async change => {
    const id = await connect();
    let release!: () => void;
    global.fetch = jest.fn(() => new Promise<Response>(resolve => { release = () => resolve(reply({ value: [{ name: 'dev' }] })); }));
    const first = service.configure(actor, { connection: id, name: 'Stale', subscriptionId: subscription, resourceGroup: 'dev' });
    while (!release) await Promise.resolve();
    if (change === 'configure') await service.configure(actor, { connection: id, name: 'Current', subscriptionId: secondSub });
    else service.disconnect(actor, id);
    release(); await expect(first).rejects.toThrow();
    expect(service.list(actor).map(c => c.name)).toEqual(change === 'configure' ? ['Current'] : []);
  });
  it.each(['inventory', 'groups', 'details'] as const)('an in-flight %s response cannot survive a scope change', async operation => {
    const id = await connect();
    let release!: () => void;
    global.fetch = jest.fn(() => new Promise<Response>(resolve => { release = () => resolve(reply(operation === 'details' ? { id: vmId() } : { value: [] })); }));
    const result = operation === 'inventory' ? service.listResources(actor, id, subscription)
      : operation === 'groups' ? service.resourceGroups(actor, id, subscription) : service.vmRequest(actor, id, vmId());
    while (!release) await Promise.resolve();
    await service.configure(actor, { connection: id, name: 'Current', subscriptionId: secondSub });
    release(); await expect(result).rejects.toThrow('connection changed');
    expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
  });
  it('inventory waiting on durable measurement also fails after a scope change', async () => {
    const id = await connect(); global.fetch = jest.fn(async () => reply({ value: [] }));
    metrics.recordInteractiveInventory.mockImplementationOnce(async () => {
      await service.configure(actor, { connection: id, name: 'Current', subscriptionId: secondSub });
    });
    await expect(service.listResources(actor, id, subscription)).rejects.toThrow('connection changed');
  });
  it.each(['configure', 'disconnect'] as const)('preserves and audits a dispatched Azure202 power receipt after %s', async change => {
    const id = await connect(), resourceId = vmId();
    await service.configure(actor, { connection: id, name: 'Development', subscriptionId: subscription });
    service.enroll(actor, id, resourceId);
    const audit = { append: jest.fn().mockResolvedValue(undefined) };
    const vms = new AzureInteractiveVmService(service, audit as unknown as MongoAuditRepo);
    const ctx = { ...actor, role: 'org-admin', subtreeIds: [actor.orgId] } as OrgContext;
    let release!: () => void;
    global.fetch = jest.fn(async (_input, init) => {
      if (init?.method === 'POST') return new Promise<Response>(resolve => {
        // A body is unnecessary for a confirmed power receipt and must not affect its acceptance.
        release = () => resolve(new Response('unneeded non-JSON provider body', { status: 202 }));
      });
      return reply({ id: resourceId, name: 'spot', properties: { priority: 'Spot' } });
    });
    const result = vms.power(ctx, actor, id, resourceId, 'start');
    while (!release) await Promise.resolve();
    if (change === 'configure') await service.configure(actor, { connection: id, name: 'Production', subscriptionId: secondSub });
    else service.disconnect(actor, id);
    release();
    await expect(result).resolves.toEqual({ action: 'start', status: 'submitted', auditRecorded: true });
    expect(audit.append).toHaveBeenNthCalledWith(1, ctx, expect.objectContaining({ action: 'azure-interactive-power-requested', vmAzureId: resourceId }));
    expect(audit.append).toHaveBeenNthCalledWith(2, ctx, expect.objectContaining({ action: 'azure-interactive-power-accepted', vmAzureId: resourceId, detail: 'start: submitted' }));
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(service.list(actor).map(c => c.name)).toEqual(change === 'configure' ? ['Production'] : []);
  });
  it('limits one actor to 20 independent connections without replacing any existing one', async () => {
    for (let i = 0; i < 20; i++) await connect();
    await expect(service.start(actor)).rejects.toThrow('20 Azure connections');
    expect(service.list(actor)).toHaveLength(20);
    service.disconnect(actor, service.list(actor)[0].id);
    await expect(service.start(actor)).resolves.toHaveProperty('authorizeUrl');
  });
});
afterEach(() => { service.onModuleDestroy(); global.fetch = originalFetch; process.env = { ...env }; });
it('disconnect cancels a callback already exchanging its code', async () => {
  const pending = await start();
  const exchange = identity.exchangeCode.bind(identity);
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  jest.spyOn(identity, 'exchangeCode').mockImplementation(async input => { entered(); await waiting; return exchange(input); });
  const callback = service.callback(pending.state, pending.code, actor);
  await ready; service.disconnect(actor); release();
  await expect(callback).rejects.toThrow('cancelled or expired');
  expect(service.list(actor)).toEqual([]);
});
it('logout during pagination invalidates the retained token before another page is requested', async () => {
  const pending = await start(); await service.callback(pending.state, pending.code, actor);
  const id = service.list(actor)[0].id;
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const fetch = jest.fn(async () => { entered(); await waiting; return reply({ value: [], nextLink: `https://management.azure.com/subscriptions/${subscription}/providers/Microsoft.Compute/virtualMachines?api-version=2024-07-01&next=2` }); });
  global.fetch = fetch;
  const listing = service.listResources(actor, id, subscription);
  await ready; service.disconnectSession(actor); release();
  await expect(listing).rejects.toThrow('expired');
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('org selection is part of connection ownership and disabling the flag fails closed', async () => {
  const p = await start(); await service.callback(p.state, p.code, actor); const id = service.list(actor)[0].id;
  await expect(service.listResources({ ...actor, orgId: 'other' }, id, subscription)).rejects.toThrow('Reconnect');
  process.env.AZURE_INTERACTIVE_ENABLED = 'false';
  await expect(service.listResources(actor, id, subscription)).rejects.toThrow('disabled');
});

/**
 * A FAILED FIRST DISCOVERY MUST NOT STRAND THE CUSTOMER (finding
 * `interactive-first-discovery-failure-strands-the-customer`, 2026-09-25).
 *
 * The directory picker is built from `tenants`, and a connection used to be published only if BOTH lists answered.
 * So a customer whose first directory could not list subscriptions got no connection — and therefore no way to
 * move to a directory that would have worked. The trap was self-closing.
 */
describe('partial discovery', () => {
  const failing = (which: 'subscriptions' | 'tenants') => jest.fn(async (input: unknown) => {
    const isSubs = String(input).includes('/subscriptions?');
    if ((which === 'subscriptions') === isSubs) return new Response('forbidden', { status: 403 });
    return reply({ value: isSubs ? [{ subscriptionId: subscription }] : [{ tenantId: tenant }] });
  });

  it('subscriptions fail, tenants succeed → the connection IS published, so the directory can still be switched', async () => {
    global.fetch = failing('subscriptions') as never;
    const pending = await start();
    await service.callback(pending.state, pending.code, actor);
    const [c] = service.list(actor);
    expect(c).toBeDefined();
    expect(c.subscriptions).toEqual([]);                       // nothing fabricated
    expect(c.tenants.length).toBe(1);                          // …and the escape route is there
    expect(c.discovery).toEqual({ subscriptions: 'failed', tenants: 'ok' });
  });

  it('tenants fail, subscriptions succeed → also published; the person can still work in this directory', async () => {
    global.fetch = failing('tenants') as never;
    const pending = await start();
    await service.callback(pending.state, pending.code, actor);
    const [c] = service.list(actor);
    expect(c.subscriptions.length).toBe(1);
    expect(c.tenants).toEqual([]);
    expect(c.discovery).toEqual({ subscriptions: 'ok', tenants: 'failed' });
  });

  it('BOTH fail → nothing is published: an empty shell would be a picker that can never fill', async () => {
    global.fetch = jest.fn(async () => new Response('forbidden', { status: 403 })) as never;
    const pending = await start();
    await expect(service.callback(pending.state, pending.code, actor)).rejects.toThrow();
    expect(service.list(actor)).toEqual([]);
  });

  it('both succeed → `discovery` says so, and the lists are unchanged from before this change', async () => {
    const pending = await start();
    await service.callback(pending.state, pending.code, actor);
    const [c] = service.list(actor);
    expect(c.discovery).toEqual({ subscriptions: 'ok', tenants: 'ok' });
    expect(c.subscriptions.length).toBe(1);
    expect(c.tenants.length).toBe(1);
  });
});

/** ROUND-10 REVIEW: a timed-out attempt in the SAME browser said "different browser session". */
it('an attempt that merely EXPIRED says so — it is not reported as a different browser', async () => {
  const pending = await start();
  jest.useFakeTimers({ doNotFake: ['nextTick'] });
  try {
    jest.setSystemTime(Date.now() + 601_000);              // past the ten-minute pending window
    await expect(service.callback(pending.state, pending.code, actor)).rejects.toThrow(/expired or was already used/);
  } finally { jest.useRealTimers(); }
});

it('a genuine browser mismatch keeps its OWN words', async () => {
  const pending = await start();
  await expect(service.callback(pending.state, pending.code, { ...actor, session: 'another-browser' })).rejects.toThrow(/does not belong to this browser session/);
});

it.each([
  { ...actor, userId: 'different-user' },
  { ...actor, orgId: 'different-org' },
  { ...actor, session: 'gateway:different-binding' },
])('callback rejects a mismatched authenticated actor before any token exchange: %j', async foreign => {
  const pending = await start();
  const exchange = jest.spyOn(identity, 'exchangeCode');
  await expect(service.callback(pending.state, pending.code, foreign)).rejects.toThrow(/does not belong/);
  expect(exchange).not.toHaveBeenCalled();
  expect(service.list(foreign)).toEqual([]);
  await service.callback(pending.state, pending.code, actor);
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(service.list(actor)).toHaveLength(1);
});

describe('durable measurement is separate from OAuth and installer discovery', () => {
  it('awaits the durable denominator before returning an authorization URL and keeps retry IDs', async () => {
    let release!: () => void;
    metrics.startInteractive.mockImplementationOnce(() => new Promise<void>(r => { release = r; }));
    const id = 'a'.repeat(48);
    let returned = false;
    const opening = service.start(actor, undefined, undefined, id).then(value => { returned = true; return value; });
    await Promise.resolve(); expect(returned).toBe(false);
    release(); expect((await opening).metricAttemptId).toBe(id);
    expect((await service.start(actor, undefined, undefined, id)).metricAttemptId).toBe(id);
    expect(metrics.startInteractive).toHaveBeenNthCalledWith(1, actor, id);
    expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
  });
  it('storage failure issues no URL and releases pending capacity', async () => {
    metrics.startInteractive.mockRejectedValueOnce(new Error('store unavailable'));
    await expect(service.start(actor)).rejects.toThrow('store unavailable');
    expect((service as unknown as { pending: ReadonlyMap<string, unknown> }).pending.size).toBe(0);
  });
  it('tenant selection retains the server-bound logical attempt even when another ID is submitted', async () => {
    const pending = await start(); await service.callback(pending.state, pending.code, actor);
    const connection = service.list(actor)[0];
    expect((await service.start(actor, connection.id, tenant, 'b'.repeat(48))).metricAttemptId).toBe(connection.metricAttemptId);
    expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
  });
  it('counts complete zero-VM inventory, not subscription or resource-group discovery', async () => {
    const pending = await start(); await service.callback(pending.state, pending.code, actor);
    const connection = service.list(actor)[0];
    global.fetch = jest.fn(async () => reply({ value: [] }));
    await service.resourceGroups(actor, connection.id, subscription);
    expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
    await expect(service.listResources(actor, connection.id, subscription)).resolves.toEqual([]);
    expect(metrics.recordInteractiveInventory).toHaveBeenCalledWith(actor, connection.metricAttemptId, expect.any(Date));
  });
  it('does not stamp an incomplete paginated list', async () => {
    const pending = await start(); await service.callback(pending.state, pending.code, actor);
    global.fetch = jest.fn().mockResolvedValueOnce(reply({ value: [{}], nextLink: `https://management.azure.com/subscriptions/${subscription}/providers/Microsoft.Compute/virtualMachines?next=2` }))
      .mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await expect(service.listResources(actor, service.list(actor)[0].id, subscription)).rejects.toThrow();
    expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
  });
  it('does not stamp a final page arriving after disconnection', async () => {
    const pending = await start(); await service.callback(pending.state, pending.code, actor);
    const id = service.list(actor)[0].id;
    global.fetch = jest.fn(async () => { service.disconnect(actor); return reply({ value: [] }); });
    await expect(service.listResources(actor, id, subscription)).rejects.toThrow('Reconnect');
    expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
  });
});
it.each([{ value: [null] }, { value: [{}] }, { value: [{ id: `/subscriptions/${tenant}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm` }] }])('malformed or wrong-scope VM rows cannot create inventory proof: %j', async ({ value }) => {
  const pending = await start(); await service.callback(pending.state, pending.code, actor);
  global.fetch = jest.fn(async () => reply({ value }));
  await expect(service.listResources(actor, service.list(actor)[0].id, subscription)).rejects.toThrow();
  expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
});
it.each([0, false])('invalid falsy nextLink %j cannot masquerade as the final page', async nextLink => {
  const pending = await start(); await service.callback(pending.state, pending.code, actor);
  global.fetch = jest.fn(async () => reply({ value: [], nextLink }));
  await expect(service.listResources(actor, service.list(actor)[0].id, subscription)).rejects.toThrow('invalid page link');
  expect(metrics.recordInteractiveInventory).not.toHaveBeenCalled();
});

describe('initial Azure directory entry for personal-account guests', () => {
  it('keeps common only when no directory was supplied', async () => {
    const resolve = jest.spyOn(resolver, 'toTenantId');
    const url = new URL((await service.start(actor)).authorizeUrl);
    expect(url.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('scope')).toBe('openid profile');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resolves a domain and pins its canonical GUID through PKCE exchange and verified guest identity', async () => {
    const arm = global.fetch;
    global.fetch = jest.fn(async (input, init) => String(input).includes('.well-known/openid-configuration')
      ? reply({ issuer: `https://login.microsoftonline.com/${tenant.toUpperCase()}/v2.0` }) : arm(input, init));
    const url = new URL((await service.start(actor, undefined, ' CONTOSO.ONMICROSOFT.COM ')).authorizeUrl);
    expect(url.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    identity.primeCode('guest-code', { idToken: identity.mintIdToken({ tid: tenant, oid: 'personal-account-guest-object',
      email: 'personal-account@outlook.com', nonce: url.searchParams.get('nonce')! }), accessToken: 'guest-resource-token', expiresIn: 3600 });
    const exchange = jest.spyOn(identity, 'exchangeCode');
    await service.callback(url.searchParams.get('state')!, 'guest-code', actor);
    expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ authority: `https://login.microsoftonline.com/${tenant}`, codeVerifier: expect.any(String) }));
    expect(service.list(actor)[0].tenantId).toBe(tenant);
    expect(service.list(actor)[0].subscriptions).toEqual([{ id: subscription, name: subscription }]);
  });

  it('accepts an initial directory GUID without needing a prior connection or metadata lookup', async () => {
    const url = new URL((await service.start(actor, undefined, tenant.toUpperCase())).authorizeUrl);
    expect(url.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each(['', ' ', 'common', 'organizations', 'consumers', '../../evil', 'https://evil.example', 'person@outlook.com',
    MSA_CONSUMERS_TENANT, MSA_CONSUMERS_TENANT.toUpperCase(), null])('rejects a supplied invalid directory %j without a common fallback', async ref => {
    await expect(service.start(actor, undefined, ref as string)).rejects.toThrow('Azure directory ID or verified domain');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(metrics.startInteractive).not.toHaveBeenCalled();
    expect((service as unknown as { pending: Map<string, unknown> }).pending.size).toBe(0);
  });

  it('an unknown domain cannot produce an authorization URL or retain a pending reservation', async () => {
    global.fetch = jest.fn(async () => new Response('{}', { status: 400 }));
    await expect(service.start(actor, undefined, 'not-an-azure-directory.example')).rejects.toThrow('could not be resolved');
    expect(metrics.startInteractive).not.toHaveBeenCalled();
    expect((service as unknown as { pending: Map<string, unknown>; inFlight: Set<unknown> }).pending.size).toBe(0);
    expect((service as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
  });

  it.each(['66666666-2222-3333-4444-555555555555', MSA_CONSUMERS_TENANT])('refuses the verified callback directory %s when it differs from the pinned real directory', async returnedTenant => {
    const url = new URL((await service.start(actor, undefined, tenant)).authorizeUrl);
    identity.primeCode('wrong-directory', { idToken: identity.mintIdToken({ tid: returnedTenant, oid: 'guest', nonce: url.searchParams.get('nonce')! }),
      accessToken: 'wrong-directory-token', expiresIn: 3600 });
    await expect(service.callback(url.searchParams.get('state')!, 'wrong-directory', actor)).rejects.toThrow('different directory');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(service.list(actor)).toEqual([]);
  });

  it('common cannot publish a consumer pseudo-directory as an Azure connection', async () => {
    const url = new URL((await service.start(actor)).authorizeUrl);
    identity.primeCode('consumer', { idToken: identity.mintIdToken({ tid: MSA_CONSUMERS_TENANT, oid: 'consumer', nonce: url.searchParams.get('nonce')! }),
      accessToken: 'not-an-arm-tenant-token', expiresIn: 3600 });
    await expect(service.callback(url.searchParams.get('state')!, 'consumer', actor)).resolves.toEqual({ outcome: 'directory-required' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('existing-connection switches retain actor ownership and discovered-directory restrictions', async () => {
    const pending = await start(); await service.callback(pending.state, pending.code, actor);
    const connection = service.list(actor)[0];
    await expect(service.start({ ...actor, session: 'other' }, connection.id, tenant)).rejects.toThrow('Reconnect');
    await expect(service.start(actor, connection.id, '66666666-2222-3333-4444-555555555555')).rejects.toThrow('Select a directory returned by Azure');
    await expect(service.start(actor, connection.id, 'contoso.onmicrosoft.com')).rejects.toThrow('Select a directory returned by Azure');
    const url = new URL((await service.start(actor, connection.id, tenant)).authorizeUrl);
    expect(url.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
  });

  it.each(['disconnect', 'logout', 'expiry', 'shutdown'])('%s while resolving cannot issue a URL or start durable measurement', async cancellation => {
    let release!: (id: string) => void;
    jest.spyOn(resolver, 'toTenantId').mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const opening = service.start(actor, undefined, 'contoso.onmicrosoft.com');
    if (cancellation === 'disconnect') service.disconnect(actor);
    if (cancellation === 'logout') service.disconnectSession(actor);
    if (cancellation === 'shutdown') service.onModuleDestroy();
    if (cancellation === 'expiry') {
      for (const pending of (service as unknown as { pending: Map<string, { expiresAt: number }> }).pending.values()) pending.expiresAt = 0;
    }
    release(tenant);
    await expect(opening).rejects.toThrow('cancelled or expired');
    expect(metrics.startInteractive).not.toHaveBeenCalled();
  });

  it('reserves actor capacity before resolution and keeps cancelled network work counted until it settles', async () => {
    const releases: Array<(id: string) => void> = [];
    jest.spyOn(resolver, 'toTenantId').mockImplementation(() => new Promise<string>(resolve => { releases.push(resolve); }));
    const openings = Array.from({ length: 5 }, () => service.start(actor, undefined, 'contoso.onmicrosoft.com').catch(error => error as Error));
    await expect(service.start(actor, undefined, 'contoso.onmicrosoft.com')).rejects.toThrow('Too many pending connections');
    service.disconnect(actor);
    await expect(service.start(actor, undefined, 'contoso.onmicrosoft.com')).rejects.toThrow('Too many pending connections');
    releases.forEach(release => release(tenant));
    const results = await Promise.all(openings);
    expect(results.every(value => value instanceof Error && /cancelled/.test(value.message))).toBe(true);
    await expect(service.start(actor)).resolves.toHaveProperty('authorizeUrl');
  });
});

describe('automatic Microsoft account routing', () => {
  const prime = (url: URL, overrides: Partial<Parameters<FakeEntra['mintIdToken']>[0]> = {}, arm = false) => {
    const code = `phase-${++sequence}`;
    identity.primeCode(code, { idToken: identity.mintIdToken({ tid: tenant, oid: 'verified-person', nonce: url.searchParams.get('nonce')!, ...overrides }),
      ...(arm ? { accessToken: 'only-in-memory', expiresIn: 3600 } : {}) });
    return { state: url.searchParams.get('state')!, code };
  };
  const callback = (url: URL, overrides: Partial<Parameters<FakeEntra['mintIdToken']>[0]> = {}, arm = false) => {
    const q = prime(url, overrides, arm); return service.callback(q.state, q.code, actor);
  };
  async function continuation() {
    const first = new URL((await service.start(actor)).authorizeUrl);
    const next = await callback(first);
    if (!next || !('authorizeUrl' in next)) throw new Error('Missing automatic authorization');
    return { first, next: new URL(next.authorizeUrl) };
  }
  it('discovers identity without ARM, then uses fresh PKCE/nonce/state in the verified tenant and one metric', async () => {
    const { first, next } = await continuation();
    expect(first.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(first.searchParams.get('scope')).toBe('openid profile');
    expect(next.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
    expect(next.searchParams.get('scope')).toContain('management.azure.com/user_impersonation');
    for (const field of ['state', 'nonce', 'code_challenge']) expect(next.searchParams.get(field)).not.toBe(first.searchParams.get(field));
    expect(next.searchParams.has('prompt')).toBe(false);
    expect(service.list(actor)).toEqual([]); expect(global.fetch).not.toHaveBeenCalled();
    expect(metrics.startInteractive).toHaveBeenCalledTimes(1);
    await callback(next, {}, true);
    expect(service.list(actor)).toHaveLength(1);
    expect(service.list(actor)[0].metricAttemptId).toBe(metrics.startInteractive.mock.calls[0][1]);
    await expect(service.callback(first.searchParams.get('state')!, 'replayed', actor)).rejects.toThrow('already used');
    await expect(service.callback(next.searchParams.get('state')!, 'replayed', actor)).rejects.toThrow('already used');
  });
  it('consumer identity requests directory help, never calls ARM, and remains unconnected', async () => {
    const url = new URL((await service.start(actor)).authorizeUrl);
    const q = prime(url, { tid: MSA_CONSUMERS_TENANT }, true);
    await expect(service.callback(q.state, q.code, actor)).resolves.toEqual({ outcome: 'directory-required' });
    expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
    await expect(service.callback(q.state, q.code, actor)).rejects.toThrow('already used');
  });
  it.each([
    { tid: '66666666-2222-3333-4444-555555555555' },
    { tid: MSA_CONSUMERS_TENANT }, { oid: 'different-person' }, { nonce: 'other-nonce' },
    { clientIdOverride: 'other-app' }, { signWithWrongKey: true },
  ])('refuses identity substitution in the automatic second phase: %j', async overrides => {
    const { next } = await continuation();
    await expect(callback(next, overrides, true)).rejects.toThrow();
    expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
  });
  it('a second identity-only grant cannot become an Azure connection', async () => {
    const { next } = await continuation();
    await expect(callback(next)).rejects.toThrow('did not grant Azure access');
    expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
  });
  it('rejects a different actor without consuming the second-phase request', async () => {
    const { next } = await continuation(); const q = prime(next, {}, true);
    await expect(service.callback(q.state, q.code, { ...actor, session: 'other' })).rejects.toThrow('does not belong');
    await service.callback(q.state, q.code, actor);
    expect(service.list(actor)).toHaveLength(1);
  });
  it.each(['disconnect', 'disconnectSession', 'onModuleDestroy'] as const)('%s cancels identity discovery before it can issue a continuation', async action => {
    const url = new URL((await service.start(actor)).authorizeUrl), q = prime(url);
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    const exchange = identity.exchangeCode.bind(identity);
    jest.spyOn(identity, 'exchangeCode').mockImplementation(async input => { entered(); await wait; return exchange(input); });
    const result = service.callback(q.state, q.code, actor);
    await ready; service[action](actor); release();
    await expect(result).rejects.toThrow('cancelled or expired');
    expect(service.list(actor)).toEqual([]); expect(global.fetch).not.toHaveBeenCalled();
  });
  it('continuation retains the original deadline instead of extending a sign-in loop', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] });
    try {
      const url = new URL((await service.start(actor)).authorizeUrl);
      jest.setSystemTime(Date.now() + 599_000);
      const result = await callback(url);
      if (!result || !('authorizeUrl' in result)) throw new Error('Missing continuation');
      jest.setSystemTime(Date.now() + 1001);
      await expect(callback(new URL(result.authorizeUrl), {}, true)).rejects.toThrow('expired');
      expect(service.list(actor)).toEqual([]); expect(global.fetch).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });
});

describe('verified personal identity continues through a sole known Azure directory', () => {
  const other = '66666666-2222-3333-4444-555555555555';
  const accounts = { azureDirectoryMetadata: jest.fn() };
  beforeEach(() => {
    service.onModuleDestroy();
    accounts.azureDirectoryMetadata.mockReset().mockResolvedValue([{ azureTenantId: tenant }]);
    service = new AzureInteractiveConnectService(identity as unknown as EntraOidcProvider, undefined, metrics as never, resolver, accounts as never);
  });
  const prime = (url: URL, tid = MSA_CONSUMERS_TENANT, oid = 'consumer-object', arm = false) => {
    const code = `continuation-${++sequence}`;
    identity.primeCode(code, { idToken: identity.mintIdToken({ tid, oid, nonce: url.searchParams.get('nonce')! }), ...(arm ? { accessToken: 'resource-access', expiresIn: 3600 } : {}) });
    return { state: url.searchParams.get('state')!, code };
  };
  const begin = async () => {
    const url = new URL((await service.start(actor)).authorizeUrl), q = prime(url);
    return { url, q };
  };
  const nextUrl = async (q: { state: string; code: string }) => {
    const result = await service.callback(q.state, q.code, actor);
    if (!result || !('authorizeUrl' in result)) throw new Error('Expected automatic Azure continuation');
    return new URL(result.authorizeUrl);
  };
  it('deduplicates valid hints and continues the same intent with fresh OAuth proof, without an intermediate UI click', async () => {
    accounts.azureDirectoryMetadata.mockResolvedValue([
      { azureTenantId: tenant.toUpperCase() }, { azureTenantId: tenant, provider: 'azure' },
      { azureTenantId: other, provider: 'aws' }, { azureTenantId: other, provider: 'gcp' },
      { azureTenantId: 'bad' }, { azureTenantId: MSA_CONSUMERS_TENANT },
    ]);
    const { url, q } = await begin(), next = await nextUrl(q);
    expect(url.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(next.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
    expect(next.searchParams.get('scope')).toContain('offline_access https://management.azure.com/user_impersonation');
    expect(next.searchParams.has('prompt')).toBe(false);
    for (const field of ['state', 'nonce', 'code_challenge']) expect(next.searchParams.get(field)).not.toBe(url.searchParams.get(field));
    expect(accounts.azureDirectoryMetadata).toHaveBeenCalledWith(actor.orgId);
    expect(metrics.startInteractive).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
    // Resource tenant guests have a different object ID from the shared consumer identity.
    const resource = prime(next, tenant, 'different-resource-object', true);
    await service.callback(resource.state, resource.code, actor);
    expect(service.list(actor)).toHaveLength(1);
    expect(service.list(actor)[0].metricAttemptId).toBe(metrics.startInteractive.mock.calls[0][1]);
    expect(accounts.azureDirectoryMetadata).toHaveBeenCalledTimes(1);
    await expect(service.callback(q.state, q.code, actor)).rejects.toThrow('already used');
  });
  it.each([[], [{ azureTenantId: tenant }, { azureTenantId: other }], [{ azureTenantId: MSA_CONSUMERS_TENANT }], null])('keeps recovery for missing, ambiguous or incomplete metadata: %j', async rows => {
    accounts.azureDirectoryMetadata.mockResolvedValue(rows);
    const { q } = await begin();
    await expect(service.callback(q.state, q.code, actor)).resolves.toEqual({ outcome: 'directory-required' });
    expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
  });
  it('keeps recovery on metadata lookup error', async () => {
    accounts.azureDirectoryMetadata.mockRejectedValue(new Error('unavailable'));
    const { q } = await begin();
    await expect(service.callback(q.state, q.code, actor)).resolves.toEqual({ outcome: 'directory-required' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it.each(['disconnect', 'disconnectSession', 'onModuleDestroy', 'expiry'] as const)('%s during metadata discovery cannot redirect or publish a connection', async action => {
    let release!: (rows: Array<{ azureTenantId: string }>) => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    accounts.azureDirectoryMetadata.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
    const { q } = await begin(), callback = service.callback(q.state, q.code, actor);
    await ready;
    const clock = action === 'expiry' ? jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001) : undefined;
    if (action !== 'expiry') service[action](actor);
    release([{ azureTenantId: tenant }]);
    try { await expect(callback).rejects.toThrow('cancelled or expired'); }
    finally { clock?.mockRestore(); }
    expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
  });
  it('coalesces no callback replay while metadata is pending and validates the actor first', async () => {
    let release!: (rows: Array<{ azureTenantId: string }>) => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    accounts.azureDirectoryMetadata.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
    const { q } = await begin();
    await expect(service.callback(q.state, q.code, { ...actor, session: 'foreign' })).rejects.toThrow('does not belong');
    expect(accounts.azureDirectoryMetadata).not.toHaveBeenCalled();
    const callback = service.callback(q.state, q.code, actor); await ready;
    await expect(service.callback(q.state, q.code, actor)).rejects.toThrow('already used');
    release([{ azureTenantId: tenant }]); await expect(callback).resolves.toHaveProperty('authorizeUrl');
    expect(accounts.azureDirectoryMetadata).toHaveBeenCalledTimes(1);
  });
  it.each([MSA_CONSUMERS_TENANT, other])('rejects wrong resource tenant %s with no continuation loop', async wrongTenant => {
    const { q } = await begin(), next = await nextUrl(q), resource = prime(next, wrongTenant, 'guest', true);
    await expect(service.callback(resource.state, resource.code, actor)).rejects.toThrow('different directory');
    expect(accounts.azureDirectoryMetadata).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)).toEqual([]);
  });
  it('keeps the original deadline across the metadata continuation', async () => {
    const { q } = await begin(), started = Date.now(), clock = jest.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(started + 599_000);
      const next = await nextUrl(q), resource = prime(next, tenant, 'guest', true);
      clock.mockReturnValue(started + 600_001);
      await expect(service.callback(resource.state, resource.code, actor)).rejects.toThrow('expired');
      expect(global.fetch).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
  it('does not override work identity or explicit directory with a workspace default', async () => {
    const { url } = await begin(), work = prime(url, other, 'work-person'), next = await nextUrl(work);
    expect(next.pathname).toBe(`/${other}/oauth2/v2.0/authorize`);
    const explicit = await start(actor, other);
    await service.callback(explicit.state, explicit.code, actor);
    expect(accounts.azureDirectoryMetadata).not.toHaveBeenCalled();
  });
  it.each(['same', 'user', 'org', 'session'] as const)('includes only current actor/session connection hints (%s)', async kind => {
    accounts.azureDirectoryMetadata.mockResolvedValue([]);
    const who = kind === 'same' ? actor : { ...actor, [kind === 'user' ? 'userId' : kind === 'org' ? 'orgId' : 'session']: 'different' };
    const existing = await start(who); await service.callback(existing.state, existing.code, who);
    jest.mocked(global.fetch).mockClear();
    const { q } = await begin(), result = await service.callback(q.state, q.code, actor);
    if (kind === 'same') expect(result).toHaveProperty('authorizeUrl'); else expect(result).toEqual({ outcome: 'directory-required' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('does not repurpose an existing source connection as an unconstrained routing hint', async () => {
    const existing = await start(); await service.callback(existing.state, existing.code, actor);
    const url = new URL((await service.start(actor, service.list(actor)[0].id)).authorizeUrl), q = prime(url);
    await expect(service.callback(q.state, q.code, actor)).resolves.toEqual({ outcome: 'directory-required' });
    expect(accounts.azureDirectoryMetadata).not.toHaveBeenCalled();
  });
  it('does not use a connection hint disconnected while the workspace metadata query was pending', async () => {
    const existing = await start(); await service.callback(existing.state, existing.code, actor);
    const id = service.list(actor)[0].id;
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    accounts.azureDirectoryMetadata.mockImplementation(() => { entered(); return new Promise(resolve => { release = () => resolve([]); }); });
    const { q } = await begin(), callback = service.callback(q.state, q.code, actor);
    await ready;
    service.disconnect(actor, id); // Does not cancel the independent initial connection attempt.
    release();
    await expect(callback).resolves.toEqual({ outcome: 'directory-required' });
    expect(service.list(actor)).toEqual([]);
  });
});

describe('private directory history survives authorization sessions without becoming authorization', () => {
  const history = { list: jest.fn(), remember: jest.fn(), forget: jest.fn() };
  beforeEach(() => {
    service.onModuleDestroy();
    history.list.mockReset().mockResolvedValue({ available: true, directories: [{ id: tenant, name: 'Saved directory' }] });
    history.remember.mockReset().mockResolvedValue(true); history.forget.mockReset().mockResolvedValue(undefined);
    service = new AzureInteractiveConnectService(identity as unknown as EntraOidcProvider, undefined, metrics as never, resolver,
      { azureDirectoryMetadata: async () => [] } as never, history as never);
  });
  async function personal() {
    const u = new URL((await service.start(actor)).authorizeUrl);
    identity.primeCode('history-personal', { idToken: identity.mintIdToken({ tid: MSA_CONSUMERS_TENANT, oid: 'consumer', nonce: u.searchParams.get('nonce')! }) });
    return service.callback(u.searchParams.get('state')!, 'history-personal', actor);
  }
  it('continues a personal identity using private history without publishing or calling ARM', async () => {
    const result = await personal();
    expect(result).toHaveProperty('authorizeUrl', expect.stringContaining(`/${tenant}/`));
    expect(history.list).toHaveBeenCalledWith(actor); expect(global.fetch).not.toHaveBeenCalled();
    expect(service.list(actor)).toEqual([]); expect(history.remember).not.toHaveBeenCalled();
  });
  it.each(['unavailable', 'throws', 'multiple'])('does not choose from %s history', async reason => {
    if (reason === 'throws') history.list.mockRejectedValue(new Error('storage unavailable'));
    else history.list.mockResolvedValue(reason === 'unavailable' ? { available: false, directories: [] } : {
      available: true, directories: [{ id: tenant, name: 'One' }, { id: subscription, name: 'Two' }] });
    await expect(personal()).resolves.toEqual({ outcome: 'directory-required' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('remembers only the verified resource tenant after ARM discovery and exposes no credentials', async () => {
    const p = await start(); await service.callback(p.state, p.code, actor);
    expect(history.remember).toHaveBeenCalledWith(actor, tenant, tenant, expect.any(Date));
    expect(service.list(actor)[0].directoryHistorySaved).toBe(true);
    expect(JSON.stringify(history.remember.mock.calls)).not.toMatch(/only-in-memory|azure-person|verifier/);
  });
  it('preserves usable access and reports a failed history write', async () => {
    history.remember.mockRejectedValue(new Error('database unavailable'));
    const p = await start(); await expect(service.callback(p.state, p.code, actor)).resolves.toHaveProperty('connectionId');
    expect(service.list(actor)[0]).toMatchObject({ directoryHistorySaved: false, authorizationStatus: 'active' });
  });
  it('never remembers failed or cancelled authorization', async () => {
    const p = await start(); global.fetch = jest.fn(async () => new Response('{}', { status: 403 }));
    await expect(service.callback(p.state, p.code, actor)).rejects.toThrow();
    expect(history.remember).not.toHaveBeenCalled();
    const cancelled = await start(); service.disconnectSession(actor);
    await expect(service.callback(cancelled.state, cancelled.code, actor)).rejects.toThrow();
    expect(history.remember).not.toHaveBeenCalled();
  });
  it('cannot resurrect a connection disconnected while its metadata write is pending', async () => {
    let resolve!: (ok: boolean) => void;
    history.remember.mockImplementation(() => new Promise<boolean>(r => { resolve = r; }));
    const p = await start(), callback = service.callback(p.state, p.code, actor);
    for (let i = 0; i < 20 && !resolve; i++) await new Promise(r => setImmediate(r));
    expect(resolve).toBeDefined(); service.disconnectSession(actor); resolve(true);
    await expect(callback).rejects.toThrow(); expect(service.list(actor)).toEqual([]);
  });
  it('allows configure during a pending history write without falsely failing OAuth or losing its warning', async () => {
    let resolve!: (ok: boolean) => void;
    history.remember.mockImplementation(() => new Promise<boolean>(r => { resolve = r; }));
    const p = await start(), callback = service.callback(p.state, p.code, actor);
    for (let i = 0; i < 20 && !resolve; i++) await new Promise(r => setImmediate(r));
    const id = service.list(actor)[0].id;
    await service.configure(actor, { connection: id, name: 'Configured while saving', subscriptionId: subscription });
    resolve(false);
    await expect(callback).resolves.toEqual({ connectionId: id });
    expect(service.list(actor)[0]).toMatchObject({ name: 'Configured while saving', directoryHistorySaved: false });
  });
  it('forgets only a valid private directory and marks stale IDs distinctly from expired grants', async () => {
    await expect(service.forgetDirectory(actor, MSA_CONSUMERS_TENANT)).rejects.toThrow();
    await expect(service.forgetDirectory(actor, tenant)).resolves.toEqual({ forgotten: true });
    expect(history.forget).toHaveBeenCalledWith(actor, tenant);
    try { await service.reauthorize(actor, 'a'.repeat(48)); throw new Error('expected rejection'); }
    catch (e) { expect((e as { getResponse(): unknown }).getResponse()).toMatchObject({ code: 'azure-connection-unavailable' }); }
  });
});
