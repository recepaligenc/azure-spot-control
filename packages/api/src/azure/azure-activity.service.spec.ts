import { AzureActivityService } from './azure-activity.service';

async function* gen(items: unknown[]) {
  for (const i of items) yield i;
}
function svcWith(items: unknown[] | Error) {
  const svc = new AzureActivityService();
  const client = {
    activityLogs: {
      list: jest.fn((filter: string) => {
        if (items instanceof Error) throw items;
        (svcWith as unknown as { lastFilter?: string }).lastFilter = filter;
        return gen(items);
      }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const RID = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm1';

describe('AzureActivityService.getRecentActivity', () => {
  it('maps EventData (operation/caller/status/time), newest-first, and filters by time + resourceUri', async () => {
    const { svc, client } = svcWith([
      { operationName: { localizedValue: 'Start Virtual Machine' }, caller: 'ali@x', status: { localizedValue: 'Succeeded' }, eventTimestamp: new Date('2026-06-24T09:00:00Z') },
      { operationName: { value: 'Microsoft.Compute/.../write' }, caller: 'sp-1', status: { value: 'Failed' }, eventTimestamp: new Date('2026-06-24T10:00:00Z') },
    ]);
    const out = await svc.getRecentActivity(account, RID, 7);
    expect(out[0]).toMatchObject({ caller: 'sp-1', status: 'Failed' }); // newest first
    expect(out[1]).toMatchObject({ operation: 'Start Virtual Machine', caller: 'ali@x', status: 'Succeeded' });
    const filter = client.activityLogs.list.mock.calls[0][0] as string;
    expect(filter).toContain(`resourceUri eq '${RID}'`);
    expect(filter).toMatch(/eventTimestamp ge '/);
  });

  it('caps the payload at 50 events', async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ operationName: { value: `op${i}` }, eventTimestamp: new Date(2026, 0, 1, 0, i) }));
    const { svc } = svcWith(many);
    expect((await svc.getRecentActivity(account, RID, 7)).length).toBe(50);
  });

  it('tolerates missing fields (null caller/status, "unknown" operation)', async () => {
    const { svc } = svcWith([{ eventTimestamp: new Date('2026-06-24T00:00:00Z') }]);
    expect(await svc.getRecentActivity(account, RID, 7)).toEqual([{ operation: 'unknown', caller: null, status: null, at: '2026-06-24T00:00:00.000Z' }]);
  });

  it('PROPAGATES a read error (sanitized) — never silently returns []', async () => {
    const { svc } = svcWith(new Error('Forbidden: needs Monitoring Reader'));
    await expect(svc.getRecentActivity(account, RID, 7)).rejects.toThrow(/read activity log failed/i);
  });
});
