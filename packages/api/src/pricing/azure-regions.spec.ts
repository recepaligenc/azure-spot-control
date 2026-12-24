import { mapLocations, staticFallbackRegions, AzureRegions } from './azure-regions';
import { trustedScopeFromContext } from '../org/trusted-org-scope';

describe('mapLocations (Azure locations REST → deployable RegionV1[], pure)', () => {
  it('keeps only Physical + Recommended regions, sorted by display name', () => {
    const items = [
      { name: 'westeurope', displayName: 'West Europe', metadata: { regionType: 'Physical', regionCategory: 'Recommended' } },
      { name: 'eastus', displayName: 'East US', metadata: { regionType: 'Physical', regionCategory: 'Recommended' } },
      { name: 'eastus2euap', displayName: 'East US 2 EUAP', metadata: { regionType: 'Physical', regionCategory: 'Other' } }, // not Recommended → dropped
      { name: 'logicaleast', displayName: 'Logical', metadata: { regionType: 'Logical', regionCategory: 'Recommended' } }, // not Physical → dropped
    ];
    expect(mapLocations(items)).toEqual([
      { name: 'eastus', displayName: 'East US', geographyGroup: null },
      { name: 'westeurope', displayName: 'West Europe', geographyGroup: null },
    ]);
  });

  it('drops records missing name or displayName', () => {
    const items = [
      { name: 'eastus', metadata: { regionType: 'Physical', regionCategory: 'Recommended' } }, // no displayName
      { displayName: 'X', metadata: { regionType: 'Physical', regionCategory: 'Recommended' } }, // no name
    ];
    expect(mapLocations(items)).toEqual([]);
  });

  it('preserves only explicit bounded Azure geography metadata; missing or malformed values stay unknown', () => {
    const values: unknown[] = [' US ', 'Europe', undefined, null, ['US'], { name: 'US' }, '', 'x'.repeat(81), 'US\nEurope'];
    const rows = values.map((value, i) => ({ name: `r${i}`, displayName: `Region ${i}`, metadata: { regionType: 'Physical', regionCategory: 'Recommended', geographyGroup: value } }));
    expect(mapLocations(rows).map((r) => r.geographyGroup)).toEqual(['US', 'Europe', null, null, null, null, null, null, null]);
  });
});

describe('AzureRegions.listRegions (malformed-response guard, codex M17 #1)', () => {
  const svc = () => new AzureRegions(
    { getManagementToken: jest.fn().mockResolvedValue('tok') } as never,
    { toAccountRef: jest.fn().mockResolvedValue({ subscriptionId: 'sub-1' }) } as never,
  );
  const account = { subscriptionId: 'sub-1' } as never;
  afterEach(() => { (global as { fetch?: unknown }).fetch = undefined; });

  it('throws when the response body.value is not an array (never silently → empty list)', async () => {
    (global as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ value: 'not-an-array' }) });
    await expect(svc().listRegions({ scope: trustedScopeFromContext({ orgId: 'o', userId: 'u1', role: 'org-admin' }), account })).rejects.toThrow(/malformed/i);
  });

  it('maps a well-formed response', async () => {
    (global as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ value: [{ name: 'eastus', displayName: 'East US', metadata: { regionType: 'Physical', regionCategory: 'Recommended' } }] }) });
    expect(await svc().listRegions({ scope: trustedScopeFromContext({ orgId: 'o', userId: 'u1', role: 'org-admin' }), account })).toEqual([{ name: 'eastus', displayName: 'East US', geographyGroup: null }]);
  });
});

describe('staticFallbackRegions', () => {
  it('returns the built-in subset with friendly labels', () => {
    const regions = staticFallbackRegions();
    expect(regions.length).toBeGreaterThan(0);
    expect(regions.find((r) => r.name === 'eastus')).toMatchObject({ name: 'eastus', displayName: expect.any(String) });
    expect(regions.every((r) => r.name && r.displayName)).toBe(true);
    expect(regions.every((r) => r.geographyGroup === null)).toBe(true);
  });
});
