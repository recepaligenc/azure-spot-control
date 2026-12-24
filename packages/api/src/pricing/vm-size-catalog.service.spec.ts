import { NotFoundException } from '@nestjs/common';
import { VmSizeCatalogService } from './vm-size-catalog.service';
import type { OrgContext } from '../org/org.service';

const ctx = { userId: 'u1', orgId: 'o1', role: 'org-admin' } as OrgContext;
const NOW = 1_800_000_000_000; // fixed clock
const DAY = 24 * 60 * 60 * 1000;
const liveSizes = [{ name: 'Standard_D2as_v5', category: 'general-purpose' as const, vCpus: 2, ramGiB: 8, gpus: 0, maxDataDisks: 4, spotCapable: true, restricted: false }];

function make(over: { cacheDoc?: unknown; inventory?: unknown; account?: unknown } = {}) {
  const coll = { findOne: jest.fn().mockResolvedValue(over.cacheDoc ?? null), updateOne: jest.fn().mockResolvedValue({}) };
  const mongo = { registryCollection: jest.fn(() => coll) };
  const accounts = { get: jest.fn().mockResolvedValue('account' in over ? over.account : { _id: 'acc1', subscriptionId: 'sub-1' }) };
  const inventory = { listVmSizes: jest.fn().mockResolvedValue(liveSizes), ...(over.inventory ?? {}) as object };
  const svc = new VmSizeCatalogService(mongo as never, accounts as never, inventory as never);
  jest.spyOn(svc as unknown as { nowMs: () => number }, 'nowMs').mockReturnValue(NOW);
  return { svc, coll, mongo, accounts, inventory };
}

describe('VmSizeCatalogService (M16 — live + 1-day cache + fallback)', () => {
  it('404 when the account is not in the caller org', async () => {
    const { svc } = make({ account: null });
    await expect(svc.catalog(ctx, 'nope', 'eastus')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('serves a FRESH (< 1 day) cache without hitting Azure', async () => {
    const { svc, inventory } = make({ cacheDoc: { _id: 'sub-1:eastus', sizes: liveSizes, fetchedAt: new Date(NOW - DAY / 2).toISOString() } });
    const out = await svc.catalog(ctx, 'acc1', 'eastus');
    expect(out.source).toBe('cache');
    expect(out.sizes).toEqual(liveSizes);
    expect((inventory as { listVmSizes: jest.Mock }).listVmSizes).not.toHaveBeenCalled();
  });

  it('a STALE cache triggers a live refresh + store (source azure-live)', async () => {
    const { svc, coll, inventory } = make({ cacheDoc: { _id: 'sub-1:eastus', sizes: [], fetchedAt: new Date(NOW - 2 * DAY).toISOString() } });
    const out = await svc.catalog(ctx, 'acc1', 'eastus');
    expect((inventory as { listVmSizes: jest.Mock }).listVmSizes).toHaveBeenCalledTimes(1);
    expect(out.source).toBe('azure-live');
    expect(out.sizes).toEqual(liveSizes);
    expect(coll.updateOne).toHaveBeenCalledWith({ _id: 'sub-1:eastus' }, expect.objectContaining({ $set: expect.objectContaining({ sizes: liveSizes }) }), { upsert: true });
  });

  it('no cache → live fetch + store', async () => {
    const { svc, coll } = make();
    const out = await svc.catalog(ctx, 'acc1', 'eastus');
    expect(out.source).toBe('azure-live');
    expect(coll.updateOne).toHaveBeenCalled();
  });

  it('live FAILS but a (stale) cache exists → serve the stale cache with an honest note', async () => {
    const { svc } = make({
      cacheDoc: { _id: 'sub-1:eastus', sizes: liveSizes, fetchedAt: new Date(NOW - 2 * DAY).toISOString() },
      inventory: { listVmSizes: jest.fn().mockRejectedValue(new Error('no network')) },
    });
    const out = await svc.catalog(ctx, 'acc1', 'eastus');
    expect(out.source).toBe('cache');
    expect(out.note).toMatch(/temporarily unreachable/i);
    expect(out.sizes).toEqual(liveSizes);
  });

  it('an EMPTY live list is treated as unavailable → static fallback, NOT cached as live (codex M17 #1)', async () => {
    const { svc, coll } = make({ inventory: { listVmSizes: jest.fn().mockResolvedValue([]) } });
    const out = await svc.catalog(ctx, 'acc1', 'eastus');
    expect(out.source).toBe('static-fallback');
    expect(coll.updateOne).not.toHaveBeenCalled();
  });

  it('a cache-WRITE failure still serves the fresh live result as azure-live (codex M17 #2)', async () => {
    const { svc, coll } = make({});
    coll.updateOne.mockRejectedValue(new Error('mongo write down'));
    const out = await svc.catalog(ctx, 'acc1', 'eastus');
    expect(out.source).toBe('azure-live');
    expect(out.sizes).toEqual(liveSizes);
  });

  it('an EMPTY/corrupt cache doc is NOT served — refetches live; stale-empty + live-fail → static, never the empty cache (codex M17 r2)', async () => {
    const fresh = make({ cacheDoc: { _id: 'sub-1:eastus', sizes: [], fetchedAt: new Date(NOW - DAY / 2).toISOString() } });
    expect((await fresh.svc.catalog(ctx, 'acc1', 'eastus')).source).toBe('azure-live');
    const stale = make({ cacheDoc: { _id: 'sub-1:eastus', sizes: [], fetchedAt: new Date(NOW - 2 * DAY).toISOString() }, inventory: { listVmSizes: jest.fn().mockRejectedValue(new Error('down')) } });
    expect((await stale.svc.catalog(ctx, 'acc1', 'eastus')).source).toBe('static-fallback');
  });

  it('live FAILS and NO cache → static fallback subset, labelled (never presented as live)', async () => {
    const { svc } = make({ inventory: { listVmSizes: jest.fn().mockRejectedValue(new Error('no creds')) } });
    const out = await svc.catalog(ctx, 'acc1', 'eastus');
    expect(out.source).toBe('static-fallback');
    expect(out.note).toMatch(/built-in subset/i);
    expect(out.sizes.length).toBeGreaterThan(0);
    expect(out.sizes.some((s) => s.name === 'Standard_D2as_v5')).toBe(true);
  });
});
