import { OrgStore } from '../org-store';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAuditService } from './mt-audit.service';
import type { OrgContext } from '../org.service';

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
          deleteOne: async () => ({ deletedCount: 0 }),
        };
      },
    }),
  };
  return new MtAuditService(new MongoAuditRepo(new OrgStore(provider as never)));
}
const ctx = (orgId: string): OrgContext => ({ userId: 'u', orgId, role: 'org-admin', subtreeIds: [orgId] });

describe('MtAuditService — org-scoped audit', () => {
  it('append + list are isolated per org (org A never sees org B\'s audit rows)', async () => {
    const svc = fakeStore();
    await svc.append(ctx('oA'), { actorUserId: 'uA', action: 'account-add' });
    await svc.append(ctx('oB'), { actorUserId: 'uB', action: 'vm-start' });
    expect((await svc.list(ctx('oA'))).map((r) => r.action)).toEqual(['account-add']);
    expect((await svc.list(ctx('oB'))).map((r) => r.action)).toEqual(['vm-start']);
  });

  it('the view carries the actor USER ID (not a username) + no extra fields', async () => {
    const svc = fakeStore();
    await svc.append(ctx('oA'), { actorUserId: 'uA', action: 'set-project', detail: 'x→y' });
    const row = (await svc.list(ctx('oA')))[0];
    expect(row).toMatchObject({ actorUserId: 'uA', action: 'set-project', detail: 'x→y' });
    expect(row).not.toHaveProperty('orgId'); // the view omits the internal org stamp
  });
});
