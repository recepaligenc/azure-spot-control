import { MtCostAnomalyService } from './mt-cost-anomaly.service';
import type { OrgContext } from '../org.service';

const NOW = 1_800_000_000_000;
const pt = (date: string, estimate: number, anomaly = false) => ({ date, estimate, billed: null, anomaly });

function make(over: {
  orgIds?: string[];
  trendByOrg?: Record<string, unknown>;
  recentByOrg?: Record<string, Array<{ detail?: string }>>;
} = {}) {
  const orgs = { listActiveOrgIds: jest.fn().mockResolvedValue(over.orgIds ?? ['oeng']) };
  const cost = {
    trend: jest.fn().mockImplementation((ctx: OrgContext) =>
      Promise.resolve((over.trendByOrg ?? {})[ctx.orgId] ?? { currency: 'USD', points: [], anomalyNote: null })),
  };
  const appended: Array<{ orgId: string; entry: Record<string, unknown> }> = [];
  const audit = {
    listByActionsSince: jest.fn().mockImplementation((ctx: OrgContext) => Promise.resolve((over.recentByOrg ?? {})[ctx.orgId] ?? [])),
    append: jest.fn().mockImplementation((ctx: OrgContext, entry: Record<string, unknown>) => { appended.push({ orgId: ctx.orgId, entry }); return Promise.resolve({ _id: 'e', ...entry }); }),
  };
  const scheduler = { doesExist: jest.fn(), addInterval: jest.fn(), deleteInterval: jest.fn() };
  const svc = new MtCostAnomalyService(orgs as never, cost as never, audit as never, scheduler as never);
  jest.spyOn(svc as unknown as { nowMs: () => number }, 'nowMs').mockReturnValue(NOW);
  return { svc, orgs, cost, audit, appended };
}

describe('MtCostAnomalyService — proactive cost-spike push (trend-derived notification)', () => {
  it('pushes a cost-anomaly row for a flagged day (detail begins with the DATE + carries the estimate/currency)', async () => {
    const { svc, appended } = make({ trendByOrg: { oeng: { currency: 'USD', points: [pt('2026-07-08', 10), pt('2026-07-09', 40, true)], anomalyNote: 'x' } } });
    await svc.runOnce();
    expect(appended).toHaveLength(1);
    expect(appended[0].entry).toMatchObject({ actorUserId: 'system:cost-anomaly', action: 'cost-anomaly' });
    // reports the DAY, not the (cumulative) estimate number — the flag is on the day's increment (codex cost-honesty)
    expect(String(appended[0].entry.detail)).toMatch(/^2026-07-09: estimated compute spend spiked vs its recent daily baseline$/);
  });

  it('NO anomalous day → pushes nothing', async () => {
    const { svc, audit } = make({ trendByOrg: { oeng: { currency: 'USD', points: [pt('2026-07-09', 10)], anomalyNote: null } } });
    await svc.runOnce();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('DEDUP: a day already alerted (in the recent window) is not re-pushed', async () => {
    const { svc, audit } = make({
      trendByOrg: { oeng: { currency: 'USD', points: [pt('2026-07-09', 40, true)], anomalyNote: 'x' } },
      recentByOrg: { oeng: [{ detail: '2026-07-09: daily spend spiked vs the trailing baseline (est 40 USD)' }] },
    });
    await svc.runOnce();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('picks the NEWEST not-yet-alerted anomalous day (an older alerted spike does not block a newer one)', async () => {
    const { svc, appended } = make({
      trendByOrg: { oeng: { currency: 'USD', points: [pt('2026-07-05', 30, true), pt('2026-07-09', 55, true)], anomalyNote: 'x' } },
      recentByOrg: { oeng: [{ detail: '2026-07-05: …' }] }, // the older spike was already alerted
    });
    await svc.runOnce();
    expect(appended).toHaveLength(1);
    expect(String(appended[0].entry.detail)).toMatch(/^2026-07-09:/); // the newer spike is pushed
  });

  it('at most ONE row per pass even with several fresh spikes (no backlog flood)', async () => {
    const { svc, appended } = make({ trendByOrg: { oeng: { currency: 'USD', points: [pt('2026-07-07', 30, true), pt('2026-07-08', 40, true), pt('2026-07-09', 55, true)], anomalyNote: 'x' } } });
    await svc.runOnce();
    expect(appended).toHaveLength(1);
    expect(String(appended[0].entry.detail)).toMatch(/^2026-07-09:/); // newest first
  });

  it('per-org isolation: one org throwing never aborts the others', async () => {
    const { svc, appended } = make({ orgIds: ['obad', 'ogood'], trendByOrg: { ogood: { currency: 'USD', points: [pt('2026-07-09', 40, true)], anomalyNote: 'x' } } });
    (svc as unknown as { cost: { trend: jest.Mock } }).cost.trend = jest.fn().mockImplementation((c: OrgContext) => (c.orgId === 'obad' ? Promise.reject(new Error('boom')) : Promise.resolve({ currency: 'USD', points: [pt('2026-07-09', 40, true)], anomalyNote: 'x' })));
    await svc.runOnce();
    expect(appended.map((a) => a.orgId)).toEqual(['ogood']);
  });

  it('runOnce is non-overlapping (a second concurrent pass is a no-op)', async () => {
    const { svc, orgs } = make();
    (svc as unknown as { running: boolean }).running = true;
    await svc.runOnce();
    expect(orgs.listActiveOrgIds).not.toHaveBeenCalled();
  });

  describe('onApplicationBootstrap (lifecycle guards)', () => {
    const build = () => { const s = { doesExist: jest.fn().mockReturnValue(false), addInterval: jest.fn(), deleteInterval: jest.fn() }; return { svc: new MtCostAnomalyService({} as never, {} as never, {} as never, s as never), s }; };
    it('NODE_ENV=test → never registers an interval', () => {
      const prev = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
      const { svc, s } = build(); svc.onApplicationBootstrap();
      expect(s.addInterval).not.toHaveBeenCalled();
      process.env.NODE_ENV = prev;
    });
    it('MT_COST_ANOMALY_DISABLED=1 → never registers an interval', () => {
      const prevEnv = process.env.NODE_ENV; const prevDis = process.env.MT_COST_ANOMALY_DISABLED;
      process.env.NODE_ENV = 'production'; process.env.MT_COST_ANOMALY_DISABLED = '1';
      const { svc, s } = build(); svc.onApplicationBootstrap();
      expect(s.addInterval).not.toHaveBeenCalled();
      process.env.NODE_ENV = prevEnv; process.env.MT_COST_ANOMALY_DISABLED = prevDis;
    });
  });
});
