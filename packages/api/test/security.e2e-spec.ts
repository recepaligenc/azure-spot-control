import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

// CLAUDE.md §5.5 — mandatory adversarial tests for the security-sensitive surface. Post Postgres→Mongo cut-over the
// legacy single-tenant /accounts/cli route these tests hit was deleted; the org-scoped POST /mt/accounts is the twin.
// The Prisma FK-cascade test that used to live here (account.delete → VmCache cascade → audit SetNull) is a legacy
// SCHEMA test — deleted with the schema (the org store has no relational FKs; its cross-store cascade is covered by
// the mt isolation suites). Kept here: the transport-level adversarial defenses (proto-pollution, oversized body).
const CREDS = { username: 'sec-admin', password: 'Sup3r-Secret-Pw!' };
const GUID = '11111111-1111-1111-1111-111111111111';

describe('Security (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY, never silent-skip to a false-green
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
    }
    const passwordHash = await AuthService.hash(CREDS.password);
    await seedUser(app, CREDS.username, passwordHash, 'operator');
  }, 60000);

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();

  /** Log in as the seeded admin and create+activate an org (they become its org-admin → can reach POST /mt/accounts). */
  async function loginWithOrg() {
    const agent = request.agent(server());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(CREDS).expect(200);
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Org Sec' }).expect(201);
    return { agent, csrf };
  }

  it('neutralises a prototype-pollution payload (no Object.prototype pollution, no 5xx)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await loginWithOrg();
    // Send RAW JSON with a literal "__proto__" KEY — an object literal `{ __proto__: ... }` would set the
    // prototype instead of an own property, so the malicious key would never leave the client (a no-op test).
    const rawBody = `{"name":"pp","subscriptionId":"${GUID}","azureTenantId":"${GUID}","clientId":"${GUID}","__proto__":{"polluted":true}}`;
    const res = await agent
      .post('/api/mt/accounts')
      .set('x-csrf-token', csrf)
      .set('content-type', 'application/json')
      .send(rawBody);
    // the body parser must not pollute Object.prototype; the request is handled safely, never crashes.
    expect(res.status).toBeLessThan(500);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(({} as any).polluted).toBeUndefined();
  });

  it('rejects an oversized request body (never 5xx)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await loginWithOrg();
    const huge = { name: 'x'.repeat(200_000), subscriptionId: GUID, azureTenantId: GUID, clientId: GUID };
    const res = await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(huge);
    expect([400, 413]).toContain(res.status); // rejected (payload too large / validation), never 5xx
  });
});
