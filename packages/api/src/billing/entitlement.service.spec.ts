import { ForbiddenException, HttpException } from '@nestjs/common';
import { EntitlementService } from './entitlement.service';

function make(opts: { access: { entitlement: { maxServers: number; maxUsers: number }; canGrow: boolean }; members?: Array<{ userId: string }>; serversPerOrg?: number }) {
  const billing = { resolveAccess: jest.fn().mockResolvedValue(opts.access), billingRootId: jest.fn().mockResolvedValue('root') };
  const orgs = { subtreeIds: jest.fn().mockResolvedValue(['root', 'child']) };
  const mongo = { registryCollection: () => ({ find: () => ({ toArray: async () => opts.members ?? [] }) }) };
  const orgStore = { for: () => ({ collection: () => ({ countDocuments: async () => opts.serversPerOrg ?? 0 }) }) };
  return new EntitlementService(billing as never, orgs as never, mongo as never, orgStore as never);
}
const access = (maxUsers: number, maxServers = 99, canGrow = true) => ({ entitlement: { maxServers, maxUsers }, canGrow });

describe('EntitlementService', () => {
  it('countMembers dedupes a user who belongs to several sub-orgs', async () => {
    const svc = make({ access: access(10), members: [{ userId: 'a' }, { userId: 'b' }, { userId: 'a' }] });
    expect(await svc.countMembers('child')).toBe(2);
  });

  it('assertWithinLimit allows under the cap', async () => {
    const svc = make({ access: access(10) });
    await expect(svc.assertWithinLimit('root', 'users', 1)).resolves.toBeUndefined();
  });

  it('assertWithinLimit throws 402 with the upgrade target AT the cap', async () => {
    const svc = make({ access: access(2) });
    try {
      await svc.assertWithinLimit('root', 'users', 2); // 2 + 1 > cap 2
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(HttpException);
      expect((e as HttpException).getStatus()).toBe(402);
      expect((e as HttpException).getResponse()).toMatchObject({ code: 'PLAN_LIMIT', resource: 'users', limit: 2, current: 2, upgradeTo: 'standard' });
    }
  });

  it('blocks growth (403) when the subscription is read-only (past_due), even under the cap', async () => {
    const svc = make({ access: access(10, 99, false) });
    await expect(svc.assertWithinLimit('root', 'users', 1)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('countServers sums the subtree\'s per-org managed VM counts', async () => {
    const svc = make({ access: access(99), serversPerOrg: 3 }); // 2 orgs in subtree × 3 = 6
    expect(await svc.countServers('root')).toBe(6);
  });

  it('assertCanAddServer enforces the server cap against the counted subtree', async () => {
    const underCap = make({ access: { entitlement: { maxServers: 10, maxUsers: 99 }, canGrow: true }, serversPerOrg: 0 });
    await expect(underCap.assertCanAddServer('root')).resolves.toBeUndefined();
    const atCap = make({ access: { entitlement: { maxServers: 1, maxUsers: 99 }, canGrow: true }, serversPerOrg: 1 }); // 2×1=2 > 1
    await expect(atCap.assertCanAddServer('root')).rejects.toBeInstanceOf(HttpException);
  });
});

describe('EntitlementService.hasEverUsedService — durable usage contract', () => {
  const service = (usage: string) => {
    const admissions = { managedUsage: jest.fn().mockResolvedValue(usage) };
    return { admissions, svc: new EntitlementService({} as never, {} as never, {} as never, {} as never, admissions as never) };
  };
  it('managed evidence counts, while verified observation-only evidence does not', async () => {
    expect(await service('used').svc.hasEverUsedService('root')).toBe(true);
    expect(await service('unused').svc.hasEverUsedService('root')).toBe(false);
  });
  it.each(['unknown', 'pending'])('%s is a hold, never an unused refund', async (usage) => {
    await expect(service(usage).svc.hasEverUsedService('root')).rejects.toMatchObject({ status: 409 });
  });
  it('database failures propagate instead of making a workspace unused', async () => {
    const h = service('unused'); h.admissions.managedUsage.mockRejectedValue(new Error('mongo down'));
    await expect(h.svc.hasEverUsedService('root')).rejects.toThrow('mongo down');
  });
});
