import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from './audit.repo';
import { MongoBudgetRepo } from './budget.repo';
import { MongoCostRepo } from './cost.repo';

// fake store with find/findOne/insertOne/updateOne(upsert), keyed by collection name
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
          find: (q: Record<string, unknown> = {}) => ({ toArray: async () => store[name].filter((d) => Object.entries(q).every(([k, v]) => d[k] === v)) }),
          findOne: async (q: Record<string, unknown>) => store[name].find((d) => Object.entries(q).every(([k, v]) => d[k] === v)) ?? null,
          insertOne: async (doc: Record<string, unknown>) => { store[name].push(doc); return { insertedId: doc._id }; },
          updateOne: async (q: { _id: string }, upd: { $set: Record<string, unknown> }) => { const f = store[name].find((d) => d._id === q._id); if (f) Object.assign(f, upd.$set); else store[name].push({ ...upd.$set }); return { upsertedCount: f ? 0 : 1 }; },
        };
      },
    }),
  };
  return { orgStore: new OrgStore(provider as never), store };
}
const ctx = (orgId: string): OrgContext => ({ userId: 'u', orgId, role: 'org-admin', subtreeIds: [orgId] });

describe('Per-org scoped repos (audit/budget/cost) — isolation via OrgStore', () => {
  it('audit append is org-scoped (actorUserId, not username) and isolated', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoAuditRepo(orgStore);
    await repo.append(ctx('oeng'), { actorUserId: 'u1', action: 'account-add' });
    expect(Object.keys(store).every((k) => k.startsWith('o_oeng_'))).toBe(true); // only the caller org's namespaces
    expect(store).toHaveProperty('o_oeng_audit');
    expect((await repo.list(ctx('oeng')))[0]).toMatchObject({ actorUserId: 'u1', action: 'account-add', orgId: 'oeng' });
    expect(await repo.list(ctx('osales'))).toEqual([]); // a different org sees nothing
  });

  it('TRIPWIRE: a misfiled doc (foreign orgId in the caller\'s physical collection) is rejected LOUD, never returned (§5.2 defense-in-depth)', async () => {
    const { orgStore, store } = fakeStore();
    const repo = new MongoAuditRepo(orgStore);
    await repo.append(ctx('oeng'), { actorUserId: 'u1', action: 'account-add' }); // provisions o_oeng_audit
    // simulate a migration/import/restore bug: a doc carrying orgId 'osales' lands in oeng's OWN collection.
    // A credential-bearing consumer would build an org-scoped Vault path from doc.orgId → this MUST never surface.
    store['o_oeng_audit'].push({ _id: 'evil', orgId: 'osales', actorUserId: 'x', action: 'x', at: new Date() });
    await expect(repo.list(ctx('oeng'))).rejects.toThrow(/org-isolation invariant/i);
  });

  it('budget set/upsert is keyed by scope WITHIN the org (no cross-org constraint)', async () => {
    const { orgStore } = fakeStore();
    const repo = new MongoBudgetRepo(orgStore);
    await repo.set(ctx('oeng'), 'all', { target: 100, thresholdPct: 80, currency: 'USD' });
    await repo.set(ctx('oeng'), 'all', { target: 200, thresholdPct: 80, currency: 'USD' }); // upsert
    expect(await repo.list(ctx('oeng'))).toHaveLength(1); // one doc per scope
    expect((await repo.get(ctx('oeng'), 'all'))?.target).toBe(200);
    // a DIFFERENT org may use the same scope id with no collision
    await repo.set(ctx('osales'), 'all', { target: 50, thresholdPct: 80, currency: 'USD' });
    expect((await repo.get(ctx('osales'), 'all'))?.target).toBe(50);
    expect((await repo.get(ctx('oeng'), 'all'))?.target).toBe(200);
  });

  it('cost snapshots are org-scoped and filterable by month', async () => {
    const { orgStore } = fakeStore();
    const repo = new MongoCostRepo(orgStore);
    await repo.record(ctx('oeng'), { azureId: '/x/a', scope: 'vm', monthKey: '2026-06', liveEstimate: 12, billedActual: null, currency: 'USD' });
    await repo.record(ctx('oeng'), { azureId: '/x/b', scope: 'vm', monthKey: '2026-05', liveEstimate: 9, billedActual: null, currency: 'USD' });
    expect(await repo.forMonth(ctx('oeng'), '2026-06')).toHaveLength(1);
    expect(await repo.forMonth(ctx('osales'), '2026-06')).toEqual([]); // isolated
  });
});
