import { MtHealthController } from './mt-health.controller';
import type { MtReconcileService } from '../mt-reconcile/mt-reconcile.service';

/**
 * The public `/health` liveness probe MUST hit MONGO, not Postgres (L4 BLOCKER-3 — `/health` is re-pointed off the
 * legacy Prisma `$queryRaw SELECT 1` onto a Mongo reachability check). These tests prove the probe reads
 * MongoService.isConnected() and NEVER touches Prisma — and that the response shape is stable.
 */
describe('MtHealthController.check — the Postgres-free liveness probe', () => {
  function harness(opts: { connected: boolean; reconcile?: MtReconcileService }) {
    const mongo = { isConnected: jest.fn().mockReturnValue(opts.connected) };
    const systemHealth = { get: jest.fn() };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ctrl = new MtHealthController(mongo as any, systemHealth as any, opts.reconcile as any);
    return { ctrl, mongo, systemHealth };
  }

  it('probes Mongo (not Postgres): connected → { status: ok, db: up }', () => {
    const { ctrl, mongo } = harness({ connected: true });
    const res = ctrl.check();
    expect(mongo.isConnected).toHaveBeenCalledTimes(1); // the DB probe IS the Mongo reachability check
    expect(res.status).toBe('ok');
    expect(res.db).toBe('up');
    expect(typeof res.time).toBe('string');
  });

  it('Mongo down → { status: degraded, db: down } (never a throw — the proxy still gets a 200 shape)', () => {
    const { ctrl } = harness({ connected: false });
    const res = ctrl.check();
    expect(res.status).toBe('degraded');
    expect(res.db).toBe('down');
  });

  it('the liveness path does not depend on the system-health service (fast, no fleet read)', () => {
    const { ctrl, systemHealth } = harness({ connected: true });
    ctrl.check();
    expect(systemHealth.get).not.toHaveBeenCalled();
  });

  it('response shape includes db, status, time (stable base contract)', () => {
    const { ctrl } = harness({ connected: true });
    const res = ctrl.check();
    expect(res.db).toBeDefined();
    expect(res.status).toBeDefined();
    expect(res.time).toBeDefined();
  });

  it('includes worker liveness when reconcile service is available', () => {
    const reconcile = {
      getStatus: jest.fn().mockReturnValue({
        running: true,
        stalled: false,
        lastRunAt: '2024-01-01T00:00:00.000Z',
        lastRunOk: true,
        lastSuccessAt: '2024-01-01T00:00:00.000Z',
        orgs: 2,
        accounts: 3,
        vms: 10,
        errors: [],
      }),
    };
    const { ctrl, mongo } = harness({ connected: true, reconcile: reconcile as unknown as MtReconcileService });
    const res = ctrl.check();
    expect(mongo.isConnected).toHaveBeenCalled();
    expect(reconcile.getStatus).toHaveBeenCalled();
    expect(res.worker).toBeDefined();
    expect(res.worker?.status).toBe('running');
    expect(res.worker?.lastRunAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.worker?.orgs).toBe(2);
  });

  it('reports stalled worker status when stalled', () => {
    const reconcile = {
      getStatus: jest.fn().mockReturnValue({
        running: false,
        stalled: true,
        lastRunAt: '2024-01-01T00:00:00.000Z',
        lastRunOk: false,
        lastSuccessAt: null,
        orgs: 1,
        accounts: 0,
        vms: 0,
        errors: [],
      }),
    };
    const { ctrl } = harness({ connected: true, reconcile: reconcile as unknown as MtReconcileService });
    const res = ctrl.check();
    expect(res.worker?.status).toBe('stalled');
  });

  it('reports not-started when worker is not running and not stalled', () => {
    const reconcile = {
      getStatus: jest.fn().mockReturnValue({
        running: false,
        stalled: false,
        lastRunAt: null,
        lastRunOk: false,
        lastSuccessAt: null,
        orgs: 0,
        accounts: 0,
        vms: 0,
        errors: [],
      }),
    };
    const { ctrl } = harness({ connected: true, reconcile: reconcile as unknown as MtReconcileService });
    const res = ctrl.check();
    expect(res.worker?.status).toBe('not-started');
  });

  it('omits worker field when reconcile service is not injected (backward compatible)', () => {
    const { ctrl } = harness({ connected: true });
    const res = ctrl.check();
    expect(res.worker).toBeUndefined();
    // Verify backward compatibility: exactly the base keys when no reconcile service
    expect(Object.keys(res).sort()).toEqual(['db', 'status', 'time']);
  });
});
