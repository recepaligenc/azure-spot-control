import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { AuthService } from '../src/auth/auth.service';

const CREDS = { username: 'admin', password: 'Sup3r-Secret-Pw!' };

describe('Provision policy (e2e)', () => {
  let app: INestApplication;
  const prevPrefix = process.env.MANAGED_NAME_PREFIX;

  beforeAll(async () => {
    process.env.MANAGED_NAME_PREFIX = 'spot-'; // the active isolation prefix
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const passwordHash = await AuthService.hash(CREDS.password);
    await seedUser(app, CREDS.username, passwordHash, 'admin');
  });

  afterAll(async () => {
    // restore correctly: `= undefined` would set the STRING "undefined", not unset it
    if (prevPrefix === undefined) delete process.env.MANAGED_NAME_PREFIX;
    else process.env.MANAGED_NAME_PREFIX = prevPrefix;
    await app?.close();
  });

  it('GET /api/provision/policy requires auth → 401', async () => {
    await request(app.getHttpServer()).get('/api/provision/policy').expect(401);
  });

  it('authenticated GET returns the ACTIVE name prefix (so the UI enforces the same gate the worker does)', async () => {
    const agent = request.agent(app.getHttpServer());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(CREDS).expect(200);
    const res = await agent.get('/api/provision/policy').expect(200);
    expect(res.body).toMatchObject({ namePrefix: 'spot-' });
    expect(Array.isArray(res.body.holidays)).toBe(true); // org holiday dates (schedule stays closed on these)
  });
});
