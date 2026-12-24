import { MtMetricsService } from './mt-metrics.module';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

function make(counts: Record<string, number>) {
  const audit = { countByActionSince: jest.fn().mockResolvedValue(counts) };
  return { svc: new MtMetricsService(audit as never), audit };
}

describe('MtMetricsService — org-scoped spot event history (Wave 3 port)', () => {
  it('maps the org audit counts to the DISTINCT spot failure modes (never collapsed into "down")', async () => {
    const { svc, audit } = make({ evicted: 3, recovered: 2, 'capacity-blocked': 5, 'quota-blocked': 1, 'external-resize': 4, start: 99 });
    const m = await svc.getMetrics(ctx, 7);
    expect(audit.countByActionSince).toHaveBeenCalledWith(ctx, expect.any(Date)); // org-scoped
    expect(m).toMatchObject({ windowDays: 7, evictions: 3, recoveries: 2, capacityBlocks: 5, quotaBlocks: 1, externalResizes: 4 });
  });

  it('missing actions default to 0 (no NaN)', async () => {
    const { svc } = make({});
    const m = await svc.getMetrics(ctx, 7);
    expect(m).toMatchObject({ evictions: 0, recoveries: 0, capacityBlocks: 0, quotaBlocks: 0, externalResizes: 0 });
  });

  it('clamps the window: NaN → 7, 0/negative → 1, >90 → 90', async () => {
    const { svc } = make({});
    expect((await svc.getMetrics(ctx, NaN)).windowDays).toBe(7);
    expect((await svc.getMetrics(ctx, 0)).windowDays).toBe(1);
    expect((await svc.getMetrics(ctx, -5)).windowDays).toBe(1);
    expect((await svc.getMetrics(ctx, 365)).windowDays).toBe(90);
  });

  it('the since timestamp matches the clamped window', async () => {
    const { svc, audit } = make({});
    await svc.getMetrics(ctx, 7);
    const since = (audit.countByActionSince.mock.calls[0][1] as Date).getTime();
    const days = (Date.now() - since) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
  });
});
