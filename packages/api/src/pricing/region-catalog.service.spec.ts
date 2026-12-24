import { NotFoundException } from '@nestjs/common';
import { RegionCatalogService } from './region-catalog.service';
import type { OrgContext } from '../org/org.service';

const ctx = { userId: 'u1', orgId: 'o1', role: 'org-admin' } as OrgContext;
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const liveRegions = [{ name: 'eastus', displayName: 'East US' }, { name: 'westeurope', displayName: 'West Europe' }];

function make(over: { cacheDoc?: unknown; regions?: unknown; account?: unknown } = {}) {
  const coll = { findOne: jest.fn().mockResolvedValue(over.cacheDoc ?? null), updateOne: jest.fn().mockResolvedValue({}) };
  const mongo = { registryCollection: jest.fn(() => coll) };
  const accounts = { get: jest.fn().mockResolvedValue('account' in over ? over.account : { _id: 'acc1', subscriptionId: 'sub-1' }) };
  const regions = { listRegions: jest.fn().mockResolvedValue(liveRegions), ...(over.regions ?? {}) as object };
  const svc = new RegionCatalogService(mongo as never, accounts as never, regions as never);
  jest.spyOn(svc as unknown as { nowMs: () => number }, 'nowMs').mockReturnValue(NOW);
  return { svc, coll, regions };
}

describe('RegionCatalogService (M17 — live + 1-day cache + fallback)', () => {
  it('404 when the account is not in the caller org', async () => {
    const { svc } = make({ account: null });
    await expect(svc.list(ctx, 'nope')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('serves a FRESH (< 1 day) cache without hitting Azure', async () => {
    const { svc, regions } = make({ cacheDoc: { _id: 'sub-1', regions: liveRegions, fetchedAt: new Date(NOW - DAY / 2).toISOString() } });
    const out = await svc.list(ctx, 'acc1');
    expect(out.source).toBe('cache');
    expect((regions as { listRegions: jest.Mock }).listRegions).not.toHaveBeenCalled();
  });

  it('a STALE cache refreshes from Azure + stores (source azure-live)', async () => {
    const { svc, coll } = make({ cacheDoc: { _id: 'sub-1', regions: [], fetchedAt: new Date(NOW - 2 * DAY).toISOString() } });
    const out = await svc.list(ctx, 'acc1');
    expect(out.source).toBe('azure-live');
    expect(out.regions).toEqual(liveRegions);
    expect(coll.updateOne).toHaveBeenCalled();
  });

  it('live FAILS but a (stale) cache exists → serve the stale cache with an honest note', async () => {
    const { svc } = make({
      cacheDoc: { _id: 'sub-1', regions: liveRegions, fetchedAt: new Date(NOW - 2 * DAY).toISOString() },
      regions: { listRegions: jest.fn().mockRejectedValue(new Error('no network')) },
    });
    const out = await svc.list(ctx, 'acc1');
    expect(out.source).toBe('cache');
    expect(out.note).toMatch(/temporarily unreachable/i);
  });

  it('an EMPTY live list is treated as unavailable → static fallback, NOT cached as live (codex M17 #1)', async () => {
    const { svc, coll } = make({ regions: { listRegions: jest.fn().mockResolvedValue([]) } });
    const out = await svc.list(ctx, 'acc1');
    expect(out.source).toBe('static-fallback');
    expect(coll.updateOne).not.toHaveBeenCalled();
  });

  it('a cache-WRITE failure still serves the fresh live result as azure-live (codex M17 #2)', async () => {
    const { svc, coll } = make({});
    coll.updateOne.mockRejectedValue(new Error('mongo write down'));
    const out = await svc.list(ctx, 'acc1');
    expect(out.source).toBe('azure-live');
    expect(out.regions).toEqual(liveRegions);
  });

  it('an EMPTY/corrupt cache doc is NOT served — refetches live; stale-empty + live-fail → static, never the empty cache (codex M17 r2)', async () => {
    // a FRESH but empty cache doc must be ignored → live refetch
    const fresh = make({ cacheDoc: { _id: 'sub-1', regions: [], fetchedAt: new Date(NOW - DAY / 2).toISOString() } });
    expect((await fresh.svc.list(ctx, 'acc1')).source).toBe('azure-live');
    // a STALE empty cache + live failure must fall to STATIC, never re-serve the empty cache
    const stale = make({ cacheDoc: { _id: 'sub-1', regions: [], fetchedAt: new Date(NOW - 2 * DAY).toISOString() }, regions: { listRegions: jest.fn().mockRejectedValue(new Error('down')) } });
    expect((await stale.svc.list(ctx, 'acc1')).source).toBe('static-fallback');
  });

  it('live FAILS and NO cache → static fallback subset, labelled', async () => {
    const { svc } = make({ regions: { listRegions: jest.fn().mockRejectedValue(new Error('no creds')) } });
    const out = await svc.list(ctx, 'acc1');
    expect(out.source).toBe('static-fallback');
    expect(out.note).toMatch(/built-in subset/i);
    expect(out.regions.some((r) => r.name === 'eastus')).toBe(true);
  });

  it('retains explicit geography through live storage and cache without inventing it for legacy entries', async () => {
    const enriched = [{ name: 'eastus', displayName: 'East US', geographyGroup: 'US' }];
    const live = make({ regions: { listRegions: jest.fn().mockResolvedValue(enriched) } });
    expect((await live.svc.list(ctx, 'acc1')).regions).toEqual(enriched);
    expect(live.coll.updateOne).toHaveBeenCalledWith({ _id: 'sub-1' }, { $set: { regions: enriched, fetchedAt: new Date(NOW).toISOString() } }, { upsert: true });
    const cached = make({ cacheDoc: { _id: 'sub-1', regions: enriched, fetchedAt: new Date(NOW).toISOString() } });
    expect((await cached.svc.list(ctx, 'acc1')).regions[0].geographyGroup).toBe('US');
    const legacy = make({ cacheDoc: { _id: 'sub-1', regions: liveRegions, fetchedAt: new Date(NOW).toISOString() } });
    expect((await legacy.svc.list(ctx, 'acc1')).regions[0].geographyGroup).toBeUndefined();
    expect(legacy.regions.listRegions).not.toHaveBeenCalled();
  });
});
