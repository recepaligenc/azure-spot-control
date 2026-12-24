import { AzureLockService } from './azure-lock.service';

// Unit-tests the effective-lock read by injecting a fake ManagementLockClient via the private clientFor seam.
async function* gen(items: Array<{ name?: string; level?: string }>) {
  for (const i of items) yield i;
}
function svcWith(items: Array<{ name?: string; level?: string }> | Error) {
  const svc = new AzureLockService();
  const client = {
    managementLocks: {
      listByScope: jest.fn(() => {
        if (items instanceof Error) throw items;
        return gen(items);
      }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const RID = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm1';

describe('AzureLockService.getEffectiveLock', () => {
  it('returns none when there are no locks', async () => {
    const { svc, client } = svcWith([]);
    expect(await svc.getEffectiveLock(account, RID)).toEqual({ level: 'none', names: [] });
    expect(client.managementLocks.listByScope).toHaveBeenCalledWith(RID, { filter: 'atScope()' }); // incl. inherited
  });

  it('maps CanNotDelete → cannot-delete (with the lock names)', async () => {
    const { svc } = svcWith([{ name: 'rg-protect', level: 'CanNotDelete' }]);
    expect(await svc.getEffectiveLock(account, RID)).toEqual({ level: 'cannot-delete', names: ['rg-protect'] });
  });

  it('ReadOnly is the STRONGEST (wins over a CanNotDelete on the same resource)', async () => {
    const { svc } = svcWith([{ name: 'a', level: 'CanNotDelete' }, { name: 'b', level: 'ReadOnly' }]);
    const r = await svc.getEffectiveLock(account, RID);
    expect(r.level).toBe('read-only');
    expect(r.names).toEqual(['a', 'b']);
  });

  it('PROPAGATES a read error — a lock-read failure must NEVER look like "unlocked" (safety)', async () => {
    const { svc } = svcWith(new Error('Forbidden'));
    await expect(svc.getEffectiveLock(account, RID)).rejects.toThrow(/read resource locks failed/i);
  });
});
