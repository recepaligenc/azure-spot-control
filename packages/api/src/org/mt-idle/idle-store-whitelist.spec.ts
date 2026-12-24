import { ForbiddenException } from '@nestjs/common';
import { OrgStore, TENANT_COLLECTIONS, tenantCollectionName } from '../org-store';
import { makeIdleStore } from './mt-idle.module';
import type { IdleStateDoc } from './idle-store';

/**
 * THE GAP TEST (no Mongo needed) — drives the REAL production `makeIdleStore` adapter through the REAL
 * `OrgStore`/`TenantRepo`, so it exercises the runtime whitelist (`tenantCollectionName`) the unit-level fakes used
 * to BYPASS. Before the fix, `idle_policy`/`idle_state`/`idle_signals` were absent from `TENANT_COLLECTIONS` and the
 * adapter reached them via `repo.collection(name as never)` — the cast hid the gap at compile time, but at runtime
 * `tenantCollectionName` does `TENANT_COLLECTIONS.includes(coll)` and THREW "unknown tenant collection", so any real
 * per-org idle read/write 500'd. The fake-store unit specs (in-memory `IdleStore`) never hit this path, so they
 * missed it. This test wires the ACTUAL adapter over the ACTUAL OrgStore (only the raw `Db` is faked) — it FAILS
 * with "unknown tenant collection" on an un-whitelisted name, so the gap can never regress silently. Mirrors the
 * M8 mt-domains fix (the six domain collections added to the same whitelist).
 */

// A fake raw Db that ONLY records the collection name asked for (and lets us read it back) — the choke point
// (`tenantCollectionName`) runs BEFORE this, so an un-whitelisted name throws before we ever get here.
function fakeDb() {
  const asked: string[] = [];
  const db = { collection: (name: string) => { asked.push(name); return { __name: name } as never; } };
  return { provider: { tenantDbForOrgStore: () => db } as never, asked };
}

describe('mt-idle per-org store passes the org-store runtime whitelist (the M8-class gap guard)', () => {
  it('the three idle collections are whitelisted in TENANT_COLLECTIONS', () => {
    expect(TENANT_COLLECTIONS).toEqual(expect.arrayContaining(['idle_policy', 'idle_state', 'idle_signals']));
  });

  it('tenantCollectionName resolves each idle collection to the org-scoped namespace (no longer throws)', () => {
    expect(tenantCollectionName('oeng', 'idle_policy')).toBe('o_oeng_idle_policy');
    expect(tenantCollectionName('oeng', 'idle_state')).toBe('o_oeng_idle_state');
    expect(tenantCollectionName('oeng', 'idle_signals')).toBe('o_oeng_idle_signals');
  });

  it('the REAL makeIdleStore adapter reaches policy/state/signals through OrgStore for the bound org ONLY', () => {
    const { provider, asked } = fakeDb();
    const idle = makeIdleStore(new OrgStore(provider));
    const repo = idle.for('oeng');
    expect(repo.orgId).toBe('oeng');
    // Each accessor must pass the runtime whitelist and bind to o_oeng_* (pre-fix: throws "unknown tenant collection")
    repo.policy();
    repo.state();
    repo.signals();
    expect(asked).toEqual(['o_oeng_idle_policy', 'o_oeng_idle_state', 'o_oeng_idle_signals']);
  });

  it('a SECOND org reaches only ITS OWN idle namespaces (physical per-org isolation via the collection name)', () => {
    const { provider, asked } = fakeDb();
    const idle = makeIdleStore(new OrgStore(provider));
    idle.for('osales').state();
    idle.for('osales').signals();
    expect(asked).toEqual(['o_osales_idle_state', 'o_osales_idle_signals']);
    expect(asked.every((n) => n.startsWith('o_osales_'))).toBe(true); // never another org's namespace
  });

  it('for(null/undefined/empty) FAILS CLOSED — no idle data access without an active org id', () => {
    const { provider } = fakeDb();
    const idle = makeIdleStore(new OrgStore(provider));
    expect(() => idle.for(null)).toThrow(ForbiddenException);
    expect(() => idle.for(undefined)).toThrow(ForbiddenException);
    expect(() => idle.for('')).toThrow(ForbiddenException);
  });

  it('an unsafe org id can never inject a path-like idle namespace', () => {
    const { provider } = fakeDb();
    const idle = makeIdleStore(new OrgStore(provider));
    for (const bad of ['../other', 'a b', 'a.b', 'a/b']) {
      expect(() => idle.for(bad).state()).toThrow(/unsafe org id/i);
    }
  });

  it('provision() creates the idle_signals lookup index and declares NO unique _id index (M11 regression guard)', async () => {
    // record every (namespace, createIndex(keys, opts)) the real provision() issues — a fake Db, no Mongo needed.
    const created: Array<{ name: string; keys: Record<string, number>; opts?: { unique?: boolean } }> = [];
    const db = {
      collection: (name: string) => ({
        createIndex: async (keys: Record<string, number>, opts?: { unique?: boolean }) => { created.push({ name, keys, opts }); return 'ix'; },
        createIndexes: async (indexes: Array<{ key: Record<string, number>; unique?: boolean; name: string }>) => {
          for (const { key, ...opts } of indexes) created.push({ name, keys: key, opts });
          return indexes.map(index => index.name);
        },
        dropIndex: async () => { throw Object.assign(new Error('index not found'), { code: 27 }); }, // a fresh org has no old index — Mongo's IndexNotFound
      }),
    };
    await new OrgStore({ tenantDbForOrgStore: () => db } as never).provision('oeng');
    const signalsIdx = created.filter((c) => c.name === 'o_oeng_idle_signals');
    // the per-VM timeline lookup index is provisioned…
    expect(signalsIdx.some((c) => c.keys.vmId === 1 && c.keys.seq === -1)).toBe(true);
    // …and NOTHING in provision() declares a unique _id index on ANY collection (that broke startup reconcile — M11)
    expect(created.some((c) => c.keys._id !== undefined && c.opts?.unique)).toBe(false);
    // …nor a (silently-ignored) TTL on the numeric idle_signals.receivedAtMs
    expect(signalsIdx.some((c) => 'receivedAtMs' in c.keys)).toBe(false);
  });

  it('a read/write round-trips through the real adapter into the right namespace (in-memory Db)', async () => {
    // a slightly richer fake Db: a per-namespace map so a write then a read prove the SAME physical collection is used
    const stores = new Map<string, Map<string, IdleStateDoc>>();
    const db = {
      collection: (name: string) => {
        const m = stores.get(name) ?? new Map<string, IdleStateDoc>();
        stores.set(name, m);
        return {
          insertOne: async (doc: IdleStateDoc) => { m.set(doc._id, doc); return { insertedId: doc._id }; },
          findOne: async (q: { _id: string }) => m.get(q._id) ?? null,
        } as never;
      },
    };
    const idle = makeIdleStore(new OrgStore({ tenantDbForOrgStore: () => db } as never));
    const repo = idle.for('oeng');
    const doc = { _id: 'vm1', orgId: 'oeng', vmId: 'vm1' } as IdleStateDoc;
    await repo.state().insertOne(doc);
    // it landed in o_oeng_idle_state, not a different org / collection
    expect(stores.has('o_oeng_idle_state')).toBe(true);
    expect(await repo.state().findOne({ _id: 'vm1' })).toMatchObject({ _id: 'vm1', orgId: 'oeng' });
    // a different org sees nothing (separate physical namespace)
    expect(await idle.for('osales').state().findOne({ _id: 'vm1' })).toBeNull();
  });
});
