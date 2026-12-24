import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { ACCOUNTS_SEAMS } from '../src/org/mt-accounts/mt-accounts.service';
import { AccountAccessWatchService, ACCESS_WATCH_EVERY_MS } from '../src/org/mt-accounts/account-access-watch.service';
import { tenantCollectionName } from '../src/org/org-store';
import { requiredCapability } from '../../contracts/src/azure-permission-model';

/**
 * The access watch end to end (owner decision D2 = SELF, 2026-09-19): the real module graph, real Mongo, and a
 * STUBBED Azure seam — the only thing replaced is the network, so no call leaves this machine.
 *
 * What it proves that the unit tests cannot: the watch resolves in the composition root, its record survives a real
 * round-trip (the generation filter matches a document that has no generation field), the first pass leaves no trace,
 * and a permission the customer removes reaches the Notifications feed as one sentence.
 */
const PW = 'Sup3r-Secret-Pw!';
const OWNER = { username: 'watch-owner', password: PW };

describe('Access watch (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;
  /** What the stubbed Azure answers for "may we start and stop machines?" — flipped by the test. */
  let powerDecision: 'Allowed' | 'NotAllowed' = 'Allowed';

  const stubSeams = {
    forContext: () => ({
      identity: { credentialFor: async () => ({ provider: 'azure', tokenCredential: { getToken: async () => ({ token: 't', expiresOnTimestamp: Date.now() + 3600_000 }) }, expiresAt: null }) },
      inventory: {
        listManagedBoxes: async () => [],
        // The POWER bundle's own request is answered with `powerDecision`; every other bundle is allowed.
        checkAccess: async (_ref: unknown, actions: string[]) => {
          const power = [...requiredCapability('power').actions];
          const isPower = actions.length === power.length && power.every((a) => actions.includes(a));
          return actions.map((a) => ({ actionId: a, accessDecision: isPower ? powerDecision : 'Allowed' }));
        },
      },
      cost: { managedSliceMtd: async () => ({ status: 'ok', actual: 0, currency: 'USD' }) },
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ACCOUNTS_SEAMS).useValue(stubSeams)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, OWNER.username, await AuthService.hash(PW), 'operator');
  }, 60000);
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  it('first pass records a baseline silently; a removed permission then reaches Notifications once', async () => {
    if (!mongoOn) return;
    const agent = request.agent(app.getHttpServer());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(OWNER).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Watch Org' }).expect(201)).body.orgId as string;
    await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send({
      name: 'acme-prod', subscriptionId: '11111111-2222-3333-4444-555555555555',
      azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555',
      clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
    }).expect(201);

    const watch = app.get(AccountAccessWatchService);
    const auditColl = app.get(MongoService).tenantDbForOrgStore().collection(tenantCollectionName(orgId, 'audit'));
    const accountColl = app.get(MongoService).tenantDbForOrgStore().collection(tenantCollectionName(orgId, 'accounts'));
    const accessRows = () => auditColl.countDocuments({ action: { $regex: '^account-(access|recheck)' } });
    const t0 = Date.now();

    const first = await watch.runOnce(t0);
    expect(first.checked).toBeGreaterThanOrEqual(1);
    expect(await accessRows()).toBe(0); // the baseline is not news, and the quiet recheck wrote no row either
    // The watch schedules from probe completion, which is later than the pass's start.
    // Drive the persisted boundary rather than assuming the probe completed within 1 ms.
    const baseline = await accountColl.findOne({ orgId, name: 'acme-prod' });
    expect(baseline?.accessWatch?.at).toBeInstanceOf(Date);
    const baselineAt = (baseline!.accessWatch.at as Date).getTime();
    expect(baselineAt).toBeGreaterThanOrEqual(t0);

    const early = await watch.runOnce(baselineAt + 60_000);
    expect(early.due).toBe(0); // watched a minute ago — not due again yet
    expect((await watch.runOnce(baselineAt + ACCESS_WATCH_EVERY_MS - 1)).due).toBe(0);

    powerDecision = 'NotAllowed'; // the customer's administrator removes start/stop from our role
    const later = await watch.runOnce(baselineAt + ACCESS_WATCH_EVERY_MS);
    expect(later.changed).toBeGreaterThanOrEqual(1);
    expect(await auditColl.countDocuments({ action: 'account-access-changed' })).toBe(1);

    const notes = (await agent.get('/api/mt/notifications').expect(200)).body as { kind: string; text: string }[];
    expect(notes).toContainEqual(expect.objectContaining({
      kind: 'health', text: 'acme-prod: Azure access changed — no longer permitted: starting and stopping machines',
    }));

    const changedBaseline = await accountColl.findOne({ orgId, name: 'acme-prod' });
    await watch.runOnce((changedBaseline!.accessWatch.at as Date).getTime() + ACCESS_WATCH_EVERY_MS); // unchanged since → nothing new
    expect(await auditColl.countDocuments({ action: 'account-access-changed' })).toBe(1);
  });
});
