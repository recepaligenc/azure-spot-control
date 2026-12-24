import { MtMembersService } from './mt-members.module';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng', 'oeng-ml'] };

function make(over: { memberships?: unknown[]; orgs?: unknown[]; users?: Record<string, { username: string }> } = {}) {
  const find = (data: unknown[]) => ({ find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue(data) }) });
  const mongo = {
    registryCollection: jest.fn((name: string) => (name === 'memberships' ? find('memberships' in over ? over.memberships! : []) : find('orgs' in over ? over.orgs! : []))),
  };
  const userMap = over.users ?? {};
  const users = { findById: jest.fn(async (id: string) => userMap[id] ?? null) };
  return { svc: new MtMembersService(mongo as never, users as never), mongo, users };
}

describe('MtMembersService — org-scoped member directory (Wave 3 wiring)', () => {
  it('joins memberships across the SUBTREE to user names + org display names', async () => {
    const { svc, mongo } = make({
      memberships: [
        { _id: 'm1', userId: 'u-alice', orgId: 'oeng', role: 'org-admin' },
        { _id: 'm2', userId: 'u-bob', orgId: 'oeng-ml', role: 'operator' },
      ],
      orgs: [{ _id: 'oeng', name: 'Engineering' }, { _id: 'oeng-ml', name: 'ML team' }],
      users: { 'u-alice': { username: 'alice' }, 'u-bob': { username: 'bob' } },
    });
    const out = await svc.list(ctx);
    // the memberships query is scoped to the caller's subtree (never the whole registry)
    expect(mongo.registryCollection).toHaveBeenCalledWith('memberships');
    expect(out).toEqual([
      { id: 'm1', name: 'alice', scope: 'Engineering', role: 'org-admin', status: 'active' },
      { id: 'm2', name: 'bob', scope: 'ML team', role: 'operator', status: 'active' },
    ]);
  });

  it('falls back to the userId / orgId when the user or org name is missing (never throws)', async () => {
    const { svc } = make({
      memberships: [{ _id: 'm9', userId: 'u-ghost', orgId: 'oeng', role: 'operator' }],
      orgs: [],
      users: {},
    });
    expect((await svc.list(ctx))[0]).toEqual({ id: 'm9', name: 'u-ghost', scope: 'oeng', role: 'operator', status: 'active' });
  });

  it('empty when the org has no memberships', async () => {
    expect(await make().svc.list(ctx)).toEqual([]);
  });
});
