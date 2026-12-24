import { MtSystemHealthService } from './mt-system-health.service';
import type { MtReconcileStatus } from '../mt-reconcile/mt-reconcile.service';

// A per-org VM mirror row (VmDoc-shaped) as MongoVmsRepo.list returns it. Defaults to a healthy running spot VM.
const vm = (over: Record<string, unknown> = {}) => ({
  _id: 'a', orgId: 'o1', accountId: 'acc', azureId: '/sub/x/a', name: 'A', resourceGroup: 'rg', region: 'eastus',
  size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running',
  project: null, tagsJson: null, spotStartFailures: 0, lastStartError: null, evictedAt: null, quarantinedAt: null,
  lastSeenAt: new Date(), ...over,
});

const baseStatus = (over: Partial<MtReconcileStatus> = {}): MtReconcileStatus => ({
  lastRunAt: new Date().toISOString(), lastRunOk: true, lastSuccessAt: new Date().toISOString(),
  stalled: false, running: false, orgs: 2, accounts: 2, vms: 0, errors: [], ...over,
});

function harness(opts: {
  connected?: boolean;
  orgIds?: string[];
  vmsByOrg?: Record<string, unknown[]>;
  status?: Partial<MtReconcileStatus>;
  runsLastHour?: number;
  expectedRunsPerHour?: number;
  orgLiveness?: Record<string, { stalled?: boolean; ok?: boolean; consecutiveFailures?: number; lastRunAt?: string | null; anchored?: boolean }>;
} = {}) {
  const connected = opts.connected ?? true;
  const orgIds = opts.orgIds ?? ['o1', 'o2'];
  const vmsByOrg = opts.vmsByOrg ?? {};
  const orgLiveness = opts.orgLiveness ?? {};
  const mongo = { isConnected: jest.fn().mockReturnValue(connected) };
  const orgs = { listActiveOrgIds: jest.fn().mockResolvedValue(orgIds) };
  const vmsRepo = {
    list: jest.fn().mockImplementation((ctx: { orgId: string }) => Promise.resolve(vmsByOrg[ctx.orgId] ?? [])),
  };
  const reconcile = {
    getStatus: jest.fn().mockReturnValue(baseStatus(opts.status)),
    runsLastHour: jest.fn().mockReturnValue(opts.runsLastHour ?? 55),
    expectedRunsPerHour: jest.fn().mockReturnValue(opts.expectedRunsPerHour ?? 60),
    getOrgStatus: jest.fn().mockImplementation((orgId: string) => {
      const l = orgLiveness[orgId] ?? {};
      return {
        stalled: l.stalled ?? false,
        ok: l.ok ?? true,
        consecutiveFailures: l.consecutiveFailures ?? 0,
        lastRunAt: l.lastRunAt !== undefined ? l.lastRunAt : new Date().toISOString(),
        anchored: l.anchored ?? true,
      };
    }),
  };
  const deliveryLog = {
    indexEnsureStats: jest.fn().mockReturnValue({ admitted: 7, denied: 2, succeeded: 6, failed: 1 }),
  };
  const drainHealth = { verdict: 'running', intervalSeconds: 60, lastRunAt: '2026-09-19T10:00:00.000Z', ageSeconds: 12, lastRunOk: true, running: false, drained: 3, parked: 0, awaitingCapability: 2, errors: [] };
  const drain = { getHealth: jest.fn().mockReturnValue(drainHealth) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = new MtSystemHealthService(mongo as any, orgs as any, vmsRepo as any, reconcile as any, deliveryLog as any, drain as any);
  return { svc, mongo, orgs, vmsRepo, reconcile, deliveryLog, drain, drainHealth };
}

describe('MtSystemHealthService — the platform SystemHealth twin (cross-org, from Mongo + the mt worker)', () => {
  it('CARRIES the delivery-log index backstop counters, so a best-effort behaviour is actually observable', async () => {
    /**
     * The counters existed but nothing consumed them: instrumentation, not observability — invisible outside the
     * process, so the best-effort index ensure they exist to expose stayed exactly as unseeable as before
     * (review, 2026-08-31). Admin-scoped like the rest of this snapshot, unlabelled by tenant on purpose.
     */
    const { svc } = harness({});
    expect((await svc.get()).deliveryIndexEnsure).toEqual({ admitted: 7, denied: 2, succeeded: 6, failed: 1 });
  });

  it('CARRIES the event drain worker\'s health — the backstop is no longer invisible when it stops (2026-09-19)', async () => {
    const { svc, drain, drainHealth } = harness({});
    const out = await svc.get();
    expect(out.eventDrain).toEqual(drainHealth);
    expect(drain.getHealth).toHaveBeenCalledWith(expect.any(Number)); // judged on the snapshot's own clock
  });

  it('produces the SystemHealth contract shape (reconcile heartbeat + DISTINCT fleet metrics)', async () => {
    const { svc } = harness({ vmsByOrg: { o1: [vm()], o2: [vm({ _id: 'b', azureId: '/sub/x/b', name: 'B' })] } });
    const out = await svc.get();
    // reconcile block: every contract field present
    expect(out.reconcile).toEqual(
      expect.objectContaining({
        lastRunAt: expect.any(String), ageSeconds: expect.any(Number), stale: expect.any(Boolean),
        lastRunOk: expect.any(Boolean), runsLastHour: 55, expectedRunsPerHour: 60, errors: [],
      }),
    );
    // fleet block: eviction / capacity / quota are DISTINCT fields, never collapsed
    expect(out.fleet).toEqual(
      expect.objectContaining({
        managedVms: expect.any(Number), running: expect.any(Number), evictions24h: expect.any(Number),
        capacityBlocked: expect.any(Number), quotaBlocked: expect.any(Number),
      }),
    );
    expect(typeof out.asOf).toBe('string');
  });

  it('aggregates the fleet ACROSS every non-suspended org (managedVms = sum over orgs)', async () => {
    const { svc, orgs, vmsRepo } = harness({
      orgIds: ['o1', 'o2'],
      vmsByOrg: {
        o1: [vm({ _id: 'a1' }), vm({ _id: 'a2' })],
        o2: [vm({ _id: 'b1' })],
      },
    });
    const out = await svc.get();
    // listActiveOrgIds is called twice: once for allManagedVms and once for getWorkerLiveness
    expect(orgs.listActiveOrgIds).toHaveBeenCalledTimes(2);
    // one list() per org, each bound to that org's context (the collection name is the tenant boundary)
    expect(vmsRepo.list).toHaveBeenCalledTimes(2);
    expect(vmsRepo.list).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'o1' }));
    expect(vmsRepo.list).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'o2' }));
    expect(out.fleet.managedVms).toBe(3); // 2 + 1 cross-org
  });

  it('reads the mt worker context (system identity, never a request context) per org', async () => {
    const { svc, vmsRepo } = harness({ orgIds: ['o1'], vmsByOrg: { o1: [vm()] } });
    await svc.get();
    const passedCtx = vmsRepo.list.mock.calls[0][0];
    expect(passedCtx.userId).toBe('system:platform-health');
    expect(passedCtx.role).toBe('system:platform-health');
    expect(passedCtx.orgId).toBe('o1');
  });

  it('keeps eviction / capacity / quota DISTINCT via the SHARED spot-block verdicts (never collapsed)', async () => {
    const { svc } = harness({
      orgIds: ['o1'],
      vmsByOrg: {
        o1: [
          // capacity-blocked: spot + lastStartError capacity + failures AT the shared threshold (5)
          vm({ _id: 'cap', spotStartFailures: 5, lastStartError: 'capacity', powerState: 'deallocated' }),
          // quota-blocked: spot + lastStartError quota (immediate, not threshold-based)
          vm({ _id: 'quo', spotStartFailures: 0, lastStartError: 'quota', powerState: 'deallocated' }),
          // an open eviction in the last 24h
          vm({ _id: 'evi', evictedAt: new Date(), powerState: 'deallocated' }),
          // a healthy running VM
          vm({ _id: 'run' }),
        ],
      },
    });
    const out = await svc.get();
    expect(out.fleet.managedVms).toBe(4);
    expect(out.fleet.running).toBe(1);
    expect(out.fleet.capacityBlocked).toBe(1); // only the AT-threshold capacity VM
    expect(out.fleet.quotaBlocked).toBe(1); // quota is distinct from capacity
    expect(out.fleet.evictions24h).toBe(1);
  });

  it('a start Azure accepted but not yet observed running keeps its failure class as a PRIOR failure: neither capacity- nor quota-blocked (agrees with alerts / feed / box view)', async () => {
    const accepted = new Date('2026-10-27T10:00:00Z');
    const { svc } = harness({
      orgIds: ['o1'],
      vmsByOrg: {
        o1: [
          vm({ _id: 'cap-pending', spotStartFailures: 5, lastStartError: 'capacity', powerState: 'deallocated', startAcceptedAt: accepted }),
          vm({ _id: 'quo-pending', spotStartFailures: 0, lastStartError: 'quota', powerState: 'deallocated', startAcceptedAt: accepted }),
          // control: the same classes WITHOUT an accepted start are still live blocks
          vm({ _id: 'cap-live', spotStartFailures: 5, lastStartError: 'capacity', powerState: 'deallocated' }),
          vm({ _id: 'quo-live', spotStartFailures: 0, lastStartError: 'quota', powerState: 'deallocated' }),
        ],
      },
    });
    const out = await svc.get();
    expect(out.fleet.capacityBlocked).toBe(1); // only cap-live
    expect(out.fleet.quotaBlocked).toBe(1); // only quo-live
  });

  it('a capacity failure BELOW the threshold does NOT count as capacity-blocked (matches the VM cards)', async () => {
    const { svc } = harness({
      orgIds: ['o1'],
      vmsByOrg: { o1: [vm({ _id: 'c', spotStartFailures: 1, lastStartError: 'capacity', powerState: 'deallocated' })] },
    });
    const out = await svc.get();
    expect(out.fleet.capacityBlocked).toBe(0);
  });

  it('an eviction OLDER than 24h is NOT counted in evictions24h (window boundary)', async () => {
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    const { svc } = harness({ orgIds: ['o1'], vmsByOrg: { o1: [vm({ _id: 'e', evictedAt: old })] } });
    const out = await svc.get();
    expect(out.fleet.evictions24h).toBe(0);
  });

  it('maps the worker stall verdict onto SystemHealth.reconcile.stale (the progressing/stuck signal, §3.7)', async () => {
    const { svc } = harness({ orgIds: [], status: { stalled: true } });
    const out = await svc.get();
    expect(out.reconcile.stale).toBe(true);
  });

  it('surfaces the worker errors (already SAFE, org-prefixed) without re-parsing', async () => {
    const { svc } = harness({ orgIds: [], status: { errors: ['o1/acct: session invalid'], lastRunOk: false } });
    const out = await svc.get();
    expect(out.reconcile.errors).toEqual(['o1/acct: session invalid']);
    expect(out.reconcile.lastRunOk).toBe(false);
  });

  it('lastRunAt null → ageSeconds null (no false freshness before the first pass)', async () => {
    const { svc } = harness({ orgIds: [], status: { lastRunAt: null } });
    const out = await svc.get();
    expect(out.reconcile.lastRunAt).toBeNull();
    expect(out.reconcile.ageSeconds).toBeNull();
  });

  it('Mongo disconnected → an EMPTY fleet snapshot, never a throw (coexistence / boot)', async () => {
    const { svc, orgs, vmsRepo } = harness({ connected: false });
    const out = await svc.get();
    expect(out.fleet.managedVms).toBe(0);
    expect(out.fleet.running).toBe(0);
    // it never even enumerates orgs / reads collections when Mongo is off
    expect(orgs.listActiveOrgIds).not.toHaveBeenCalled();
    expect(vmsRepo.list).not.toHaveBeenCalled();
  });

  it('no orgs → a zeroed fleet with the reconcile heartbeat still present', async () => {
    const { svc } = harness({ orgIds: [] });
    const out = await svc.get();
    expect(out.fleet.managedVms).toBe(0);
    expect(out.reconcile).toHaveProperty('stale');
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
  // workerLiveness field tests (step 4 of worker-liveness feature)
  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

  it('CARRIES per-org worker liveness summaries — the platform operator sees each tenant\'s reconcile health', async () => {
    const { svc, reconcile } = harness({
      orgIds: ['o1', 'o2'],
      orgLiveness: {
        o1: { stalled: false, ok: true, consecutiveFailures: 0, anchored: true },
        o2: { stalled: false, ok: false, consecutiveFailures: 2, anchored: true },
      },
    });
    const out = await svc.get();
    expect(out.workerLiveness).toHaveLength(2);
    expect(reconcile.getOrgStatus).toHaveBeenCalledWith('o1');
    expect(reconcile.getOrgStatus).toHaveBeenCalledWith('o2');
    expect(out.workerLiveness).toContainEqual({ orgId: 'o1', stalled: false, ok: true, consecutiveFailures: 0, anchored: true });
    expect(out.workerLiveness).toContainEqual({ orgId: 'o2', stalled: false, ok: false, consecutiveFailures: 2, anchored: true });
  });

  it('surfaces a stalled org (worker loop not advancing) independently of other orgs', async () => {
    const { svc } = harness({
      orgIds: ['o1', 'o2'],
      orgLiveness: {
        o1: { stalled: false, ok: true, anchored: true },
        o2: { stalled: true, ok: true, anchored: true }, // stalled but last pass was ok
      },
    });
    const out = await svc.get();
    expect(out.workerLiveness).toContainEqual({ orgId: 'o1', stalled: false, ok: true, consecutiveFailures: 0, anchored: true });
    expect(out.workerLiveness).toContainEqual({ orgId: 'o2', stalled: true, ok: true, consecutiveFailures: 0, anchored: true });
  });

  it('surfaces an unanchored org (no first pass yet) → anchored: false, not a false healthy', async () => {
    const { svc } = harness({
      orgIds: ['o-new'],
      orgLiveness: {
        'o-new': { stalled: false, ok: true, anchored: false },
      },
    });
    const out = await svc.get();
    expect(out.workerLiveness).toHaveLength(1);
    expect(out.workerLiveness).toContainEqual({ orgId: 'o-new', stalled: false, ok: true, consecutiveFailures: 0, anchored: false });
  });

  it('Mongo disconnected → an EMPTY workerLiveness array (graceful like fleet, never a throw)', async () => {
    const { svc, orgs, reconcile } = harness({ connected: false });
    const out = await svc.get();
    expect(out.workerLiveness).toEqual([]);
    expect(orgs.listActiveOrgIds).not.toHaveBeenCalled();
    expect(reconcile.getOrgStatus).not.toHaveBeenCalled();
  });

  it('two orgs with independent status — one failing, one healthy — no cross-org data leakage', async () => {
    const { svc } = harness({
      orgIds: ['o-healthy', 'o-failing'],
      orgLiveness: {
        'o-healthy': { stalled: false, ok: true, consecutiveFailures: 0, anchored: true },
        'o-failing': { stalled: false, ok: false, consecutiveFailures: 5, anchored: true },
      },
    });
    const out = await svc.get();
    expect(out.workerLiveness).toHaveLength(2);
    // Each org's status is independent — no cross-org data
    expect(out.workerLiveness).toContainEqual({ orgId: 'o-healthy', stalled: false, ok: true, consecutiveFailures: 0, anchored: true });
    expect(out.workerLiveness).toContainEqual({ orgId: 'o-failing', stalled: false, ok: false, consecutiveFailures: 5, anchored: true });
  });

  it('a box that left management is neither managed nor running, whatever powerState it last carried (eski-kayit-sayim-hatasi)', async () => {
    const { svc } = harness({ orgIds: ['o1'], vmsByOrg: { o1: [
      vm({ _id: 'run' }),
      vm({ _id: 'gone', quarantinedAt: new Date() }),
      vm({ _id: 'goneQuota', quarantinedAt: new Date(), lastStartError: 'quota', powerState: 'deallocated' }),
      vm({ _id: 'goneCap', quarantinedAt: new Date(), lastStartError: 'capacity', spotStartFailures: 5, powerState: 'deallocated' }),
    ] } });
    const out = await svc.get();
    expect(out.fleet.managedVms).toBe(1);
    expect(out.fleet.running).toBe(1);
    expect(out.fleet.quotaBlocked).toBe(0); // a stale failure class on a box that left is not a current block (codex)
    expect(out.fleet.capacityBlocked).toBe(0);
  });
});
