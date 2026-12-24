import { AzurePlacementService, readRegion, PLACEMENT_MAX_REGIONS } from './azure-placement.service';

const account = { id: 'a1', subscriptionId: 's1', tenantId: 't', source: 'cli' } as never;

function svcWith(token: string | Error, fetchImpl: typeof fetch | Error) {
  const compute = { getManagementToken: jest.fn(token instanceof Error ? () => Promise.reject(token) : async () => token) };
  const svc = new AzurePlacementService(compute as never);
  if (fetchImpl instanceof Error) global.fetch = jest.fn(() => Promise.reject(fetchImpl)) as never;
  else global.fetch = fetchImpl as never;
  return { svc, compute };
}

function res(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

/**
 * Against Microsoft's PUBLISHED contract (Spot Placement Score, api 2025-06-05) — the fixtures are the documented
 * response shape, not the shape this code once assumed. The first version of this file mocked a numeric `score` and a
 * `…/locations/spot/placementScores/generate` path, so it agreed with code that could never succeed live (same-model
 * falsification S2, 2026-09-22).
 */
describe('AzurePlacementService.getSpotPlacementScores — the documented contract, degrades and never fakes', () => {
  const saved = global.fetch;
  afterAll(() => { global.fetch = saved; });

  it('calls the documented path and version, with the regions in the body', async () => {
    const fetchMock = jest.fn(async () => res(200, { placementScores: [{ region: 'eastus', sku: 'sz', score: 'High', isQuotaAvailable: true }] }));
    const { svc } = svcWith('tok', fetchMock as never);
    await svc.getSpotPlacementScores(account, 'sz', ['eastus', 'westus2']);
    const [url, init] = (fetchMock.mock.calls[0] as unknown) as [string, RequestInit];
    expect(url).toBe('https://management.azure.com/subscriptions/s1/providers/Microsoft.Compute/locations/eastus/placementScores/spot/generate?api-version=2025-06-05');
    expect(JSON.parse(String(init.body))).toEqual({ desiredLocations: ['eastus', 'westus2'], desiredSizes: [{ sku: 'sz' }], desiredCount: 1, availabilityZones: false });
  });

  it('reads Azure\'s WORDS — High / Medium / Low — and a region Azure did not score is unknown, never low', async () => {
    const { svc } = svcWith('tok', (async () => res(200, { placementScores: [
      { region: 'eastus', score: 'High', isQuotaAvailable: true },
      { region: 'westus2', score: 'DataNotFoundOrStale', isQuotaAvailable: true },
      { region: 'northeurope', score: 'Low', isQuotaAvailable: false },
    ] })) as never);
    const out = await svc.getSpotPlacementScores(account, 'sz', ['eastus', 'westus2', 'northeurope', 'uksouth']);
    expect(out.reason).toBe('ok');
    expect(out.raw).toEqual([
      { region: 'eastus', level: 'high', restricted: false, quotaAvailable: true },
      { region: 'westus2', level: null, restricted: false, quotaAvailable: true },
      { region: 'northeurope', level: 'low', restricted: false, quotaAvailable: false },
      { region: 'uksouth', level: null, restricted: false, quotaAvailable: null }, // not in the answer → unknown, not a crash
    ]);
  });

  it('a size the region does not offer is RESTRICTED — its own state, not a low score', () => {
    expect(readRegion('eastus', [{ region: 'eastus', score: 'RestrictedSkuNotAvailable' }])).toEqual({ region: 'eastus', level: null, restricted: true, quotaAvailable: null });
    // a word nobody recognises is unknown, never guessed
    expect(readRegion('eastus', [{ region: 'eastus', score: 'Excellent' }])).toMatchObject({ level: null, restricted: false });
    // zonal answers: the best zone speaks for the region
    expect(readRegion('eastus', [{ score: 'Low' }, { score: 'High' }, { score: 'Medium' }]).level).toBe('high');
  });

  it('an answer with nothing usable about ANY region is not a success', async () => {
    const { svc } = svcWith('tok', (async () => res(200, { placementScores: [{ region: 'eastus', score: 'DataNotFoundOrStale' }] })) as never);
    expect(await svc.getSpotPlacementScores(account, 'sz', ['eastus'])).toMatchObject({ reason: 'unavailable', raw: [] });
  });

  it('asks about at most eight regions — Azure\'s limit — and caches an answer for 15 minutes (it counts against read quota)', async () => {
    const fetchMock = jest.fn(async () => res(200, { placementScores: [{ region: 'r0', score: 'High' }] }));
    const { svc } = svcWith('tok', fetchMock as never);
    const ten = Array.from({ length: 10 }, (_, i) => `r${i}`);
    await svc.getSpotPlacementScores(account, 'sz', ten, 0);
    expect(JSON.parse(String(((fetchMock.mock.calls[0] as unknown) as [string, RequestInit])[1].body)).desiredLocations).toHaveLength(PLACEMENT_MAX_REGIONS);
    await svc.getSpotPlacementScores(account, 'sz', ten, 14 * 60_000); // same question, inside 15 minutes → cached
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await svc.getSpotPlacementScores(account, 'sz', ten, 16 * 60_000); // stale → asked again
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('the cache never holds more than 200 answers — the oldest goes first (the u6 accumulator gate relies on it)', async () => {
    const fetchMock = jest.fn(async () => res(200, { placementScores: [{ region: 'eastus', score: 'High' }] }));
    const { svc } = svcWith('tok', fetchMock as never);
    for (let i = 0; i < 250; i++) await svc.getSpotPlacementScores(account, `size-${i}`, ['eastus'], 0);
    expect((svc as unknown as { cache: Map<string, unknown> }).cache.size).toBe(200);
    fetchMock.mockClear();
    await svc.getSpotPlacementScores(account, 'size-249', ['eastus'], 0); // the newest is still cached
    expect(fetchMock).not.toHaveBeenCalled();
    await svc.getSpotPlacementScores(account, 'size-0', ['eastus'], 0); // the oldest was evicted — asked again
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a cached answer keeps the time AZURE gave it — never restamped as fresh (DA8)', async () => {
    const fetchMock = jest.fn(async () => res(200, { placementScores: [{ region: 'eastus', score: 'High' }] }));
    const { svc } = svcWith('tok', fetchMock as never);
    expect((await svc.getSpotPlacementScores(account, 'sz-t', ['eastus'], 1_000)).answeredAt).toBe(1_000);
    expect((await svc.getSpotPlacementScores(account, 'sz-t', ['eastus'], 600_000)).answeredAt).toBe(1_000); // cached
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('F5: a cached answer comes back in THIS request\'s order, so a tie cannot go to an earlier asker\'s region', async () => {
    const fetchMock = jest.fn(async () => res(200, { placementScores: [{ region: 'eastus', score: 'High' }, { region: 'westeurope', score: 'High' }] }));
    const { svc } = svcWith('tok', fetchMock as never);
    await svc.getSpotPlacementScores(account, 'sz-o', ['eastus', 'westeurope'], 0);
    const second = await svc.getSpotPlacementScores(account, 'sz-o', ['westeurope', 'eastus'], 60_000); // cached
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.raw.map((r) => r.region)).toEqual(['westeurope', 'eastus']);
  });

  it('F5: another principal on the same subscription is not served this principal\'s cached answer', async () => {
    const fetchMock = jest.fn(async () => res(200, { placementScores: [{ region: 'eastus', score: 'High' }] }));
    const { svc } = svcWith('tok', fetchMock as never);
    await svc.getSpotPlacementScores({ ...(account as object), spClientId: 'app-with-role' } as never, 'sz-p', ['eastus'], 0);
    await svc.getSpotPlacementScores({ ...(account as object), spClientId: 'app-without-role' } as never, 'sz-p', ['eastus'], 1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2); // asked again, as that principal — Azure decides whether it may know
  });

  it('token failure → reason unavailable, no scores (degrade, not throw)', async () => {
    const { svc } = svcWith(new Error('no credential'), (async () => res(200, {})) as never);
    expect(await svc.getSpotPlacementScores(account, 'sz', ['eastus'])).toMatchObject({ reason: 'unavailable', raw: [] });
  });

  it('HTTP 403 → reason forbidden; 429 (Azure\'s documented rate limit) and other errors → unavailable, never cached', async () => {
    expect((await svcWith('tok', (async () => res(403, {})) as never).svc.getSpotPlacementScores(account, 'sz', ['eastus'])).reason).toBe('forbidden');
    const limited = jest.fn(async () => res(429, {}));
    const { svc } = svcWith('tok', limited as never);
    expect((await svc.getSpotPlacementScores(account, 'sz', ['eastus'], 0)).reason).toBe('unavailable');
    await svc.getSpotPlacementScores(account, 'sz', ['eastus'], 1000);
    expect(limited).toHaveBeenCalledTimes(2); // a failure is not remembered as an answer
  });

  it('a network error or an unrecognised body degrades to unavailable', async () => {
    expect((await svcWith('tok', new Error('ENOTFOUND')).svc.getSpotPlacementScores(account, 'sz', ['eastus'])).reason).toBe('unavailable');
    expect((await svcWith('tok', (async () => res(200, { something: 'else' })) as never).svc.getSpotPlacementScores(account, 'sz', ['eastus'])).reason).toBe('unavailable');
  });
});
