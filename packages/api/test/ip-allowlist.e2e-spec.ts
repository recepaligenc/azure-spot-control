import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

// Per-org IP allowlist end-to-end (trust proxy → X-Forwarded-For is the client IP). Proves: set-with-your-IP
// works, a request from a disallowed IP is 403, and the self-lockout pre-gate refuses a lockout.
const PW = 'Sup3r-Secret-Pw!';
const USER = { username: 'ip-admin', password: PW };
const INSIDE = '203.0.113.5';
const OUTSIDE = '8.8.8.8';

describe('Per-org IP allowlist (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY here, never silent-skip to a false-green
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const passwordHash = await AuthService.hash(PW);
    await seedUser(app, USER.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login() {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(USER).expect(200);
    return { agent, csrf: body.csrfToken as string };
  }

  it('set allowlist (incl. my IP) → outside IP blocked 403, inside IP allowed; self-lockout refused', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'IP Org' }).expect(201);

    // set an allowlist that includes my current (forwarded) IP → ok
    await agent.put('/api/orgs/security/ip-allowlist').set('x-csrf-token', csrf).set('x-forwarded-for', INSIDE).send({ cidrs: ['203.0.113.0/24'] }).expect(200);

    // a request from an OUTSIDE IP → 403 at the org-context guard
    await agent.get('/api/orgs/security/ip-allowlist').set('x-forwarded-for', OUTSIDE).expect(403);
    // also blocks the tenant routes from outside
    await agent.get('/api/mt/accounts').set('x-forwarded-for', OUTSIDE).expect(403);
    // from INSIDE → allowed
    expect((await agent.get('/api/orgs/security/ip-allowlist').set('x-forwarded-for', INSIDE).expect(200)).body).toEqual({ cidrs: ['203.0.113.0/24'] });

    // a change that would lock me out (my IP not in the new set) → 400, allowlist unchanged
    await agent.put('/api/orgs/security/ip-allowlist').set('x-csrf-token', csrf).set('x-forwarded-for', INSIDE).send({ cidrs: ['10.0.0.0/8'] }).expect(400);
    expect((await agent.get('/api/orgs/security/ip-allowlist').set('x-forwarded-for', INSIDE).expect(200)).body).toEqual({ cidrs: ['203.0.113.0/24'] });

    // clearing the allowlist is allowed (empty = unrestricted) → afterwards OUTSIDE works again
    await agent.put('/api/orgs/security/ip-allowlist').set('x-csrf-token', csrf).set('x-forwarded-for', INSIDE).send({ cidrs: [] }).expect(200);
    await agent.get('/api/orgs/security/ip-allowlist').set('x-forwarded-for', OUTSIDE).expect(200);
  });
});
