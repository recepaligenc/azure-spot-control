import { Logger } from '@nestjs/common';
import { OwnershipSettlementService } from '../org/ownership/ownership-settlement.service';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MtEventDrainService } from '../mt-events/mt-event-drain.service';
import { AccountAccessWatchService } from '../org/mt-accounts/account-access-watch.service';
import { MtBudgetAlertService } from '../org/mt-alerts/mt-alerts.module';
import { MtCostAnomalyService } from '../org/mt-cost/mt-cost-anomaly.service';
import { MtCostFinalizerService } from '../org/mt-cost/mt-cost-finalizer.service';
import { MtCostSnapshotService } from '../org/mt-cost/mt-cost-snapshot.service';
import { HostClaimSweeperService } from '../org/mt-domains/host-claim-sweeper.service';
import { OutboxRelayService } from '../org/mt-domains/outbox-relay.service';
import { OutboxBacklogWatcherService } from '../org/mt-domains/outbox-backlog.watcher';
import { ReleaseResidueSweeperService } from '../org/mt-domains/release-residue-sweeper.service';
import { ObservabilityEvaluatorService } from '../org/mt-observability/observability-evaluator.service';
import { ExpressRecoveryService } from '../org/mt-onboarding/express-recovery.service';
import { BoxOperationsRetrySweep } from '../org/mt-vms/box-operations-retry';

/**
 * Shutdown drain for every background worker (finding OCT-R1-04, worklist `shutdown-worker-drain`).
 *
 * `app.close()` runs every `onModuleDestroy`, then the HTTP dispose, then `MongoService.onApplicationShutdown`, which
 * closes the platform client. A worker whose destroy hook only cleared its timer let a pass that was ALREADY running
 * write after that close. Invariant, per worker: `onModuleDestroy` does not resolve while a pass is in flight, and no
 * pass starts after it.
 *
 * The first awaited call of each worker's pass is the suspension point (a barrier), so "the pass is in flight" is a
 * state the test holds, not a race it hopes to win. Every worker is built with its real class and fakes for its seams.
 */

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

interface Harness {
  /** Starts one pass (resolves when that pass ends). */
  run: () => Promise<unknown>;
  /** The worker's destroy hook, exactly as Nest calls it. */
  destroy: () => unknown;
  /** How many times the pass reached its first awaited call (= passes actually started). */
  entered: () => number;
  /** Suspends every pass at its first awaited call until `release()`. */
  release: () => void;
}

/** When set, the suspended seam call FAILS on release, so the pass ends by an exception instead of normally. */
let failOnRelease = false;

function suspension(): { hold: () => Promise<void>; release: () => void; entered: () => number } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let n = 0;
  return {
    hold: async () => {
      n += 1;
      await gate;
      if (failOnRelease) throw new Error('seam failed while the pass was in flight');
    },
    release,
    entered: () => n,
  };
}

const connected = { isConnected: () => true };

const WORKERS: Array<[string, () => Harness]> = [
  ['OutboxRelayService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new OutboxRelayService({} as never, connected as never, orgs as never, new SchedulerRegistry(),
      { publish: async () => { throw Error('no events'); }, close: async () => {} }, { enabled: true, intervalMs: 2000, brokers: [] });
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['MtCostSnapshotService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new MtCostSnapshotService(orgs as never, {} as never, new SchedulerRegistry(), {} as never);
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['MtCostAnomalyService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new MtCostAnomalyService(orgs as never, {} as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['MtCostFinalizerService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new MtCostFinalizerService(orgs as never, {} as never, {} as never, {} as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['MtBudgetAlertService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new MtBudgetAlertService(orgs as never, {} as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['ObservabilityEvaluatorService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new ObservabilityEvaluatorService(connected as never, orgs as never, {} as never, {} as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['AccountAccessWatchService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new AccountAccessWatchService(connected as never, orgs as never, {} as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['OwnershipSettlementService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new OwnershipSettlementService(connected as never, orgs as never, {} as never, {} as never, {} as never, {} as never, {} as never, new SchedulerRegistry(), {} as never);
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['HostClaimSweeperService', () => {
    const s = suspension();
    const hosts = { listStale: async () => { await s.hold(); return []; } };
    const w = new HostClaimSweeperService(connected as never, hosts as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['ReleaseResidueSweeperService', () => {
    const s = suspension();
    const orgs = { listOrgIdsPage: async () => { await s.hold(); return []; } };
    const w = new ReleaseResidueSweeperService(connected as never, orgs as never, {} as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['OutboxBacklogWatcherService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new OutboxBacklogWatcherService(connected as never, orgs as never, {} as never, new SchedulerRegistry(), { warnAgeMs: 1, warnDepth: 1 });
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['BoxOperationsRetrySweep', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new BoxOperationsRetrySweep(connected as never, orgs as never, {} as never, {} as never, {} as never);
    return { run: () => w.sweepOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['MtEventDrainService', () => {
    const s = suspension();
    const orgs = { listActiveOrgIds: async () => { await s.hold(); return []; } };
    const w = new MtEventDrainService(connected as never, orgs as never, {} as never, {} as never, new SchedulerRegistry());
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
  ['ExpressRecoveryService', () => {
    const s = suspension();
    const orgs = { listOrgIdsPage: async () => { await s.hold(); return []; } };
    const w = new ExpressRecoveryService(orgs as never, {} as never);
    return { run: () => w.runOnce(), destroy: () => w.onModuleDestroy(), entered: s.entered, release: s.release };
  }],
];

describe('background workers drain their in-flight pass on shutdown', () => {
  beforeAll(() => Logger.overrideLogger(false));
  afterEach(() => { failOnRelease = false; });
  afterAll(() => Logger.overrideLogger(['log', 'warn', 'error']));

  it.each(WORKERS)('%s: onModuleDestroy awaits a suspended in-flight pass and starts none afterwards', async (_name, build) => {
    const h = build();

    const pass = h.run();
    await flush();
    expect(h.entered()).toBe(1); // the pass is genuinely in flight, suspended at its first awaited call

    let destroyed = false;
    const destroy = Promise.resolve(h.destroy()).then(() => { destroyed = true; });
    await flush();
    expect(destroyed).toBe(false); // shutdown must NOT proceed while the pass could still write

    h.release();
    await pass;
    await destroy;
    expect(destroyed).toBe(true);

    await h.run(); // a tick (or an uncleared boot timer) firing after shutdown began
    await flush();
    expect(h.entered()).toBe(1); // ...starts nothing
  });

  it.each(WORKERS)('%s: onModuleDestroy resolves at once when no pass is running', async (_name, build) => {
    const h = build();
    await expect(Promise.resolve(h.destroy())).resolves.toBeUndefined();
  });

  it.each(WORKERS)('%s: a pass that FAILS while in flight still ends the drain, and onModuleDestroy does not reject', async (_name, build) => {
    failOnRelease = true;
    const h = build();

    const pass = h.run().catch(() => undefined); // each worker logs its own failure; some rethrow — either is fine here
    await flush();
    expect(h.entered()).toBe(1);

    let destroyed = false;
    const destroy = Promise.resolve(h.destroy()).then(() => { destroyed = true; });
    await flush();
    expect(destroyed).toBe(false);

    h.release();
    await pass;
    await expect(destroy).resolves.toBeUndefined();
    expect(destroyed).toBe(true);
  });
});
