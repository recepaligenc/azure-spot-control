import { ForbiddenException } from '@nestjs/common';
import { OrgStore, TenantRepo, tenantCollectionName } from './org-store';
import { closureRowsForNewOrg, type ClosureRow } from './org-closure';

// a fake tenant-db provider that just records which collection name was asked for
function fakeDb() {
  const asked: string[] = [];
  const db = { collection: (name: string) => { asked.push(name); return { name } as never; } };
  return { db: { tenantDbForOrgStore: () => db } as never, asked };
}

describe('tenantCollectionName (no namespace injection)', () => {
  it('builds o_<orgId>_<coll> for a valid cuid-like id', () => {
    expect(tenantCollectionName('cabc123', 'accounts')).toBe('o_cabc123_accounts');
    expect(tenantCollectionName('cabc123', 'vms')).toBe('o_cabc123_vms');
  });

  it('REFUSES an unsafe org id — never injects a path/namespace (security)', () => {
    for (const bad of ['', '../other', 'a b', 'a.b', 'a$b', 'a/b', 'a\u0000b']) {
      expect(() => tenantCollectionName(bad, 'accounts')).toThrow(/unsafe org id/i);
    }
  });
});

describe('OrgStore — the choke point', () => {
  it('for(orgId) binds to exactly that org\'s collections', () => {
    const { db, asked } = fakeDb();
    const repo = new OrgStore(db).for('corg1');
    expect(repo).toBeInstanceOf(TenantRepo);
    repo.collection('accounts');
    repo.collection('vms');
    expect(asked).toEqual(['o_corg1_accounts', 'o_corg1_vms']); // ONLY this org's namespaces
  });

  it('for(null/undefined) FAILS CLOSED — refuses tenant access with no active org', () => {
    const { db } = fakeDb();
    const store = new OrgStore(db);
    expect(() => store.for(null)).toThrow(ForbiddenException);
    expect(() => store.for(undefined)).toThrow(ForbiddenException);
    expect(() => store.for('')).toThrow(ForbiddenException);
  });

  it('stamp() tags the owning org on a doc (defense-in-depth integrity marker)', () => {
    const { db } = fakeDb();
    expect(new OrgStore(db).for('corg1').stamp({ name: 'x' })).toEqual({ name: 'x', orgId: 'corg1' });
  });

  describe('subtree resolution (parent reads its sub-orgs only)', () => {
    // root → eng → platform ; root → sales
    let closure: ClosureRow[] = closureRowsForNewOrg('croot', null, []);
    const eng = closureRowsForNewOrg('ceng', 'croot', closure.filter((r) => r.descendantId === 'croot'));
    closure = [...closure, ...eng];
    const plat = closureRowsForNewOrg('cplat', 'ceng', closure.filter((r) => r.descendantId === 'ceng'));
    closure = [...closure, ...plat];
    const sales = closureRowsForNewOrg('csales', 'croot', closure.filter((r) => r.descendantId === 'croot'));
    closure = [...closure, ...sales];

    it('root subtree = the whole tree; eng subtree = eng+platform only (NOT root/sales)', () => {
      const { db } = fakeDb();
      const store = new OrgStore(db);
      expect(store.subtreeIds('croot', closure).sort()).toEqual(['ceng', 'cplat', 'croot', 'csales']);
      expect(store.subtreeIds('ceng', closure).sort()).toEqual(['ceng', 'cplat']);
      expect(store.subtreeIds('cplat', closure)).toEqual(['cplat']);
    });

    it('forSubtree returns one TenantRepo per in-scope org, each bound to its own collections', () => {
      const { db, asked } = fakeDb();
      const repos = new OrgStore(db).forSubtree('ceng', closure);
      expect(repos.map((r) => r.orgId).sort()).toEqual(['ceng', 'cplat']);
      repos.forEach((r) => r.collection('vms'));
      expect(asked.sort()).toEqual(['o_ceng_vms', 'o_cplat_vms']); // sales/root collections NEVER touched
    });

    it('subtree resolution fails closed with no active org', () => {
      const { db } = fakeDb();
      expect(() => new OrgStore(db).subtreeIds(null, closure)).toThrow(ForbiddenException);
    });
  });
});

it('provisions a separate90-day interactive metric TTL and cohort indexes without expiring Express recovery journals', async () => {
  const calls: Array<{ name: string; keys: object; options?: object }> = [];
  const db = { collection: (name: string) => ({
    createIndex: async (keys: object, options?: object) => { calls.push({ name, keys, options }); },
    createIndexes: async (indexes: Array<{ key: object; name: string; unique?: boolean }>) => {
      for (const { key, ...options } of indexes) calls.push({ name, keys: key, options });
    },
    dropIndex: async () => undefined,
  }) };
  await new OrgStore({ tenantDbForOrgStore: () => db } as never).provision('org1');
  expect(calls).toContainEqual({ name: 'o_org1_azure_interactive_attempts', keys: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } });
  expect(calls).toContainEqual({ name: 'o_org1_azure_interactive_attempts', keys: { metricVersion: 1, startedAt: 1, _id: 1 }, options: undefined });
  expect(calls).toContainEqual({ name: 'o_org1_express_attempts', keys: { metricVersion: 1, startedAt: 1, _id: 1 }, options: undefined });
  expect(calls.filter(c => c.name === 'o_org1_express_attempts').some(c => (c.options as { expireAfterSeconds?: number } | undefined)?.expireAfterSeconds !== undefined)).toBe(false);
});
