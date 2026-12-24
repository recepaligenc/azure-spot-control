import { AzureQuotaService } from './azure-quota.service';

const account = { id: 'a1', subscriptionId: 's1', tenantId: 't', source: 'cli' } as never;

function svcWith(token: string | Error, fetchImpl: typeof fetch | Error) {
  const compute = { getManagementToken: jest.fn(token instanceof Error ? () => Promise.reject(token) : async () => token) };
  const svc = new AzureQuotaService(compute as never);
  global.fetch = (fetchImpl instanceof Error ? jest.fn(() => Promise.reject(fetchImpl)) : fetchImpl) as never;
  return { svc };
}
const res = (status: number, body: unknown): Response => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

describe('AzureQuotaService.requestSpotVcpuIncrease (REST, degrades — never fakes a submission)', () => {
  const saved = global.fetch;
  afterAll(() => { global.fetch = saved; });

  it('submits + returns the request id on a 2xx', async () => {
    const { svc } = svcWith('tok', (async () => res(200, { id: '/quotaRequests/abc' })) as never);
    expect(await svc.requestSpotVcpuIncrease(account, 'eastus', 'standardSpotvCPUs', 16)).toEqual({ status: 'submitted', requestId: '/quotaRequests/abc' });
  });

  it('token failure → unavailable (degrade, not throw)', async () => {
    const { svc } = svcWith(new Error('az login required'), (async () => res(200, {})) as never);
    expect((await svc.requestSpotVcpuIncrease(account, 'eastus', 'k', 16)).status).toBe('unavailable');
  });

  it('HTTP 403 → forbidden', async () => {
    const { svc } = svcWith('tok', (async () => res(403, {})) as never);
    expect((await svc.requestSpotVcpuIncrease(account, 'eastus', 'k', 16)).status).toBe('forbidden');
  });

  it('a fetch/network error → unavailable (preview/region may not support it)', async () => {
    const { svc } = svcWith('tok', new Error('ENOTFOUND'));
    expect((await svc.requestSpotVcpuIncrease(account, 'eastus', 'k', 16)).status).toBe('unavailable');
  });
});
