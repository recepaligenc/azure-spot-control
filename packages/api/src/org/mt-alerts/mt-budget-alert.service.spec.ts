import { MtBudgetAlertService } from './mt-alerts.module';
import type { OrgContext } from '../org.service';

const COOLDOWN_MS = 20 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000; // fixed clock

/**
 * Build the worker with fakes. `verdictByOrg` maps orgId → the budget crossing verdict MtAlertsService would
 * return (null = comparable-under / non-comparable). `recentByOrg` maps orgId → the audit rows a cooldown lookup
 * would find. The audit `append` is captured so we can assert exactly what (if anything) got pushed.
 */
function make(over: {
  orgIds?: string[];
  verdictByOrg?: Record<string, unknown>;
  recentByOrg?: Record<string, unknown[]>;
  alertsThrows?: boolean;
} = {}) {
  const orgs = { listActiveOrgIds: jest.fn().mockResolvedValue(over.orgIds ?? ['oeng']) };
  const alerts = {
    budgetVerdict: over.alertsThrows
      ? jest.fn().mockRejectedValue(new Error('cost API down'))
      : jest.fn().mockImplementation((ctx: OrgContext) => Promise.resolve((over.verdictByOrg ?? {})[ctx.orgId] ?? null)),
  };
  const appended: Array<{ orgId: string; entry: Record<string, unknown> }> = [];
  const audit = {
    listByActionsSince: jest.fn().mockImplementation((ctx: OrgContext) => Promise.resolve((over.recentByOrg ?? {})[ctx.orgId] ?? [])),
    append: jest.fn().mockImplementation((ctx: OrgContext, entry: Record<string, unknown>) => {
      appended.push({ orgId: ctx.orgId, entry });
      return Promise.resolve({ _id: 'e', ...entry });
    }),
  };
  const scheduler = { doesExist: jest.fn(), addInterval: jest.fn(), deleteInterval: jest.fn() };
  const svc = new MtBudgetAlertService(orgs as never, alerts as never, audit as never, scheduler as never);
  jest.spyOn(svc as unknown as { nowMs: () => number }, 'nowMs').mockReturnValue(NOW);
  return { svc, orgs, alerts, audit, appended };
}

const over = { over: true, nearLimit: false, detail: 'spend is 120 of the 100 USD target.' };
const near = { over: false, nearLimit: true, detail: 'spend is 85 of the 100 USD target.' };

describe('MtBudgetAlertService — proactive budget-threshold push (audit-derived notification)', () => {
  it('an OVER verdict with no recent alert PUSHES a budget-over audit row (system actor, verdict detail)', async () => {
    const { svc, audit, appended } = make({ verdictByOrg: { oeng: over } });
    await svc.runOnce();
    expect(audit.append).toHaveBeenCalledTimes(1);
    expect(appended[0]).toMatchObject({ orgId: 'oeng', entry: { actorUserId: 'system:budget-alert', action: 'budget-over', detail: over.detail } });
  });

  it('a NEAR verdict pushes a budget-near row (distinct action from over)', async () => {
    const { appended } = await (async () => { const h = make({ verdictByOrg: { oeng: near } }); await h.svc.runOnce(); return h; })();
    expect(appended.map((a) => a.entry.action)).toEqual(['budget-near']);
  });

  it('a NULL verdict (non-comparable / nothing comparable) pushes NOTHING (no false alert)', async () => {
    const { svc, audit } = make({ verdictByOrg: { oeng: null } });
    await svc.runOnce();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('an explicit UNDER verdict (over:false, near:false) pushes NOTHING', async () => {
    const { svc, audit } = make({ verdictByOrg: { oeng: { over: false, nearLimit: false, detail: '' } } });
    await svc.runOnce();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('DEDUP: the same level already pushed within the cooldown window suppresses a re-push', async () => {
    const { svc, audit } = make({
      verdictByOrg: { oeng: over },
      recentByOrg: { oeng: [{ _id: 'prev', action: 'budget-over', createdAt: new Date(NOW - COOLDOWN_MS / 2) }] },
    });
    await svc.runOnce();
    expect(audit.append).not.toHaveBeenCalled();
    // the cooldown lookup used the level + the cooldown floor
    expect(audit.listByActionsSince).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), ['budget-over'], new Date(NOW - COOLDOWN_MS));
  });

  it('a prior alert OLDER than the cooldown does NOT suppress (a fresh daily reminder while still over)', async () => {
    const { svc, audit } = make({
      verdictByOrg: { oeng: over },
      recentByOrg: { oeng: [] }, // listByActionsSince(since=NOW-cooldown) already excludes the old row → empty
    });
    await svc.runOnce();
    expect(audit.append).toHaveBeenCalledTimes(1);
  });

  it('per-org ISOLATION: one org failing (verdict throws) never aborts the others', async () => {
    const { svc, audit, appended } = make({
      orgIds: ['obad', 'ogood'],
      alertsThrows: false,
      verdictByOrg: { ogood: over },
    });
    // make obad throw only for that org
    (svc as unknown as { alerts: { budgetVerdict: jest.Mock } }).alerts.budgetVerdict = jest
      .fn()
      .mockImplementation((ctx: OrgContext) => (ctx.orgId === 'obad' ? Promise.reject(new Error('boom')) : Promise.resolve(over)));
    await svc.runOnce();
    expect(appended.map((a) => a.orgId)).toEqual(['ogood']); // ogood still pushed
    expect(audit.append).toHaveBeenCalledTimes(1);
  });

  it('is org-scoped: each org gets its OWN verdict + its OWN audit row (no cross-org bleed)', async () => {
    const { svc, appended } = make({ orgIds: ['o1', 'o2'], verdictByOrg: { o1: over, o2: near } });
    await svc.runOnce();
    expect(appended).toEqual([
      { orgId: 'o1', entry: { actorUserId: 'system:budget-alert', action: 'budget-over', detail: over.detail } },
      { orgId: 'o2', entry: { actorUserId: 'system:budget-alert', action: 'budget-near', detail: near.detail } },
    ]);
  });

  it('runOnce is non-overlapping (a second concurrent pass is a no-op)', async () => {
    const { svc, orgs } = make({ verdictByOrg: { oeng: over } });
    (svc as unknown as { running: boolean }).running = true; // simulate an in-flight pass
    await svc.runOnce();
    expect(orgs.listActiveOrgIds).not.toHaveBeenCalled();
  });

  it('near→over ESCALATION still pushes: a recent budget-NEAR (in cooldown) does NOT suppress a fresh budget-OVER', async () => {
    // the org was near (a budget-near row is within the cooldown), then crossed to over. The cooldown lookup is
    // per-LEVEL — it queries ['budget-over'], finds none, and pushes. Distinct actions ⇒ no cross-level suppression.
    const { svc, audit, appended } = make({
      verdictByOrg: { oeng: over },
      recentByOrg: { oeng: [] }, // the ['budget-over'] lookup returns empty (the recent row was budget-near)
    });
    await svc.runOnce();
    expect(audit.listByActionsSince).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), ['budget-over'], expect.any(Date));
    expect(appended.map((a) => a.entry.action)).toEqual(['budget-over']);
  });

  it('an audit-append failure for one org is isolated (logged, never aborts the pass)', async () => {
    const { svc, appended } = make({ orgIds: ['obad', 'ogood'], verdictByOrg: { obad: over, ogood: near } });
    (svc as unknown as { audit: { append: jest.Mock; listByActionsSince: jest.Mock } }).audit.append = jest
      .fn()
      .mockImplementation((ctx: OrgContext, entry: Record<string, unknown>) => {
        if (ctx.orgId === 'obad') return Promise.reject(new Error('mongo write down'));
        appended.push({ orgId: ctx.orgId, entry });
        return Promise.resolve({});
      });
    await svc.runOnce();
    expect(appended.map((a) => a.orgId)).toEqual(['ogood']); // ogood still pushed despite obad's write failure
  });

  describe('onApplicationBootstrap (worker lifecycle guards)', () => {
    const scheduler = () => ({ doesExist: jest.fn().mockReturnValue(false), addInterval: jest.fn(), deleteInterval: jest.fn() });
    const build = (sched: ReturnType<typeof scheduler>) =>
      new MtBudgetAlertService({ listActiveOrgIds: jest.fn() } as never, { budgetVerdict: jest.fn() } as never, { listByActionsSince: jest.fn(), append: jest.fn() } as never, sched as never);

    it('NODE_ENV=test → never registers an interval (no background write mid-test)', () => {
      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test';
      const s = scheduler();
      build(s).onApplicationBootstrap();
      expect(s.addInterval).not.toHaveBeenCalled();
      process.env.NODE_ENV = prev;
    });

    it('MT_BUDGET_ALERT_DISABLED=1 → never registers an interval', () => {
      const prevEnv = process.env.NODE_ENV; const prevDis = process.env.MT_BUDGET_ALERT_DISABLED;
      process.env.NODE_ENV = 'production'; process.env.MT_BUDGET_ALERT_DISABLED = '1';
      const s = scheduler();
      build(s).onApplicationBootstrap();
      expect(s.addInterval).not.toHaveBeenCalled();
      process.env.NODE_ENV = prevEnv; process.env.MT_BUDGET_ALERT_DISABLED = prevDis;
    });
  });
});
describe('B2 — the notifier discloses itself at boot', () => {
  it('logs that budget alerting started, with its interval — silence is indistinguishable from "never ran"', () => {
    // The gap this closes: "no budget notification arrived" and "the notifier never started" look the same from
    // outside, and an operator would reasonably read the first. Four other workers already announce themselves.
    const logs: string[] = [];
    const svc = new MtBudgetAlertService(
      { listActiveOrgIds: async () => [] } as never,
      { current: async () => ({}) } as never,
      { append: async () => undefined } as never,
      { doesExist: () => false, addInterval: () => undefined, deleteInterval: () => undefined } as never,
    );
    (svc as never as { logger: unknown }).logger = { log: (m: string) => logs.push(m), warn: () => undefined, error: () => undefined };

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      svc.onApplicationBootstrap();
    } finally {
      process.env.NODE_ENV = prevEnv;
      svc.onModuleDestroy();
    }
    expect(logs.join(' ')).toMatch(/Budget-threshold alerting started/);
    expect(logs.join(' ')).toMatch(/every \d+ms/); // the interval is IN the line — "started" alone is not actionable
  });

  it('stays silent when it is deliberately disabled — a disclosure must not claim a worker that is off', () => {
    const logs: string[] = [];
    const svc = new MtBudgetAlertService(
      { listActiveOrgIds: async () => [] } as never,
      { current: async () => ({}) } as never,
      { append: async () => undefined } as never,
      { doesExist: () => false, addInterval: () => undefined, deleteInterval: () => undefined } as never,
    );
    (svc as never as { logger: unknown }).logger = { log: (m: string) => logs.push(m), warn: () => undefined, error: () => undefined };
    const prev = process.env.MT_BUDGET_ALERT_DISABLED;
    process.env.MT_BUDGET_ALERT_DISABLED = '1';
    try {
      svc.onApplicationBootstrap();
    } finally {
      if (prev === undefined) delete process.env.MT_BUDGET_ALERT_DISABLED; else process.env.MT_BUDGET_ALERT_DISABLED = prev;
    }
    expect(logs.join(' ')).not.toMatch(/started/);
  });
});

