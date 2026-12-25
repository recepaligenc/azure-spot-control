import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../src/mongo/mongo.service';
import { WorkerHeartbeatRepo } from '../src/org/worker-heartbeat/worker-heartbeat.repo';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { assertMongoIfRequired } from './mongo-guard';

/** Actual Mongo persistence across closed/reopened clients and newly constructed workers; Azure is never called. */
describe('LIV-P1-001 persisted heartbeat restart round trip', () => {
  let mongo: MongoService;
  let available = true;
  const workers: MtReconcileService[] = [];
  const orgId = 'heartbeat-restart-org';
  const lastSuccessAt = '2026-01-01T00:00:00.000Z';

  function worker(repo: WorkerHeartbeatRepo, list: () => Promise<string[]>) {
    const accounts = { list: jest.fn(async (): Promise<never[]> => { throw new Error('Expected isolated account-read failure'); }) };
    const svc = new MtReconcileService(
      mongo, { listActiveOrgIds: list } as never, accounts as never,
      {} as never, {} as never, {} as never,
      { forContext: () => { throw new Error('No provider calls allowed in heartbeat restart test'); } } as never,
      new SchedulerRegistry(), {} as never, {} as never, { get: async () => null } as never,
      {} as never, {} as never, {} as never, repo, { sweepStale: async () => 0 } as never,
    );
    workers.push(svc);
    return { svc, accounts };
  }

  beforeAll(async () => {
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_heartbeat_restart`;
    mongo = new MongoService();
    try { await mongo.onModuleInit(); available = mongo.isConnected(); } catch { available = false; }
    assertMongoIfRequired(available);
    if (available) await mongo.tenantDbForOrgStore().dropDatabase();
  });

  afterAll(async () => {
    for (const w of workers) await w.onModuleDestroy();
    if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  it('restores a failed observation before the first pass, increments it on failure and resets only on a clean pass', async () => {
    if (!available) return;
    const firstRepo = new WorkerHeartbeatRepo(mongo);
    await firstRepo.upsert(orgId, { lastRunAt: lastSuccessAt, lastSuccessAt, consecutiveFailures: 4 });
    const first = worker(firstRepo, async () => [orgId]);
    await first.svc.runOnce();
    const saved = (await firstRepo.get(orgId))!;
    expect(saved.consecutiveFailures).toBe(5);
    expect(saved.lastSuccessAt).toBe(lastSuccessAt);
    await first.svc.onModuleDestroy();
    await mongo.onApplicationShutdown();

    mongo = new MongoService();
    await mongo.onModuleInit();
    const secondRepo = new WorkerHeartbeatRepo(mongo);
    const read = jest.spyOn(secondRepo, 'getAll');
    let enter!: () => void;
    let release!: (ids: string[]) => void;
    const entered = new Promise<void>(r => { enter = r; });
    const gate = new Promise<string[]>(r => { release = r; });
    const second = worker(secondRepo, async () => { enter(); return gate; });
    const priorEnv = process.env.NODE_ENV;
    let boot: Promise<void>;
    try {
      process.env.NODE_ENV = 'development';
      boot = second.svc.onApplicationBootstrap();
    } finally {
      if (priorEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = priorEnv;
    }
    try {
      await boot;
      await entered;
      expect(second.svc.getOrgStatus(orgId)).toMatchObject({ ok: false, consecutiveFailures: 5, lastRunAt: saved.lastRunAt, anchored: true });
      expect(second.svc.getOrgStatus('another-org').anchored).toBe(false);
      release([orgId]);
      // Join the actual pass through its shutdown drain before inspecting persisted output.
      await second.svc.onModuleDestroy();
      expect((await secondRepo.get(orgId))?.consecutiveFailures).toBe(6);
      expect((await secondRepo.get(orgId))?.lastSuccessAt).toBe(lastSuccessAt);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      release([]);
      await second.svc.onModuleDestroy();
    }
    const clean = worker(new WorkerHeartbeatRepo(mongo), async () => [orgId]);
    clean.accounts.list.mockResolvedValue([]);
    await clean.svc.runOnce();
    const restored = (await secondRepo.get(orgId))!;
    expect(restored.consecutiveFailures).toBe(0);
    expect(restored.lastSuccessAt).toBe(restored.lastRunAt);
    expect(clean.svc.getOrgStatus(orgId).ok).toBe(true);
  });
});
