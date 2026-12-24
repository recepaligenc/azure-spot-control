import { AzureMetricsService } from './azure-metrics.service';

function svcWith(listResult: unknown | Error) {
  const svc = new AzureMetricsService();
  const client = {
    metrics: {
      list: jest.fn(async (resourceUri: string, opts: unknown) => {
        (svcWith as unknown as { lastArgs?: unknown }).lastArgs = { resourceUri, opts };
        if (listResult instanceof Error) throw listResult;
        return listResult;
      }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}
const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const RID = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm1';
const ts = (avgs: Array<number | undefined>) => ({ value: [{ timeseries: [{ data: avgs.map((a) => ({ timeStamp: new Date(), average: a })) }] }] });

describe('AzureMetricsService.getCpuIdle', () => {
  it('averages the samples + flags IDLE below the threshold; queries Percentage CPU / Average / PT1H', async () => {
    const { svc, client } = svcWith(ts([1, 2, 3])); // avg 2.0 < 5 → idle
    const r = await svc.getCpuIdle(account, RID, 24, 5);
    expect(r).toMatchObject({ avgCpuPct: 2, maxCpuPct: 3, idle: true, samples: 3, windowHours: 24, thresholdPct: 5 });
    const opts = client.metrics.list.mock.calls[0][1] as { metricnames: string; aggregation: string; interval: string };
    expect(opts).toMatchObject({ metricnames: 'Percentage CPU', aggregation: 'Average', interval: 'PT1H' });
  });

  it('NOT idle when the average is at/above the threshold', async () => {
    const { svc } = svcWith(ts([10, 20, 30])); // avg 20 ≥ 5
    expect((await svc.getCpuIdle(account, RID, 24, 5)).idle).toBe(false);
  });

  it('a deallocated VM (no samples) → avg null + NOT idle (never a false "idle" on a stopped box)', async () => {
    const { svc } = svcWith({ value: [] });
    expect(await svc.getCpuIdle(account, RID, 24, 5)).toMatchObject({ avgCpuPct: null, maxCpuPct: null, idle: false, samples: 0 });
  });

  it('ignores gap samples (undefined average) in the mean', async () => {
    const { svc } = svcWith(ts([4, undefined, 6])); // mean of 4 and 6 = 5 → not < 5 → not idle
    const r = await svc.getCpuIdle(account, RID, 24, 5);
    expect(r).toMatchObject({ avgCpuPct: 5, maxCpuPct: 6, samples: 2, idle: false }); // max ignores the gap too
  });

  it('PROPAGATES a read error (sanitized) — never a silent false "idle"', async () => {
    const { svc } = svcWith(new Error('Forbidden'));
    await expect(svc.getCpuIdle(account, RID, 24, 5)).rejects.toThrow(/read CPU metrics failed/i);
  });
});
