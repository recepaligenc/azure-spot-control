import { isLocalTestMongo } from './mongo-guard';
process.env.REQUIRE_2FA = 'false';
process.env.AUTH_SSO_ENABLED = 'false';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MongoClient } from 'mongodb';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { ApiSessionStore } from '../src/auth/api-session-store.service';
import { MongoService } from '../src/mongo/mongo.service';
import { MtCostSnapshotService } from '../src/org/mt-cost/mt-cost-snapshot.service';
import { OrgService } from '../src/org/org.service';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';

/**
 * Graceful shutdown hooks e2e tests.
 *
 * Verifies that:
 * 1. NestJS shutdown hooks are enabled and trigger onModuleDestroy/onApplicationShutdown
 * 2. MongoDB connections close cleanly
 * 3. Reconcile worker stops gracefully; app.close() waits for a SUSPENDED in-flight pass of the reconcile worker and of
 *    a `common/in-flight` worker, and the platform client stays open until that pass has ended (barrier test)
 * 4. Session store closes properly
 * 5. The platform Mongo client closes only AFTER the HTTP server has finished closing (ORDER, not just "closed")
 */
/** Lets already-queued continuations (and a short real delay for the HTTP close) run, so "still pending" is measured. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
};

describe('graceful shutdown hooks', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    jest.restoreAllMocks();
  });

  it('finishes closing session Mongo before starting platform Mongo close on app.close()', async () => {
    const local = isLocalTestMongo();
    const ci = process.env.CI === 'true' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '') && /^mongodb:\/\/(localhost|127\.0\.0\.1):27017\//.test(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || !(local || ci)) throw new Error('Use the isolated e2e.sh or CI test Mongo job');

    const staticConnect = jest.spyOn(MongoClient, 'connect');
    const closed: MongoClient[] = [];
    const closeEvents: { client: MongoClient; phase: string }[] = [];
    const originalClose = MongoClient.prototype.close;
    jest.spyOn(MongoClient.prototype, 'close').mockImplementation(async function (this: MongoClient, ...args) {
      closeEvents.push({ client: this, phase: 'start' });
      await originalClose.apply(this, args);
      closed.push(this);
      closeEvents.push({ client: this, phase: 'end' });
    });

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();

    expect(staticConnect).toHaveBeenCalledTimes(1);
    const sessionClient = await staticConnect.mock.results[0].value as MongoClient;

    const owner = app.get(ApiSessionStore);
    const store = owner.getStore();
    await new Promise<void>((resolve, reject) => store.get('shutdown-missing-session', error => error ? reject(error) : resolve()));

    const mongoService = app.get(MongoService);
    expect(await mongoService.tenantDbForOrgStore().command({ ping: 1 })).toMatchObject({ ok: 1 });
    expect(closed).toHaveLength(0);

    await app.close();
    app = undefined;

    // Both the platform MongoService client and the session store client should be closed
    expect(closed.filter(client => client === sessionClient)).toHaveLength(1);
    expect(closed.filter(client => client !== sessionClient)).toHaveLength(1);
    const platformClient = closed.find(client => client !== sessionClient)!;
    expect(closeEvents).toEqual([
      { client: sessionClient, phase: 'start' },
      { client: sessionClient, phase: 'end' },
      { client: platformClient, phase: 'start' },
      { client: platformClient, phase: 'end' },
    ]);
  });

  it('closes the platform Mongo client only AFTER the HTTP server has finished closing', async () => {
    const local = isLocalTestMongo();
    const ci = process.env.CI === 'true' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '') && /^mongodb:\/\/(localhost|127\.0\.0\.1):27017\//.test(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || !(local || ci)) throw new Error('Use the isolated e2e.sh or CI test Mongo job');

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1'); // a really listening server, so the HTTP close is the real one

    // Nest closes a real-world app as: onModuleDestroy hooks -> beforeApplicationShutdown -> dispose() (HTTP close,
    // waits for in-flight requests) -> onApplicationShutdown. In-flight requests can still use Mongo until the HTTP
    // close has finished, so the platform client must not close before it.
    const events: string[] = [];
    const adapter = app.getHttpAdapter();
    const originalHttpClose = adapter.close.bind(adapter);
    jest.spyOn(adapter, 'close').mockImplementation(async (...args: []) => {
      events.push('http-close-start');
      await originalHttpClose(...args);
      await new Promise(resolve => setTimeout(resolve, 50)); // make "finished" strictly later than "started"
      events.push('http-close-end');
    });

    const platformClient = (app.get(MongoService) as unknown as { client: MongoClient }).client;
    expect(platformClient).toBeInstanceOf(MongoClient);
    const originalMongoClose = platformClient.close.bind(platformClient);
    jest.spyOn(platformClient, 'close').mockImplementation(async (...args: []) => {
      events.push('mongo-close-start');
      await originalMongoClose(...args);
      events.push('mongo-close-end');
    });

    await app.close();
    app = undefined;

    expect(events).toEqual(['http-close-start', 'http-close-end', 'mongo-close-start', 'mongo-close-end']);
  });

  it('stops the reconcile worker gracefully when no pass is running', async () => {
    const local = isLocalTestMongo();
    const ci = process.env.CI === 'true' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '') && /^mongodb:\/\/(localhost|127\.0\.0\.1):27017\//.test(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || !(local || ci)) throw new Error('Use the isolated e2e.sh or CI test Mongo job');

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();

    const reconcile = app.get(MtReconcileService);
    // In test mode, the worker doesn't auto-start (see onApplicationBootstrap)
    expect(reconcile.getStatus().running).toBe(false);

    // Trigger a manual pass to verify the stopping flag works
    await reconcile.runOnce();
    expect(reconcile.getStatus().running).toBe(false);

    // Close should complete without hanging
    await app.close();
    app = undefined;
  });

  /**
   * The workers whose in-flight pass must finish BEFORE the platform Mongo client closes. Each is suspended at its first
   * awaited call (`OrgService.listActiveOrgIds`), which is a seam both workers use, so "a pass is in flight" is a state
   * the test holds rather than a race it hopes to win. MtReconcileService drains through its own `currentRun`;
   * MtCostSnapshotService through `common/in-flight` (finding OCT-R1-04, the review's mt-cost-snapshot demonstration).
   */
  it.each([
    ['MtReconcileService', MtReconcileService],
    ['MtCostSnapshotService', MtCostSnapshotService],
  ] as const)('%s: app.close() waits for a suspended in-flight pass, and the platform client stays open until it ends', async (_name, workerClass) => {
    const local = isLocalTestMongo();
    const ci = process.env.CI === 'true' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '') && /^mongodb:\/\/(localhost|127\.0\.0\.1):27017\//.test(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || !(local || ci)) throw new Error('Use the isolated e2e.sh or CI test Mongo job');

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();

    const worker = app.get(workerClass as never) as { runOnce(): Promise<unknown> };
    const mongoService = app.get(MongoService);
    const platformClient = (mongoService as unknown as { client: MongoClient }).client;
    expect(platformClient).toBeInstanceOf(MongoClient);

    // What happened, in the order it happened. The assertions below read this record, not timing.
    const events: string[] = [];
    let passDone = false;
    let passDoneWhenClientClosed: boolean | undefined;
    const originalMongoClose = platformClient.close.bind(platformClient);
    jest.spyOn(platformClient, 'close').mockImplementation(async (...args: []) => {
      passDoneWhenClientClosed = passDone;
      events.push('mongo-close-start');
      await originalMongoClose(...args);
      events.push('mongo-close-end');
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    jest.spyOn(app.get(OrgService), 'listActiveOrgIds').mockImplementation(async () => {
      entered = true;
      events.push('pass-suspended');
      await gate;
      events.push('pass-resumed');
      return [];
    });

    let closeResolved = false;
    let closing: Promise<void> | undefined;
    try {
      // 1. A pass is genuinely in flight, suspended on the barrier.
      const pass = worker.runOnce().then(() => { passDone = true; events.push('pass-done'); });
      await flush();
      expect(entered).toBe(true);
      expect(passDone).toBe(false);

      // 2. Shutdown starts and must NOT finish while that pass could still write.
      closing = app.close().then(() => { closeResolved = true; events.push('close-resolved'); });
      app = undefined; // `closing` owns the close from here; afterEach must not close a second time
      await flush();
      expect(closeResolved).toBe(false);
      expect(events).not.toContain('mongo-close-start');
      // ...and the platform client is demonstrably still usable, not merely "not yet closed".
      expect(await mongoService.tenantDbForOrgStore().command({ ping: 1 })).toMatchObject({ ok: 1 });

      // 3. Release the pass: it completes first, only then does the client close, only then does close() resolve.
      release();
      await pass;
      await closing;
      expect(passDoneWhenClientClosed).toBe(true);
      expect(events).toEqual(['pass-suspended', 'pass-resumed', 'pass-done', 'mongo-close-start', 'mongo-close-end', 'close-resolved']);
    } finally {
      release(); // a failed assertion must not leave a suspended pass or a pending close behind
      await closing?.catch(() => undefined);
    }
  });
});
