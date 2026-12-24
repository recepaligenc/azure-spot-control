import { MtAlertsService } from './mt-alerts.module';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

// A per-org VM mirror row (VmDoc-shaped) as MongoVmsRepo.list returns it.
const vm = (over: Record<string, unknown> = {}) => ({
  _id: 'a', name: 'A', priority: 'spot', spotStartFailures: 0, lastStartError: null,
  evictedAt: null, quarantinedAt: null, ...over,
});

function harness(opts: { accounts?: unknown[];
  vms?: unknown[];
  liveness?: Record<string, unknown>;
  global?: Record<string, unknown>;
  projects?: { budgets?: unknown[] };
  budgetThrows?: boolean;
} = {}) {
  const vmsRepo = { list: jest.fn().mockResolvedValue(opts.vms ?? []) };
  // anchored worker, not stalled, by default
  const reconcile = { getOrgStatus: jest.fn().mockReturnValue({ stalled: false, anchored: true, ok: true, consecutiveFailures: 0, lastRunAt: null, ...opts.liveness }) };
  const budget = {
    get: opts.budgetThrows
      ? jest.fn().mockRejectedValue(new Error('cost API down'))
      : jest.fn().mockResolvedValue({ target: 100, spent: 50, currency: 'USD', thresholdPct: 80, comparable: true, over: false, nearLimit: false, ...opts.global }),
    getProjects: jest.fn().mockResolvedValue({ budgets: opts.projects?.budgets ?? [], unallocated: null, asOf: 'x' }),
  };
  const accounts = { list: jest.fn().mockResolvedValue(opts.accounts ?? []) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = new MtAlertsService(vmsRepo as any, reconcile as any, budget as any, accounts as any);
  return { svc, vmsRepo, reconcile, budget, accounts };
}

describe('MtAlertsService.current (org-scoped proactive alert derivation)', () => {
  it('cost-access: one WARNING per cost-blocked account (stable id, dedup) — none when healthy/acknowledged; an accounts read failure never suppresses other alerts', async () => {
    const blocked = { id: 'ac9', name: 'azure-portal-2', health: { status: 'cost-blocked', detail: 'billed cost not readable — spend untracked (overpayment risk); grant “Cost Management Reader” on the subscription' } };
    const healthy = { id: 'ac1', name: 'ok-acct', health: { status: 'ok', detail: 'Healthy' } };
    const h = harness({ accounts: [blocked, healthy] });
    const view = await h.svc.current(ctx);
    const rows = view.alerts.filter((a) => a.category === 'cost-access');
    expect(rows).toEqual([expect.objectContaining({ id: 'cost-access:ac9', severity: 'warning', title: expect.stringContaining('azure-portal-2') })]);
    // read failure → best-effort empty, other alerts intact
    const failing = harness({ vms: [vm({ spotStartFailures: 5, lastStartError: 'capacity' })] });
    failing.accounts.list.mockRejectedValue(new Error('db down'));
    const v2 = await failing.svc.current(ctx);
    expect(v2.alerts.some((a) => a.category === 'capacity')).toBe(true);
    expect(v2.alerts.some((a) => a.category === 'cost-access')).toBe(false);
  });

  it('a box with a start Azure ACCEPTED (pending) raises NO capacity/quota alert — its class is a prior failure, not a live block', async () => {
    const pending = { startAcceptedAt: new Date('2026-10-27T10:00:00Z'), powerState: 'deallocated', desiredState: 'running' };
    const h = harness({ vms: [vm({ id: 'x', _id: 'x', spotStartFailures: 5, lastStartError: 'capacity', ...pending }), vm({ _id: 'y', spotStartFailures: 0, lastStartError: 'quota', ...pending })] });
    const view = await h.svc.current(ctx);
    expect(view.alerts.filter((x) => x.category === 'capacity' || x.category === 'quota')).toEqual([]);
    // the same rows WITHOUT the accepted start still alert (the control: the filter is the only difference)
    const live = harness({ vms: [vm({ _id: 'x', spotStartFailures: 5, lastStartError: 'capacity' })] });
    expect((await live.svc.current(ctx)).alerts.some((x) => x.category === 'capacity')).toBe(true);
  });

  it('budgetVerdict: a comparable GLOBAL over row still alerts even when the per-project read FAILS (best-effort; codex review)', async () => {
    // the global billed row is comparable + over; getProjects throws (estimate source down). The project rows are
    // additive/never-comparable, so their failure must NOT suppress the authoritative global over verdict.
    const h = harness({ global: { target: 100, spent: 130, comparable: true, over: true, nearLimit: false } });
    h.budget.getProjects.mockRejectedValue(new Error('projects source down'));
    const verdict = await h.svc.budgetVerdict(ctx);
    expect(verdict).toMatchObject({ over: true, nearLimit: false });
    expect(verdict!.detail).toMatch(/130 of the 100 USD/i);
  });

  it('budgetVerdict: a NON-comparable global (estimate basis) yields NO verdict (cost-honesty — no false push)', async () => {
    const h = harness({ global: { target: 100, spent: 130, comparable: false, over: true } });
    expect(await h.svc.budgetVerdict(ctx)).toBeNull();
  });

  it('budgetVerdict: the REQUIRED global read failing REJECTS the verdict (the worker then logs + skips that org)', async () => {
    const h = harness({ budgetThrows: true });
    await expect(h.svc.budgetVerdict(ctx)).rejects.toThrow(/cost API down/i);
  });

  it('capacity: uses the SHARED spot-block verdict — below threshold → NO alert; at/over the threshold → a capacity alert', async () => {
    // one capacity failure is BELOW the threshold (5) → no capacity alert (matches the VM cards)
    const below = harness({ vms: [vm({ spotStartFailures: 1, lastStartError: 'capacity' })] });
    const a = await below.svc.current(ctx);
    expect(a.alerts.find((x) => x.category === 'capacity')).toBeUndefined();
    // at the threshold → a single capacity alert for that VM
    const at = harness({ vms: [vm({ spotStartFailures: 5, lastStartError: 'capacity' })] });
    const b = await at.svc.current(ctx);
    expect(b.alerts).toEqual([expect.objectContaining({ category: 'capacity', vmId: 'a' })]);
  });

  it('quota: surfaces a quota block distinctly from capacity (spot-block verdict)', async () => {
    const { svc } = harness({ vms: [vm({ id: 'q', _id: 'q', name: 'Q', lastStartError: 'quota' })] });
    const out = await svc.current(ctx);
    expect(out.alerts).toEqual([expect.objectContaining({ category: 'quota', vmId: 'q' })]);
  });

  it('eviction: an open Azure preemption (evictedAt set) that is NOT capacity/quota → an eviction alert', async () => {
    const { svc } = harness({ vms: [vm({ id: 'e', _id: 'e', name: 'E', evictedAt: new Date() })] });
    const out = await svc.current(ctx);
    expect(out.alerts).toEqual([expect.objectContaining({ category: 'eviction', vmId: 'e' })]);
  });

  it('quarantined VMs are EXCLUDED — a quarantined VM never carries its stale failure into an alert', async () => {
    const { svc } = harness({
      vms: [
        vm({ id: 'live', _id: 'live', name: 'live', spotStartFailures: 5, lastStartError: 'capacity' }),
        vm({ id: 'gone', _id: 'gone', name: 'gone', spotStartFailures: 5, lastStartError: 'capacity', quarantinedAt: new Date() }),
      ],
    });
    const out = await svc.current(ctx);
    expect(out.alerts.map((x) => x.vmId)).toEqual(['live']); // only the live VM alerts; the quarantined one is dropped
  });

  it('worker-stalled fires ONLY when the worker has anchored — an unanchored worker is "unknown", never a false-positive', async () => {
    // stalled BUT not anchored (fresh boot) → NO worker alert
    const notAnchored = harness({ liveness: { stalled: true, anchored: false } });
    const a = await notAnchored.svc.current(ctx);
    expect(a.alerts.find((x) => x.category === 'worker-stalled')).toBeUndefined();
    // stalled AND anchored → the worker alert appears
    const anchored = harness({ liveness: { stalled: true, anchored: true } });
    const b = await anchored.svc.current(ctx);
    expect(b.alerts).toEqual([expect.objectContaining({ category: 'worker-stalled', severity: 'critical' })]);
  });

  it('budget: a COMPARABLE global row over target → a critical budget alert (reuses the comparable verdict)', async () => {
    const { svc } = harness({ global: { target: 100, spent: 150, comparable: true } });
    const out = await svc.current(ctx);
    expect(out.alerts).toEqual([expect.objectContaining({ category: 'budget', severity: 'critical' })]);
  });

  it('budget: a comparable global row at/over its threshold but NOT over → a warning budget alert', async () => {
    const { svc } = harness({ global: { target: 100, spent: 85, thresholdPct: 80, comparable: true } });
    const out = await svc.current(ctx);
    expect(out.alerts).toEqual([expect.objectContaining({ category: 'budget', severity: 'warning' })]);
  });

  it('budget: a comparable row EXACTLY at target maps to a warning (not over, not silent) — boundary parity with the rule engine', async () => {
    const { svc } = harness({ global: { target: 100, spent: 100, thresholdPct: 80, comparable: true } });
    const out = await svc.current(ctx);
    expect(out.alerts).toEqual([expect.objectContaining({ category: 'budget', severity: 'warning' })]);
  });

  it('budget: an estimate/NON-comparable row over target → NO budget alert (never alert on a non-comparable basis)', async () => {
    // global not comparable, AND a per-project row over-target but comparable=false → no budget alert at all
    const { svc } = harness({
      global: { target: 100, spent: 999, comparable: false, over: false, nearLimit: false },
      projects: { budgets: [{ label: 'ml', target: 500, spent: 900, thresholdPct: 80, currency: 'USD', comparable: false }] },
    });
    const out = await svc.current(ctx);
    expect(out.alerts.find((a) => a.category === 'budget')).toBeUndefined();
  });

  it('budget: a cross-currency (non-comparable) global row over target → NO budget alert', async () => {
    const { svc } = harness({ global: { target: 100, spent: 500, currency: 'EUR', comparable: false } });
    const out = await svc.current(ctx);
    expect(out.alerts.find((a) => a.category === 'budget')).toBeUndefined();
  });

  it('best-effort: a budget-read THROW does NOT suppress the VM/worker alerts', async () => {
    const { svc } = harness({
      budgetThrows: true,
      vms: [vm({ lastStartError: 'quota' })],
      liveness: { stalled: true, anchored: true },
    });
    const out = await svc.current(ctx);
    // both the quota alert AND the worker-stalled alert survive the budget failure; no budget alert
    expect(out.alerts.map((x) => x.category).sort()).toEqual(['quota', 'worker-stalled']);
    expect(out.alerts.find((a) => a.category === 'budget')).toBeUndefined();
  });

  it('discloses what is NOT covered (no stored history; external delivery mocked/deferred) and stamps asOf', async () => {
    const { svc } = harness();
    const out = await svc.current(ctx);
    expect(out.notCovered.length).toBeGreaterThan(0);
    expect(typeof out.asOf).toBe('string');
    expect(new Date(out.asOf).toISOString()).toBe(out.asOf); // a real ISO instant
  });
});
