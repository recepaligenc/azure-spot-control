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

describe('actual Mongo API session store lifecycle', () => {
  let app: INestApplication | undefined;
  afterEach(async () => { await app?.close(); app = undefined; jest.restoreAllMocks(); });
  it('awaits both independently owned Mongo clients when a full application is closed', async () => {
    const local = isLocalTestMongo();
    const ci = process.env.CI === 'true' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '') && /^mongodb:\/\/(localhost|127\.0\.0\.1):27017\//.test(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || !(local || ci)) throw new Error('Use the isolated e2e.sh or CI test Mongo job');
    const staticConnect = jest.spyOn(MongoClient, 'connect');
    const closed: MongoClient[] = [], originalClose = MongoClient.prototype.close;
    jest.spyOn(MongoClient.prototype, 'close').mockImplementation(async function (this: MongoClient, ...args) {
      await originalClose.apply(this, args); closed.push(this);
    });
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    expect(staticConnect).toHaveBeenCalledTimes(1);
    const sessionClient = await staticConnect.mock.results[0].value as MongoClient;
    const owner = app.get(ApiSessionStore), store = owner.getStore();
    await new Promise<void>((resolve, reject) => store.get('lifecycle-missing-session', error => error ? reject(error) : resolve()));
    expect(await app.get(MongoService).tenantDbForOrgStore().command({ ping: 1 })).toMatchObject({ ok: 1 });
    expect(closed).toHaveLength(0);
    await app.close();
    expect(closed.filter(client => client === sessionClient)).toHaveLength(1);
    expect(closed.filter(client => client !== sessionClient)).toHaveLength(1);
    await owner.onApplicationShutdown(); expect(closed).toHaveLength(2);
  });
});
