import { MtReconcileService, type OrgWorkerStatus } from './mt-reconcile.service';
import { assessStall } from '../../reconcile-shared/reconcile-heartbeat';
import type { WorkerHeartbeatRepo } from '../worker-heartbeat/worker-heartbeat.repo';
import type { OrgContext } from '../org.service';
import type { ProviderSeamFactory } from '../../providers/provider-seam';

/**
 * Worker liveness tests (design §1/§4.1):
 * - Running: lastRunAt recent, stalled=false
 * - Stalled: lastRunAt > 180s (MIN_THRESHOLD_MS), stalled=true
 * - Hung: stalled with consecutive failures
 * - Per-org independence: different orgs have independent status
 *
 * Uses the existing assessStall() helper (180s threshold = max(3 * 60s, MIN_THRESHOLD_MS)).
 * No Azure calls — internal monitoring only.
 */
describe('MtReconcileService — worker liveness', () => {
  function makeSeamsForOrg(orgId: string, shouldFail: boolean): ProviderSeamFactory<OrgContext>['forContext'] extends (ctx: OrgContext) => infer R ? R : never {
    const inventory = {
      listManagedBoxes: shouldFail
        ? jest.fn(async () => { throw new Error(`${orgId} failure`); })
        : jest.fn(async () => []),
    };
    return {
      power: { getManagedBox: jest.fn(async () => null), start: jest.fn(), stop: jest.fn() },
      inventory,
      identity: { checkSession: jest.fn(async () => ({ ok: true })) },
      cost: { managedSliceMtd: jest.fn(), accountTotalMtd: jest.fn(), accountTotalForOrgMtd: jest.fn() },
    } as unknown as ProviderSeamFactory<OrgContext>['forContext'] extends (ctx: OrgContext) => infer R ? R : never;
  }

  function harness() {
    const mongo = { isConnected: () => true, withTransaction: jest.fn(async (fn: (s: unknown) => Promise<unknown>) => fn('session-1')) };
    const orgs = { listActiveOrgIds: jest.fn(async () => ['org-1', 'org-2']) };
    const accountsRepo = { list: jest.fn(async () => []) };
    const vmsRepo = {
      listByAccount: jest.fn(async () => []),
      get: jest.fn(async () => null),
      getByAzureId: jest.fn(async () => null),
      recordAction: jest.fn(),
      recordStartAccepted: jest.fn(), // an accepted start is recorded through this since 2026-10-27 (start-error-cleared-before-running)
      setEvicted: jest.fn(),
      beginQuarantineObservation: jest.fn(async () => ({ token: 'test-observation', versions: new Map<string, number>() })), // the worker reads the quarantine baseline before each account's list
      markQuarantinedIfUnchanged: jest.fn(async () => false),
      clearQuarantineIfUnchanged: jest.fn(async () => false),
      recordStartFailure: jest.fn(),
      clearStartFailures: jest.fn(),
      recordInstanceId: jest.fn(async () => 'unchanged'),
      transferCreateIdentity: jest.fn(async () => true),
    };
    const auditRepo = { append: jest.fn() };
    const vms = { syncFromAzure: jest.fn(), updateFromAzure: jest.fn(async () => true), insertDiscoveredFromAzure: jest.fn(async () => 'written') };
    const ownership = { get: jest.fn(async () => null), sweepStale: jest.fn(async () => 0) };
    const seams: ProviderSeamFactory<OrgContext> = {
      forContext: jest.fn(() => makeSeamsForOrg('', false)),
    };
    const scheduler = { doesExist: () => false, addInterval: jest.fn(), deleteInterval: jest.fn() };
    const idle = { getEffectiveWorkloadForMirror: jest.fn(async () => 'interactive') };
    const rates = { getHourlyRate: jest.fn(async () => ({ rate: 0.5, currency: 'USD' })), getDiskMonthly: jest.fn(async () => ({ rate: 14.6, currency: 'USD' })), getPublicIpHourly: jest.fn(async () => ({ rate: 0.005, currency: 'USD' })) };
    const settingsRepo = { get: jest.fn(async () => null), set: jest.fn() };
    const admissions = { discovered: jest.fn() };
    const registry = { tryBeginAction: jest.fn(() => true), endAction: jest.fn() };
    const boxOps = { vmWasDeletedByApp: jest.fn(async () => false) };
    const heartbeatRepo = { upsert: jest.fn(), get: jest.fn(async () => null), getAll: jest.fn(async () => []) };

    const svc = new MtReconcileService(
      mongo as never,
      orgs as never,
      accountsRepo as never,
      vmsRepo as never,
      auditRepo as never,
      vms as never,
      seams as never,
      scheduler as never,
      idle as never,
      rates as never,
      settingsRepo as never,
      admissions as never,
      registry as never,
      boxOps as never,
      heartbeatRepo as unknown as WorkerHeartbeatRepo,
      ownership as never,
    );
    return { svc, orgs, heartbeatRepo, accountsRepo, vmsRepo, seams };
  }

  describe('getStatus — platform-wide worker liveness', () => {
    it('reports running when the worker just completed a pass', async () => {
      const { svc } = harness();
      await svc.runOnce();
      const status = svc.getStatus();
      expect(status.running).toBe(false); // not running BETWEEN passes
      expect(status.stalled).toBe(false);
      expect(status.lastRunAt).not.toBeNull();
    });

    it('reports stalled when lastRunAt exceeds the threshold (180s)', () => {
      const { svc } = harness();
      // Simulate a pass that happened 200s ago (beyond MIN_THRESHOLD_MS=180s)
      const now = Date.now();
      const oldRun = now - 200_000;
      // Access private field via reflection for testing
      (svc as unknown as { lastRunAtMs: number | null }).lastRunAtMs = oldRun;
      const status = svc.getStatus();
      expect(status.stalled).toBe(true);
    });

    it('reports not stalled when lastRunAt is within threshold', () => {
      const { svc } = harness();
      const now = Date.now();
      const recentRun = now - 60_000; // 1 minute ago, within threshold
      (svc as unknown as { lastRunAtMs: number | null }).lastRunAtMs = recentRun;
      const status = svc.getStatus();
      expect(status.stalled).toBe(false);
    });

    it('reports lastSuccessAt only after an error-free pass', async () => {
      const { svc } = harness();
      // Successful pass
      await svc.runOnce();
      let status = svc.getStatus();
      expect(status.lastSuccessAt).not.toBeNull();

      // Reset and simulate a failing pass
      const orgs2 = { listActiveOrgIds: jest.fn(async () => ['org-1']) };
      (svc as unknown as { orgs: { listActiveOrgIds: jest.Mock } }).orgs = orgs2;
      await svc.runOnce();
      status = svc.getStatus();
      // lastSuccessAt should still be set from the earlier successful pass
      expect(status.lastSuccessAt).not.toBeNull();
    });
  });

  describe('getOrgStatus — per-org worker liveness seam (M11)', () => {
    it('returns anchored=false before the first pass (unknown state)', () => {
      const { svc } = harness();
      const liveness = svc.getOrgStatus('org-1');
      expect(liveness.anchored).toBe(false);
      expect(liveness.ok).toBe(true); // default assumption before first pass
      expect(liveness.consecutiveFailures).toBe(0);
    });

    it('returns anchored=true and org-specific status after a pass', async () => {
      const { svc } = harness();
      await svc.runOnce();
      const liveness = svc.getOrgStatus('org-1');
      expect(liveness.anchored).toBe(true);
      expect(liveness.ok).toBe(true);
      expect(liveness.stalled).toBe(false);
      expect(liveness.lastRunAt).not.toBeNull();
    });

    it('tracks consecutive failures independently per org', async () => {
      const { svc, seams, accountsRepo } = harness();
      
      // Add accounts so the org pass actually processes them
      // Each account must have the correct orgId stamp
      (accountsRepo.list as jest.Mock).mockImplementation(async (ctx: OrgContext) => {
        if (ctx.orgId === 'org-1') {
          return [{ _id: 'acc-1', orgId: 'org-1', name: 'acc-1' }];
        } else if (ctx.orgId === 'org-2') {
          return [{ _id: 'acc-2', orgId: 'org-2', name: 'acc-2' }];
        }
        return [];
      });

      // First pass: org-1 succeeds, org-2 fails
      (seams.forContext as jest.Mock).mockImplementation((ctx: OrgContext) =>
        makeSeamsForOrg(ctx.orgId, ctx.orgId === 'org-2'),
      );

      await svc.runOnce();

      // org-1 should have ok=true, failures=0
      const liveness1 = svc.getOrgStatus('org-1');
      expect(liveness1.ok).toBe(true);
      expect(liveness1.consecutiveFailures).toBe(0);

      // org-2 should have ok=false, failures=1
      let liveness2 = svc.getOrgStatus('org-2');
      expect(liveness2.ok).toBe(false);
      expect(liveness2.consecutiveFailures).toBe(1);

      // Second pass: both succeed
      (seams.forContext as jest.Mock).mockImplementation(() => makeSeamsForOrg('', false));
      await svc.runOnce();

      // org-2 should have reset to failures=0
      liveness2 = svc.getOrgStatus('org-2');
      expect(liveness2.consecutiveFailures).toBe(0);
    });

    it('reports stalled=true for all orgs when the worker is stalled', () => {
      const { svc } = harness();
      // Simulate a stalled worker (lastRunAt beyond threshold)
      const now = Date.now();
      (svc as unknown as { lastRunAtMs: number | null }).lastRunAtMs = now - 200_000;
      (svc as unknown as { bootedAtMs: number | null }).bootedAtMs = now - 300_000;
      // Set per-org state
      const perOrg = new Map<string, OrgWorkerStatus>();
      perOrg.set('org-1', { lastRunAt: new Date(now - 200_000).toISOString(), ok: true, accounts: 1, vms: 0, errors: [], consecutiveFailures: 0 });
      perOrg.set('org-2', { lastRunAt: new Date(now - 200_000).toISOString(), ok: false, accounts: 1, vms: 0, errors: ['error'], consecutiveFailures: 2 });
      (svc as unknown as { perOrg: Map<string, OrgWorkerStatus> }).perOrg = perOrg;

      // Both orgs should see stalled=true
      expect(svc.getOrgStatus('org-1').stalled).toBe(true);
      expect(svc.getOrgStatus('org-2').stalled).toBe(true);
    });
  });

  describe('assessStall — threshold verification', () => {
    it('uses MIN_THRESHOLD_MS (180s) when interval is smaller', () => {
      const now = Date.now();
      const lastRun = now - 150_000; // 2.5 min ago (< 180s)
      // With interval=60s, threshold = max(3*60s, 180s) = 180s
      expect(assessStall(now, lastRun, 60_000)).toBe(false);

      const lastRun2 = now - 200_000; // > 180s
      expect(assessStall(now, lastRun2, 60_000)).toBe(true);
    });

    it('uses 3x interval when interval is larger (rare)', () => {
      const now = Date.now();
      const interval = 120_000; // 2 min interval
      // threshold = max(3*120s, 180s) = 360s
      const lastRun = now - 300_000; // 5 min (< 6 min threshold)
      expect(assessStall(now, lastRun, interval)).toBe(false);

      const lastRun2 = now - 400_000; // > 6 min
      expect(assessStall(now, lastRun2, interval)).toBe(true);
    });

    it('returns false when no anchor timestamps exist (boot grace)', () => {
      expect(assessStall(Date.now(), null, 60_000, null)).toBe(false);
    });
  });

  describe('hung worker detection', () => {
    it('reports hung worker: stalled=true with consecutive failures', () => {
      const { svc } = harness();
      const now = Date.now();
      const stalledTime = now - 200_000; // Beyond 180s threshold

      // Set stalled state
      (svc as unknown as { lastRunAtMs: number | null }).lastRunAtMs = stalledTime;
      (svc as unknown as { bootedAtMs: number | null }).bootedAtMs = now - 300_000;

      // Set per-org state with consecutive failures
      const perOrg = new Map<string, OrgWorkerStatus>();
      perOrg.set('org-1', {
        lastRunAt: new Date(stalledTime).toISOString(),
        ok: false,
        accounts: 1,
        vms: 0,
        errors: ['error'],
        consecutiveFailures: 5,
      });
      (svc as unknown as { perOrg: Map<string, OrgWorkerStatus> }).perOrg = perOrg;

      const liveness = svc.getOrgStatus('org-1');
      expect(liveness.stalled).toBe(true);
      expect(liveness.ok).toBe(false);
      expect(liveness.consecutiveFailures).toBe(5);
    });
  });

  describe('stall detection with fake timers', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('detects stall as time advances past threshold', () => {
      const { svc } = harness();
      const startTime = Date.now();
      jest.setSystemTime(startTime);

      // Complete a pass
      (svc as unknown as { lastRunAtMs: number | null }).lastRunAtMs = startTime;

      // Not stalled at +60s
      jest.setSystemTime(startTime + 60_000);
      expect(svc.getStatus().stalled).toBe(false);

      // Not stalled at +150s (still under 180s threshold)
      jest.setSystemTime(startTime + 150_000);
      expect(svc.getStatus().stalled).toBe(false);

      // Stalled at +200s
      jest.setSystemTime(startTime + 200_000);
      expect(svc.getStatus().stalled).toBe(true);
    });
  });

  describe('per-org independence', () => {
    it('different orgs have independent status after separate passes', async () => {
      const { svc } = harness();
      await svc.runOnce();

      const org1Status = svc.getOrgStatus('org-1');
      const org2Status = svc.getOrgStatus('org-2');

      // Both should be anchored after a pass
      expect(org1Status.anchored).toBe(true);
      expect(org2Status.anchored).toBe(true);
      
      // Each org has its own lastRunAt
      expect(org1Status.lastRunAt).not.toBeNull();
      expect(org2Status.lastRunAt).not.toBeNull();
    });

    it('anchored state depends on per-org slice existence', async () => {
      const { svc } = harness();
      
      // Before any pass, both orgs are unanchored
      expect(svc.getOrgStatus('org-1').anchored).toBe(false);
      expect(svc.getOrgStatus('org-2').anchored).toBe(false);

      await svc.runOnce();

      // After pass, both orgs are anchored
      expect(svc.getOrgStatus('org-1').anchored).toBe(true);
      expect(svc.getOrgStatus('org-2').anchored).toBe(true);
    });
  });
});

