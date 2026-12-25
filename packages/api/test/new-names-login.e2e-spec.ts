import { Test } from '@nestjs/testing';
import { MongoClient } from 'mongodb';
import { AppModule } from '../src/app.module';
import { AllowedNames } from '../src/azure/ownership-names';
import { API_DB_USER } from '../src/mongo/api-login';
import { MongoService } from '../src/mongo/mongo.service';
import { MtAccountsService } from '../src/org/mt-accounts/mt-accounts.service';
import { CloudConnectionsService } from '../src/org/mt-cloud-connections/cloud-connections.service';
import { MtDomainsService } from '../src/org/mt-domains/mt-domains.service';
import { ExpressConnectService } from '../src/org/mt-onboarding/express-connect.service';
import { NewNamesGuard } from '../src/org/new-names/new-names.guard';
import { assertMongoIfRequired } from './mongo-guard';

/** What only a real database and the real application graph can show about the guard (OSS-P2-005 wave 4 step 2). */
describe('the guard reads the login and the mark from a real database', () => {
  const uri = process.env.MONGO_URI ?? '', baseDb = process.env.MONGO_DB ?? '', DB = `${baseDb}_login`;
  const PASSWORD = 'made-up-e2e-value';
  const saved = { db: process.env.MONGO_DB, password: process.env.MONGO_PASSWORD };
  let admin: MongoClient | undefined;
  const open: MongoService[] = [];

  beforeAll(async () => {
    // Its own namespace, derived from the worker's: this suite creates a database user and drops the database.
    if (!uri || !/^idlezero_(e2e|test)/.test(baseDb)) { assertMongoIfRequired(false); return; }
    admin = await new MongoClient(uri).connect();
    await admin.db(DB).command({ createUser: API_DB_USER, pwd: PASSWORD, roles: ['readWrite'] });
  }, 60_000);

  afterEach(async () => {
    while (open.length) await open.pop()!.onApplicationShutdown();
    process.env.MONGO_DB = saved.db;
    if (saved.password === undefined) delete process.env.MONGO_PASSWORD; else process.env.MONGO_PASSWORD = saved.password;
  });
  afterAll(async () => {
    if (!admin) return;
    await admin.db(DB).command({ dropUser: API_DB_USER });
    await admin.db(DB).dropDatabase();
    await admin.close();
  });

  async function guardWith(password: string | undefined) {
    process.env.MONGO_DB = DB;
    if (password === undefined) delete process.env.MONGO_PASSWORD; else process.env.MONGO_PASSWORD = password;
    const mongo = new MongoService(); open.push(mongo);
    await mongo.onModuleInit();
    expect(mongo.isConnected()).toBe(true);
    return new NewNamesGuard({ database: () => mongo.loginEvidence(), awsNamesTables: async () => [1, 2] });
  }
  const mark = (loginGeneration: number) => admin!.db(DB).collection<{ _id: string }>('installation')
    .updateOne({ _id: 'installation' }, { $set: { loginGeneration } }, { upsert: true });

  it('the current login passes only while the mark says 2', async () => {
    if (!admin) return;
    const guard = await guardWith(PASSWORD);
    await expect(guard.allow(2)).rejects.toMatchObject({ reason: 'logins' });
    await mark(2);
    await expect(guard.allow(2)).resolves.toBeInstanceOf(AllowedNames);
    await mark(1); // the way back to the old logins was used
    await expect(guard.allow(2)).rejects.toMatchObject({ reason: 'logins' });
  });

  it('a connection without a login is refused even with the mark', async () => {
    if (!admin) return;
    await mark(2);
    await expect((await guardWith(undefined)).allow(2)).rejects.toMatchObject({ reason: 'no-login' });
  });
});

describe('the real application graph', () => {
  it('gives the one guard to every service that creates a connection or a domain', async () => {
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const guard = app.get(NewNamesGuard, { strict: false });
    for (const service of [MtAccountsService, CloudConnectionsService, MtDomainsService, ExpressConnectService]) {
      const held = (app.get(service as never, { strict: false }) as { newNames?: NewNamesGuard }).newNames;
      expect(held).toBeInstanceOf(NewNamesGuard);
      expect(held).toBe(guard);
    }
    await app.close();
  });
});
