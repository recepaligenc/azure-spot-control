import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { UserStore } from '../src/users/user-store.service';

/**
 * The activity feed names WHO did something (2026-09-19).
 *
 * An audit row stores the actor's user id, and the Activity screen printed it raw — "who changed the budget?" was
 * answered with `u3f9c…`. The feed now resolves user ids to usernames. This runs against real Mongo because the two
 * things a unit test cannot see are exactly the ones that matter here: the budget route stores the actor as
 * `user:<id>` (the other writers store the bare id), and the lookup is one `$in` query over the registry users.
 */
const PW = 'Sup3r-Secret-Pw!';
const OWNER = { username: 'mtact-owner', password: PW };

describe('Activity feed actor names (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
    }
    await seedUser(app, OWNER.username, await AuthService.hash(PW), 'operator');
  }, 60000);

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(app.getHttpServer());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }

  it('a budget change shows the person who made it, not their stored id, with an ISO time', async () => {
    if (!mongoOn) return;
    const o = await login(OWNER);
    await o.agent.post('/api/orgs').set('x-csrf-token', o.csrf).send({ name: 'Org Activity' }).expect(201);
    await o.agent.put('/api/mt/budget').set('x-csrf-token', o.csrf).send({ target: 250, thresholdPct: 80 }).expect(200);

    const rows = (await o.agent.get('/api/mt/activity').expect(200)).body as { actor: string; action: string; at: string }[];
    const row = rows.find((r) => r.action === 'budget-set');
    expect(row).toBeDefined();
    expect(row!.actor).toBe(OWNER.username);
    const user = await app.get(UserStore).findByUsername(OWNER.username);
    expect(row!.actor).not.toContain(user!._id); // the stored form (`user:<id>`) is no longer what the screen gets
    expect(new Date(row!.at).toISOString()).toBe(row!.at); // an instant, which the screen renders relative
  });

  it('the name lookup returns one name per known user id; a repeated, unknown or non-user id adds nothing', async () => {
    if (!mongoOn) return;
    const users = app.get(UserStore);
    const owner = await users.findByUsername(OWNER.username);
    const names = await users.usernamesByIds([owner!._id, owner!._id, 'uffffffffffffffffffffffff', 'system:reconcile']);
    expect([...names.entries()]).toEqual([[owner!._id, OWNER.username]]);
    expect(await users.usernamesByIds([])).toEqual(new Map());
  });
});
