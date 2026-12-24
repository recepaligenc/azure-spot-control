import { AzureInteractiveConnectService } from './azure-interactive-connect.service';
import type { AzureInteractiveConnectionStore, StoredInteractiveConnection } from './azure-interactive-connection.store';
import { EntraOidcProvider } from '../../auth/oidc/entra-oidc.provider';
import { FakeEntra } from '../../auth/oidc/test-entra';
import type { CryptoService } from '../../crypto/crypto.service';

/**
 * W6 of MS-CONNECT-REMEDIATION (PLAN.md, 2026-10-04), owner decision KEEP=STORE-ENCRYPTED: a Microsoft connection
 * survives an API restart. The store is encrypted, keyed on the same (user, org, session) as memory, and bounded by
 * the same 8-hour retention. Before this, every restart (nine between 1 and 4 October) forgot every connection.
 */
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SUB = '11111111-2222-3333-4444-555555555555';
const CLIENT = '99999999-8888-7777-6666-555555555555';
const OID = '22222222-3333-4444-5555-666666666666';
const actor = { userId: 'user', orgId: 'workspace', session: 'api:browser' };
const originalEnv = { ...process.env }, originalFetch = global.fetch;

class MemoryStore {
  rows = new Map<string, StoredInteractiveConnection>();
  available = true;
  save = jest.fn(async (row: StoredInteractiveConnection) => { this.rows.set(row._id, structuredClone(row)); });
  remove = jest.fn(async (ids: readonly string[]) => { for (const id of ids) this.rows.delete(id); });
  removeSession = jest.fn(async (session: string) => { for (const [id, row] of this.rows) if (row.session === session) this.rows.delete(id); });
  // Deliberately UNFILTERED (review F11): the service's own retention guard must be what drops an expired row.
  loadLive = jest.fn(async () => [...this.rows.values()].map(row => structuredClone(row)));
}
// Ciphertext that does not contain its plaintext, so "no token at rest" is a meaningful assertion.
const crypto = { ready: true, encrypt: (v: string) => `enc:${Buffer.from(v).toString('base64')}`,
  decrypt: (v: string) => { if (!v.startsWith('enc:')) throw new Error('bad ciphertext'); return Buffer.from(v.slice(4), 'base64').toString(); } };

let entra: FakeEntra;
const services: AzureInteractiveConnectService[] = [];
function service(store: MemoryStore) {
  const s = new AzureInteractiveConnectService(entra as unknown as EntraOidcProvider, undefined,
    { startInteractive: jest.fn(), recordInteractiveInventory: jest.fn() } as never, undefined, undefined, undefined,
    store as unknown as AzureInteractiveConnectionStore, crypto as unknown as CryptoService);
  services.push(s); return s;
}
async function connect(s: AzureInteractiveConnectService, who = actor) {
  const url = new URL((await s.start(who, undefined, TENANT)).authorizeUrl);
  const code = `code-${Math.random()}`;
  entra.primeCode(code, { idToken: entra.mintIdToken({ tid: TENANT, oid: OID, nonce: url.searchParams.get('nonce')! }),
    accessToken: 'live-azure-access', expiresIn: 3600 });
  await s.callback(url.searchParams.get('state')!, code, who);
  await s.configure(who, { connection: s.list(who)[0].id, name: 'My development', subscriptionId: SUB, resourceGroup: 'dev' });
  await s.flushPersistence();
  return s.list(who)[0].id;
}

beforeEach(() => {
  Object.assign(process.env, { AZURE_INTERACTIVE_ENABLED: 'true', AUTH_SSO_CLIENT_ID: CLIENT, AUTH_SSO_CLIENT_SECRET: 'secret',
    AZURE_INTERACTIVE_REDIRECT_URI: 'https://app.test/api/mt/azure-interactive/callback' });
  delete process.env.AZURE_INTERACTIVE_DISCOVERY_TENANT_ID;
  entra = new FakeEntra({ clientId: CLIENT });
  global.fetch = jest.fn(async input => new Response(JSON.stringify({ value: String(input).includes('/subscriptions?')
    ? [{ subscriptionId: SUB }] : String(input).includes('/resourcegroups?') ? [{ name: 'dev' }] : [{ tenantId: TENANT }] })));
});
afterEach(async () => {
  for (const s of services.splice(0)) await s.onModuleDestroy();
  global.fetch = originalFetch; process.env = { ...originalEnv };
});

describe('Microsoft connections survive an API restart (KEEP=STORE-ENCRYPTED)', () => {
  it('mirrors a connection with its token encrypted, never as plaintext', async () => {
    const store = new MemoryStore();
    const id = await connect(service(store));
    const row = store.rows.get(id)!;
    expect(row).toMatchObject({ orgId: 'workspace', userId: 'user', session: 'api:browser', tenantId: TENANT, name: 'My development',
      scope: { subscriptionId: SUB, resourceGroup: 'dev' } });
    expect(row.tokenEnc).toMatch(/^enc:/);
    expect(JSON.stringify(row)).not.toContain('live-azure-access');
    expect(row.retainUntil.getTime() - Date.now()).toBeLessThanOrEqual(8 * 3_600_000);
  });

  it('restores it in a new process for the same user, org and session — and for nobody else', async () => {
    const store = new MemoryStore();
    const first = service(store), id = await connect(first);
    await first.onModuleDestroy();
    expect(store.rows.has(id)).toBe(true); // shutdown clears memory only

    const restarted = service(store);
    await restarted.onModuleInit();
    expect(restarted.list(actor)).toEqual([expect.objectContaining({ id, name: 'My development', tenantId: TENANT })]);
    await expect(restarted.automationContext(actor, id)).resolves.toMatchObject({ tenantId: TENANT, oid: OID, name: 'My development' });
    expect(restarted.list({ ...actor, session: 'api:someone-else' })).toEqual([]);
    expect(() => restarted.list({ ...actor, orgId: 'other-org' })).not.toThrow();
    expect(restarted.list({ ...actor, orgId: 'other-org' })).toEqual([]);
    await expect(restarted.automationContext({ ...actor, userId: 'intruder' }, id)).rejects.toThrow('Reconnect');
  });

  it('deletes the stored copy on disconnect and on session eviction', async () => {
    const store = new MemoryStore();
    const s = service(store), id = await connect(s);
    s.disconnect(actor, id); await s.flushPersistence();
    expect(store.rows.has(id)).toBe(false);
    const other = { ...actor, session: 'api:second' };
    const id2 = await connect(s, other);
    (s as unknown as { evictSession(session: string): void }).evictSession('api:second'); await s.flushPersistence();
    expect(store.rows.has(id2)).toBe(false);
    expect(store.removeSession).toHaveBeenCalledWith('api:second');
  });

  it('does not restore a row past its retention, and deletes one it cannot decrypt', async () => {
    const store = new MemoryStore();
    const first = service(store), id = await connect(first);
    await first.onModuleDestroy();
    const row = store.rows.get(id)!;
    store.rows.set('tampered', { ...row, _id: 'tampered', tokenEnc: 'not-ciphertext' });
    store.rows.set('stale', { ...row, _id: 'stale', retainUntil: new Date(Date.now() - 1) });
    const restarted = service(store);
    await restarted.onModuleInit(); await restarted.flushPersistence();
    expect(restarted.list(actor).map(c => c.id)).toEqual([id]);
    expect(store.rows.has('tampered')).toBe(false);
  });

  it('a credential Azure refused stays refused after a restart (review F1)', async () => {
    const store = new MemoryStore();
    const first = service(store), id = await connect(first);
    (global.fetch as jest.Mock).mockImplementationOnce(async () => new Response('{}', { status: 401 }));
    await expect(first.listResources(actor, id, SUB, 'dev')).rejects.toThrow(/reconnect/i);
    await first.flushPersistence();
    expect(store.rows.get(id)).toMatchObject({ tokenEnc: null, refreshEnc: null });
    await first.onModuleDestroy();
    const restarted = service(store); await restarted.onModuleInit();
    expect(restarted.list(actor)[0]).toMatchObject({ id, authorizationStatus: 'reauth-required' });
    await expect(restarted.handOverAzureAccess(actor, id, { clientId: CLIENT, tenantId: TENANT, oid: OID })).rejects.toThrow();
  });

  it('the refusal save retries, and shutdown lands it before clearing memory (review N1, N2)', async () => {
    const store = new MemoryStore();
    const first = service(store), id = await connect(first);
    store.save.mockRejectedValueOnce(new Error('transient store error'));
    (global.fetch as jest.Mock).mockImplementationOnce(async () => new Response('{}', { status: 401 }));
    await expect(first.listResources(actor, id, SUB, 'dev')).rejects.toThrow(/reconnect/i);
    await first.onModuleDestroy(); // no explicit flush: shutdown itself must land the queued refusal
    expect(store.rows.get(id)).toMatchObject({ tokenEnc: null, refreshEnc: null });
  });

  it('does not hand over access that would expire before the setup can use it (review N5)', async () => {
    const store = new MemoryStore();
    const s = service(store);
    const url = new URL((await s.start(actor, undefined, TENANT)).authorizeUrl);
    entra.primeCode('short-lived', { idToken: entra.mintIdToken({ tid: TENANT, oid: OID, nonce: url.searchParams.get('nonce')! }),
      accessToken: 'short-access', expiresIn: 300 });
    await s.callback(url.searchParams.get('state')!, 'short-lived', actor);
    const id = s.list(actor)[0].id;
    await expect(s.handOverAzureAccess(actor, id, { clientId: CLIENT, tenantId: TENANT, oid: OID })).resolves.toBeNull();
  });

  it('still hands over a fresh token that has no refresh token (round 3, O3)', async () => {
    const store = new MemoryStore();
    const s = service(store), id = await connect(s); // the fixture issues a one-hour token and no refresh token
    await expect(s.handOverAzureAccess(actor, id, { clientId: CLIENT, tenantId: TENANT, oid: OID }))
      .resolves.toMatchObject({ accessToken: 'live-azure-access' });
  });

  it('a disconnect is not reported until the stored copy is gone, and changes nothing when it cannot be (review F2)', async () => {
    const store = new MemoryStore();
    const s = service(store), id = await connect(s);
    store.remove.mockRejectedValueOnce(new Error('store unavailable'));
    await expect(s.disconnectDurably(actor, id)).rejects.toThrow(/nothing was changed/);
    expect(store.rows.has(id)).toBe(true); expect(s.list(actor)).toHaveLength(1);
    await s.disconnectDurably(actor, id); await s.flushPersistence();
    expect(store.rows.has(id)).toBe(false); expect(s.list(actor)).toEqual([]);
    await expect(s.disconnectDurably({ ...actor, session: 'api:other' }, id)).rejects.toThrow('Reconnect');
  });

  it('stays memory-only, exactly as before, when the store or the key is unavailable', async () => {
    const store = new MemoryStore(); store.available = false;
    const s = service(store);
    await connect(s);
    expect(store.save).not.toHaveBeenCalled();
    expect(s.list(actor)).toHaveLength(1);
  });
});
