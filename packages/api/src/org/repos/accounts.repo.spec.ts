import { MongoAccountsRepo } from './accounts.repo';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';

// A fake tenant-db provider that records which collection each op hit + stores docs per collection.
function fakeStore() {
  const store: Record<string, Record<string, unknown>[]> = {};
  const provider = {
    tenantDbForOrgStore: () => ({
      collection: (name: string) => {
        store[name] ??= [];
        return {
          createIndex: async () => undefined,
          createIndexes: async () => [],
          dropIndex: async () => { throw Object.assign(new Error('index not found'), { code: 27 }); }, // a fresh org has no old index — Mongo's IndexNotFound
          find: () => ({ toArray: async () => store[name] }),
          findOne: async (q: { _id: string }) => store[name].find((d) => d._id === q._id) ?? null,
          insertOne: async (doc: Record<string, unknown>) => { store[name].push(doc); return { insertedId: doc._id }; },
          deleteOne: async (q: { _id: string }) => { const i = store[name].findIndex((d) => d._id === q._id); if (i >= 0) store[name].splice(i, 1); return { deletedCount: i >= 0 ? 1 : 0 }; },
        };
      },
    }),
  };
  return { orgStore: new OrgStore(provider as never), store };
}

const ctx = (orgId: string): OrgContext => ({ userId: 'u', orgId, role: 'org-admin', subtreeIds: [orgId] });
const acct = { name: 'orion-dev', subscriptionId: 's1', azureTenantId: 't1', source: 'sp-cert' as const, spCertEnc: 'enc', isDefault: false };

describe('Express new-account preflight query boundaries', () => {
  function fixture() {
    const findOne = jest.fn().mockResolvedValue(null);
    const collection = jest.fn().mockReturnValue({ findOne });
    const repo = new MongoAccountsRepo(new OrgStore({ tenantDbForOrgStore: () => ({ collection }) } as never));
    return { repo, findOne, collection };
  }
  it('bounds both lookups and reads only identifiers from the caller collection', async () => {
    const f = fixture();
    expect(await f.repo.findExpressCreateConflict(ctx('oeng'), { name: 'New', scope: { clientId: 'c', tenantId: 't', subscriptionId: 's' } })).toBeNull();
    expect(f.collection.mock.calls.every(([name]) => name === 'o_oeng_accounts')).toBe(true);
    expect(f.findOne).toHaveBeenCalledTimes(2);
    for (const [, options] of f.findOne.mock.calls) expect(options).toEqual({ projection: { _id: 1, orgId: 1 }, timeoutMS: 2000 });
  });
  it('refuses a foreign org stamp without exposing the other account identifier', async () => {
    const f = fixture(); f.findOne.mockResolvedValue({ _id: 'foreign', orgId: 'osales' });
    await expect(f.repo.findExpressCreateConflict(ctx('oeng'), { name: 'Taken' })).rejects.toThrow('org-isolation invariant');
  });
  it('propagates timeout rather than authorizing a new account from missing evidence', async () => {
    const f = fixture(); f.findOne.mockRejectedValue(new Error('query timeout'));
    await expect(f.repo.findExpressCreateConflict(ctx('oeng'), { name: 'New' })).rejects.toThrow('query timeout');
  });
});

describe('Azure routing metadata inventory', () => {
  function fixture(rows: Record<string, unknown>[]) {
    const cursor = { limit: jest.fn().mockReturnThis(), toArray: jest.fn().mockResolvedValue(rows) };
    const find = jest.fn().mockReturnValue(cursor);
    const collection = jest.fn().mockReturnValue({ find });
    const repo = new MongoAccountsRepo(new OrgStore({ tenantDbForOrgStore: () => ({ collection }) } as never));
    return { repo, find, collection, cursor };
  }
  it('uses only caller collection, bounded query and credential-free projection/output', async () => {
    const f = fixture([{ orgId: 'oeng', azureTenantId: 'tenant', spSecretEnc: 'never-return-this', name: 'private' }]);
    expect(await f.repo.azureDirectoryMetadata('oeng')).toEqual([{ azureTenantId: 'tenant', provider: undefined }]);
    expect(f.collection).toHaveBeenCalledWith('o_oeng_accounts');
    expect(f.find).toHaveBeenCalledWith({}, { projection: { _id: 0, orgId: 1, azureTenantId: 1, provider: 1 }, timeoutMS: 2000 });
    expect(f.cursor.limit).toHaveBeenCalledWith(1001);
  });
  it.each([1000, 1001])('does not treat truncated %s-row inventory as complete', async count => {
    const f = fixture(Array.from({ length: count }, () => ({ orgId: 'oeng', azureTenantId: 'same' })));
    const rows = await f.repo.azureDirectoryMetadata('oeng');
    if (count > 1000) expect(rows).toBeNull(); else expect(rows).toHaveLength(count);
  });
  it('rejects a foreign org stamp even in the correct physical collection', async () => {
    const f = fixture([{ orgId: 'osales', azureTenantId: 'foreign' }]);
    await expect(f.repo.azureDirectoryMetadata('oeng')).rejects.toThrow('org-isolation invariant');
  });
  it('propagates query timeout so the caller cannot infer a complete candidate set', async () => {
    const f = fixture([]); f.cursor.toArray.mockRejectedValue(new Error('query timeout'));
    await expect(f.repo.azureDirectoryMetadata('oeng')).rejects.toThrow('query timeout');
  });
});

describe('MongoAccountsRepo — per-org physical isolation via OrgStore', () => {
  it('create writes into the CALLER org\'s collection, stamps orgId + a spOrgNonce', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoAccountsRepo(orgStore);
    const out = await repo.create(ctx('oeng'), acct, 1);
    expect(out).toMatchObject({ name: 'orion-dev', orgId: 'oeng', source: 'sp-cert' });
    expect(out.spOrgNonce).toMatch(/^n[0-9a-f]+$/); // the Azure-tag nonce (design §5)
    expect(Object.keys(store).every((k) => k.startsWith('o_oeng_'))).toBe(true); // ONLY the caller org's namespaces
    expect(store).toHaveProperty('o_oeng_accounts');
  });

  it('list/get return ONLY the caller org\'s accounts — a DIFFERENT org sees a separate collection (isolation)', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoAccountsRepo(orgStore);
    const a = await repo.create(ctx('oeng'), acct, 1);
    await repo.create(ctx('osales'), { ...acct, name: 'sales-box' }, 1);

    expect((await repo.list(ctx('oeng'))).map((x) => x.name)).toEqual(['orion-dev']);
    expect((await repo.list(ctx('osales'))).map((x) => x.name)).toEqual(['sales-box']);
    // physically separate collections
    expect(Object.keys(store).every((k) => k.startsWith('o_oeng_') || k.startsWith('o_osales_'))).toBe(true);
    expect(store).toHaveProperty('o_oeng_accounts');
    expect(store).toHaveProperty('o_osales_accounts');
    // org sales can't fetch org eng's account by id — it's just not in sales's collection
    expect(await repo.get(ctx('osales'), a._id)).toBeNull();
    expect(await repo.get(ctx('oeng'), a._id)).toMatchObject({ name: 'orion-dev' });
  });

  it('TRIPWIRE: a misfiled account doc (foreign orgId in this org\'s collection) is rejected LOUD by get + list — never drives a cross-org Vault secret path (§5.2)', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoAccountsRepo(orgStore);
    await repo.create(ctx('oeng'), acct, 1); // provisions o_oeng_accounts
    // migration/import/restore bug: an account carrying orgId 'osales' lands in oeng's OWN physical collection. The
    // credential factory builds the Vault path from doc.orgId (→ orgs/osales/accounts/..) — this MUST fail before it
    // can resolve ANOTHER tenant's secret. The base tripwire fails loud on both read paths.
    store['o_oeng_accounts'].push({ _id: 'evil', orgId: 'osales', name: 'x', subscriptionId: 's', azureTenantId: 't', source: 'sp-secret', isDefault: false, spOrgNonce: 'n', createdAt: new Date() });
    await expect(repo.list(ctx('oeng'))).rejects.toThrow(/org-isolation invariant/i);
    await expect(repo.get(ctx('oeng'), 'evil')).rejects.toThrow(/org-isolation invariant/i);
  });

  it('remove deletes only within the caller org', async () => {
    const { orgStore } = fakeStore();
    const repo = new MongoAccountsRepo(orgStore);
    const a = await repo.create(ctx('oeng'), acct, 1);
    expect(await repo.remove(ctx('osales'), a._id)).toBe(false); // not in sales's collection
    expect(await repo.remove(ctx('oeng'), a._id)).toBe(true);
    expect(await repo.list(ctx('oeng'))).toEqual([]);
  });
});
