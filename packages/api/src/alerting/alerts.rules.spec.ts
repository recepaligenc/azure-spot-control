import { evaluateAlerts, type AlertInputs } from './alerts.rules';

const base: AlertInputs = { budget: null, vms: [], worker: { stalled: false } };
const vm = (over: Partial<AlertInputs['vms'][number]> = {}) => ({ id: 'v1', name: 'spot-1', capacityBlocked: false, quotaBlocked: false, evicted: false, ...over });

describe('evaluateAlerts (pure rules)', () => {
  it('no signals → no alerts (a healthy fleet is quiet)', () => {
    expect(evaluateAlerts(base)).toEqual([]);
  });

  it('budget: over → critical; nearLimit → warning; neither → none — reusing the upstream verdict verbatim', () => {
    expect(evaluateAlerts({ ...base, budget: { over: true, nearLimit: false, detail: 'over' } })).toEqual([
      expect.objectContaining({ category: 'budget', severity: 'critical', id: 'budget:breach', detail: 'over' }),
    ]);
    expect(evaluateAlerts({ ...base, budget: { over: false, nearLimit: true, detail: 'near' } })).toEqual([
      expect.objectContaining({ category: 'budget', severity: 'warning', id: 'budget:warn' }),
    ]);
    expect(evaluateAlerts({ ...base, budget: { over: false, nearLimit: false, detail: 'fine' } })).toEqual([]);
  });

  it('null budget → never a budget alert (the comparable gate lives upstream; unknown = silent)', () => {
    expect(evaluateAlerts({ ...base, budget: null })).toEqual([]);
  });

  it('capacity, quota and eviction are DISTINCT categories', () => {
    expect(evaluateAlerts({ ...base, vms: [vm({ capacityBlocked: true })] })).toEqual([expect.objectContaining({ category: 'capacity', severity: 'warning', vmId: 'v1' })]);
    expect(evaluateAlerts({ ...base, vms: [vm({ quotaBlocked: true })] })).toEqual([expect.objectContaining({ category: 'quota', severity: 'warning', vmId: 'v1' })]);
    expect(evaluateAlerts({ ...base, vms: [vm({ evicted: true })] })).toEqual([expect.objectContaining({ category: 'eviction', severity: 'info', vmId: 'v1' })]);
  });

  it('exactly ONE alert per VM, most-actionable first: quota > capacity > eviction (no double-count)', () => {
    // a VM that is quota-blocked AND evicted → only the quota alert
    expect(evaluateAlerts({ ...base, vms: [vm({ quotaBlocked: true, evicted: true })] })).toEqual([expect.objectContaining({ category: 'quota' })]);
    // capacity-blocked AND evicted → only the capacity alert (the stuck signal wins over recovering-info)
    expect(evaluateAlerts({ ...base, vms: [vm({ capacityBlocked: true, evicted: true })] })).toEqual([expect.objectContaining({ category: 'capacity' })]);
  });

  it('a stuck-evicted VM is SURFACED (the key spot risk — review B2 regression guard)', () => {
    const out = evaluateAlerts({ ...base, vms: [vm({ evicted: true })] });
    expect(out).toHaveLength(1);
    expect(out[0].category).toBe('eviction');
  });

  it('worker stalled → one fleet-wide critical', () => {
    expect(evaluateAlerts({ ...base, worker: { stalled: true } })).toEqual([
      expect.objectContaining({ category: 'worker-stalled', severity: 'critical' }),
    ]);
  });

  it('combines independent signals (budget + per-VM + worker) without interference', () => {
    const out = evaluateAlerts({
      budget: { over: true, nearLimit: false, detail: 'over' },
      worker: { stalled: true },
      vms: [vm({ id: 'a', name: 'A', capacityBlocked: true }), vm({ id: 'b', name: 'B', quotaBlocked: true })],
    });
    expect(out.map((a) => a.category).sort()).toEqual(['budget', 'capacity', 'quota', 'worker-stalled']);
  });
});
