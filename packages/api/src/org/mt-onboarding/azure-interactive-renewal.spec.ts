import { AzureInteractiveConnectService } from './azure-interactive-connect.service';
import { EntraOidcProvider } from '../../auth/oidc/entra-oidc.provider';
import { OidcError } from '../../auth/oidc/oidc-provider.port';
import { FakeEntra } from '../../auth/oidc/test-entra';
import { TenantResolver } from './tenant-resolver';

const actor = { userId: 'u1', orgId: 'o1', session: 'api:s1' };
const tenant = '11111111-2222-3333-4444-555555555555';
const subscription = '22222222-2222-3333-4444-555555555555';
const env = { ...process.env }, originalFetch = global.fetch;
const identity = new FakeEntra({ clientId: 'test-app' });
let service: AzureInteractiveConnectService, refresh: jest.Mock, sequence = 0;
const reply = (value: unknown) => new Response(JSON.stringify(value));
const arm = async (input: unknown) => reply({ value: String(input).includes('/subscriptions?') ? [{ subscriptionId: subscription, displayName: 'Development' }] : String(input).includes('/resourcegroups?') ? [{ name: 'dev' }] : [{ tenantId: tenant }] });
function prime(url: URL, oid = 'azure-person', seconds = 5400, renewable = true) {
  const code = `renew-code-${++sequence}`;
  const tokens = { idToken: identity.mintIdToken({ tid: tenant, oid, nonce: url.searchParams.get('nonce')! }), accessToken: 'initial-arm', expiresIn: seconds, ...(renewable ? { refreshToken: 'initial-refresh' } : {}) };
  identity.primeCode(code, tokens);
  return { state: url.searchParams.get('state')!, code };
}
async function connect(renewable = true, seconds = 5400) {
  const p = prime(new URL((await service.start(actor, undefined, tenant)).authorizeUrl), 'azure-person', seconds, renewable);
  await service.callback(p.state, p.code, actor);
  const id = service.list(actor)[0].id;
  await service.configure(actor, { connection: id, name: 'My development', subscriptionId: subscription, resourceGroup: 'dev' });
  return id;
}
beforeEach(() => {
  process.env.AZURE_INTERACTIVE_ENABLED = 'true'; process.env.AUTH_SSO_CLIENT_ID = 'test-app';
  process.env.AUTH_SSO_CLIENT_SECRET = 'test-secret'; process.env.AZURE_INTERACTIVE_REDIRECT_URI = 'https://test/api/mt/azure-interactive/callback';
  refresh = jest.fn().mockResolvedValue({ accessToken: 'renewed-arm', refreshToken: 'rotated-refresh', expiresIn: 5400 });
  service = new AzureInteractiveConnectService({ exchangeCode: identity.exchangeCode.bind(identity), getJwks: identity.getJwks.bind(identity), refreshAzureToken: refresh } as EntraOidcProvider, undefined, { startInteractive: jest.fn().mockResolvedValue(undefined) } as never, new TenantResolver());
  global.fetch = jest.fn(arm) as typeof fetch;
});
afterEach(() => { service.onModuleDestroy(); global.fetch = originalFetch; process.env = { ...env }; jest.restoreAllMocks(); });

it('requests offline access only for the Azure phase and honors a provider lifetime longer than one hour', async () => {
  const identityOnly = new URL((await service.start(actor)).authorizeUrl);
  expect(identityOnly.searchParams.get('scope')).not.toContain('offline_access');
  const azure = new URL((await service.start(actor, undefined, tenant)).authorizeUrl);
  expect(azure.searchParams.get('scope')).toContain('offline_access');
  const id = await connect(); const c = service.list(actor).find(c => c.id === id)!;
  expect(new Date(c.expiresAt).getTime() - Date.now()).toBeGreaterThan(5300_000);
  expect(c).toMatchObject({ canRenew: true, authorizationStatus: 'active' });
  expect(JSON.stringify(c)).not.toMatch(/initial-arm|initial-refresh|azure-person/);
});
it('refresh rotates server-only credentials and preserves the exact ID, name and resource scope', async () => {
  const id = await connect(); const before = service.list(actor)[0];
  const updated = await service.renew(actor, id);
  expect(updated).toMatchObject({ id, name: before.name, scope: before.scope, authorizationStatus: 'active', canRenew: true });
  expect(refresh).toHaveBeenLastCalledWith({ tenantId: tenant, clientId: 'test-app', refreshToken: 'initial-refresh' });
  await service.renew(actor, id);
  expect(refresh).toHaveBeenLastCalledWith({ tenantId: tenant, clientId: 'test-app', refreshToken: 'rotated-refresh' });
  expect(JSON.stringify(service.list(actor))).not.toMatch(/initial-arm|renewed-arm|refreshToken|rotated-refresh/);
});
it('retains the previous refresh credential when Microsoft does not rotate it', async () => {
  const id = await connect(); refresh.mockResolvedValue({ accessToken: 'renewed-arm', expiresIn: 5400 });
  await service.renew(actor, id); await service.renew(actor, id);
  expect(refresh).toHaveBeenLastCalledWith(expect.objectContaining({ refreshToken: 'initial-refresh' }));
});
it('coalesces concurrent renewal before authenticated ARM demand and uses only the new bearer', async () => {
  const id = await connect(); const expires = Date.parse(service.list(actor)[0].expiresAt);
  jest.spyOn(Date, 'now').mockReturnValue(expires + 1);
  let release!: (value: unknown) => void;
  refresh.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const a = service.resourceGroups(actor, id, subscription), b = service.resourceGroups(actor, id, subscription);
  await Promise.resolve(); expect(refresh).toHaveBeenCalledTimes(1);
  release({ accessToken: 'new-bearer', refreshToken: 'new-refresh', expiresIn: 3600 });
  await Promise.all([a, b]);
  const last = (global.fetch as jest.Mock).mock.calls.at(-1)!;
  expect(new Headers(last[1].headers).get('authorization')).toBe('Bearer new-bearer');
});
it('expired credentials without refresh retain visible metadata but perform no Azure operation', async () => {
  const id = await connect(false); const expires = Date.parse(service.list(actor)[0].expiresAt);
  jest.spyOn(Date, 'now').mockReturnValue(expires + 1); (global.fetch as jest.Mock).mockClear();
  expect(service.list(actor)[0]).toMatchObject({ id, name: 'My development', authorizationStatus: 'reauth-required', canRenew: false });
  await expect(service.resourceGroups(actor, id, subscription)).rejects.toThrow('expired');
  expect(global.fetch).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();
});
it('logout during renewal cannot resurrect credentials or send the waiting Azure request', async () => {
  const id = await connect(); let release!: (value: unknown) => void;
  refresh.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const renewing = service.renew(actor, id); await Promise.resolve(); service.disconnectSession(actor);
  release({ accessToken: 'late-token', refreshToken: 'late-refresh', expiresIn: 3600 });
  await expect(renewing).rejects.toThrow('expired'); expect(service.list(actor)).toEqual([]);
});
it('another session or organization cannot renew or reauthorize an owned grant', async () => {
  const id = await connect();
  await expect(service.renew({ ...actor, session: 'api:other' }, id)).rejects.toThrow('Reconnect');
  expect(() => service.reauthorize({ ...actor, orgId: 'other' }, id)).toThrow('Reconnect');
  expect(refresh).not.toHaveBeenCalled();
});
it('removes credential and metadata at the absolute retention bound even when renewable', async () => {
  const id = await connect(); const until = Date.parse(service.list(actor)[0].sessionExpiresAt!);
  jest.spyOn(Date, 'now').mockReturnValue(until + 1);
  expect(service.list(actor)).toEqual([]); await expect(service.renew(actor, id)).rejects.toThrow('Reconnect');
  expect(refresh).not.toHaveBeenCalled();
});
it('terminal renewal refusal keeps the named row but requires reauthorization', async () => {
  const id = await connect(); refresh.mockRejectedValue(new OidcError('oidc-code-invalid', 'Provider refused'));
  await expect(service.renew(actor, id)).rejects.toThrow('reconnect');
  expect(service.list(actor)[0]).toMatchObject({ id, name: 'My development', canRenew: false, authorizationStatus: 'reauth-required' });
});
it('transient renewal failure retains the grant, uses a still-valid bearer and allows a later retry', async () => {
  const id = await connect(); const expires = Date.parse(service.list(actor)[0].expiresAt);
  jest.spyOn(Date, 'now').mockReturnValue(expires - 30_000);
  refresh.mockRejectedValue(new OidcError('oidc-provider-unavailable', 'Temporary'));
  await expect(service.resourceGroups(actor, id, subscription)).resolves.toEqual([{ name: 'dev' }]);
  await expect(service.renew(actor, id)).rejects.toThrow('retry');
  expect(service.list(actor)[0]).toMatchObject({ canRenew: true, authorizationStatus: 'active' });
  refresh.mockResolvedValue({ accessToken: 'recovered', expiresIn: 3600 });
  await expect(service.renew(actor, id)).resolves.toMatchObject({ canRenew: true });
});
it('transient failure after bearer expiry does not send an expired Azure token', async () => {
  const id = await connect(); const expires = Date.parse(service.list(actor)[0].expiresAt);
  jest.spyOn(Date, 'now').mockReturnValue(expires + 1); (global.fetch as jest.Mock).mockClear();
  refresh.mockRejectedValue(new OidcError('oidc-provider-unavailable', 'Temporary'));
  await expect(service.resourceGroups(actor, id, subscription)).rejects.toThrow('retry');
  expect(global.fetch).not.toHaveBeenCalled(); expect(service.list(actor)[0].canRenew).toBe(true);
});
it('ARM revocation is not replayed and removes refresh authority', async () => {
  const id = await connect(); global.fetch = jest.fn(async () => new Response('', { status: 401 }));
  await expect(service.vmRequest(actor, id, `/subscriptions/${subscription}/resourceGroups/dev/providers/Microsoft.Compute/virtualMachines/vm`, 'start')).rejects.toThrow('revoked');
  expect(global.fetch).toHaveBeenCalledTimes(1); expect(refresh).not.toHaveBeenCalled();
  expect(service.list(actor)[0].canRenew).toBe(false);
});
it('reauthorizes the same Azure identity in place without losing saved name and scope', async () => {
  const id = await connect(false); const url = new URL((await service.reauthorize(actor, id)).authorizeUrl);
  expect(url.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`); expect(url.searchParams.has('prompt')).toBe(false);
  const p = prime(url); await expect(service.callback(p.state, p.code, actor)).resolves.toEqual({ connectionId: id });
  expect(service.list(actor)).toHaveLength(1); expect(service.list(actor)[0]).toMatchObject({ id, name: 'My development', scope: { subscriptionId: subscription, resourceGroup: 'dev' }, canRenew: true });
});
it('reauthorization cannot attach a different Azure person to an existing connection label', async () => {
  const id = await connect(); const p = prime(new URL((await service.reauthorize(actor, id)).authorizeUrl), 'another-person');
  await expect(service.callback(p.state, p.code, actor)).rejects.toThrow('different account');
  expect(service.list(actor)[0]).toMatchObject({ id, name: 'My development' });
});
it('reauthorization refuses a lost resource group instead of silently broadening the saved scope', async () => {
  const id = await connect(); const p = prime(new URL((await service.reauthorize(actor, id)).authorizeUrl));
  global.fetch = jest.fn(async input => String(input).includes('/resourcegroups?') ? reply({ value: [] }) : arm(input)) as typeof fetch;
  await expect(service.callback(p.state, p.code, actor)).rejects.toThrow('saved resource group');
  expect(service.list(actor)[0]).toMatchObject({ id, scope: { resourceGroup: 'dev' } });
});
it('scope editing or disconnect during reauthorization prevents a stale callback from replacing the connection', async () => {
  const id = await connect(); const p = prime(new URL((await service.reauthorize(actor, id)).authorizeUrl));
  await service.configure(actor, { connection: id, name: 'New edit', subscriptionId: subscription, resourceGroup: 'dev' });
  await expect(service.callback(p.state, p.code, actor)).rejects.toThrow('changed');
  expect(service.list(actor)[0].name).toBe('New edit');
  const next = prime(new URL((await service.reauthorize(actor, id)).authorizeUrl)); service.disconnect(actor, id);
  await expect(service.callback(next.state, next.code, actor)).rejects.toThrow('expired'); expect(service.list(actor)).toEqual([]);
});
it('an old ARM 401 cannot erase a newer credential generation and is never replayed', async () => {
  const id = await connect(); let release!: (r: Response) => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  global.fetch = jest.fn(async () => { entered(); return new Promise<Response>(resolve => { release = resolve; }); });
  const request = service.resourceGroups(actor, id, subscription); await ready;
  const renewed = await service.renew(actor, id); release(new Response('', { status: 401 }));
  await expect(request).rejects.toThrow('authorization changed');
  expect(service.list(actor)[0]).toMatchObject({ canRenew: true, authorizationStatus: 'active', credentialVersion: renewed.credentialVersion });
  expect(global.fetch).toHaveBeenCalledTimes(1);
});
it('terminal revocation during pending refresh fences the late token result', async () => {
  const id = await connect(); let finishArm!: (r: Response) => void, finishRefresh!: (r: unknown) => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  global.fetch = jest.fn(async () => { entered(); return new Promise<Response>(resolve => { finishArm = resolve; }); });
  const request = service.resourceGroups(actor, id, subscription); await ready;
  refresh.mockImplementation(() => new Promise(resolve => { finishRefresh = resolve; }));
  const renewal = service.renew(actor, id); await Promise.resolve();
  finishArm(new Response('', { status: 401 })); await expect(request).rejects.toThrow('revoked');
  finishRefresh({ accessToken: 'too-late', refreshToken: 'too-late-refresh', expiresIn: 3600 });
  await expect(renewal).rejects.toThrow('revoked'); expect(service.list(actor)[0].canRenew).toBe(false);
});
it('logout cancels provisional callback renewal before any Azure discovery can continue', async () => {
  const p = prime(new URL((await service.start(actor, undefined, tenant)).authorizeUrl), 'azure-person', 30);
  let finish!: (r: unknown) => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  refresh.mockImplementation(() => { entered(); return new Promise(resolve => { finish = resolve; }); });
  const callback = service.callback(p.state, p.code, actor); await ready;
  service.disconnectSession(actor); finish({ accessToken: 'late-provisional', refreshToken: 'late-refresh', expiresIn: 3600 });
  await expect(callback).rejects.toThrow('expired');
  expect(global.fetch).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledTimes(1); expect(service.list(actor)).toEqual([]);
});
it('configure waits for a forced renewal even when the original bearer still has ample lifetime', async () => {
  const id = await connect(); let finish!: (r: unknown) => void;
  refresh.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const renewal = service.renew(actor, id);
  let configured = false;
  const configuring = service.configure(actor, { connection: id, name: 'Edited during renewal', subscriptionId: subscription, resourceGroup: 'dev' }).then(c => { configured = true; return c; });
  await Promise.resolve(); await Promise.resolve(); expect(configured).toBe(false);
  finish({ accessToken: 'fresh-arm', refreshToken: 'fresh-refresh', expiresIn: 3600 });
  await renewal; const updated = await configuring;
  expect(updated).toMatchObject({ name: 'Edited during renewal', canRenew: true, authorizationStatus: 'active', credentialVersion: 1 });
  expect(service.list(actor)[0]).toMatchObject(updated);
});
it('configure joins a renewal that starts during its resource-group discovery', async () => {
  const id = await connect(); let groupsReady!: () => void, finishGroups!: (r: Response) => void, finishRefresh!: (r: unknown) => void;
  const ready = new Promise<void>(resolve => { groupsReady = resolve; });
  global.fetch = jest.fn(async () => { groupsReady(); return new Promise<Response>(resolve => { finishGroups = resolve; }); });
  let configured = false;
  const configuring = service.configure(actor, { connection: id, name: 'Changed after discovery', subscriptionId: subscription, resourceGroup: 'dev' }).then(c => { configured = true; return c; });
  await ready;
  refresh.mockImplementation(() => new Promise(resolve => { finishRefresh = resolve; }));
  const renewal = service.renew(actor, id); await Promise.resolve();
  finishGroups(reply({ value: [{ name: 'dev' }] }));
  await new Promise(resolve => setImmediate(resolve)); expect(configured).toBe(false);
  finishRefresh({ accessToken: 'latest-arm', refreshToken: 'latest-refresh', expiresIn: 3600 });
  // Configure publishes first after adopting the refreshed credentials. The older metadata reader
  // reports a safe conflict, not a terminal Microsoft refusal.
  await expect(renewal).rejects.toMatchObject({ status: 409 }); const saved = await configuring;
  expect(saved).toMatchObject({ name: 'Changed after discovery', credentialVersion: 1, canRenew: true, authorizationStatus: 'active' });
  refresh.mockResolvedValue({ accessToken: 'another-token', expiresIn: 3600 });
  await service.renew(actor, id);
  expect(refresh).toHaveBeenLastCalledWith(expect.objectContaining({ refreshToken: 'latest-refresh' }));
});
