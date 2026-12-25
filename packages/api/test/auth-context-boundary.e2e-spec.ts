process.env.REQUIRE_2FA = 'false';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { isIsolatedTestMongo } from './mongo-guard';

describe('public password routes never accept an unverified gateway context', () => {
  let app: INestApplication, mongo: MongoService;
  beforeAll(async () => {
    if (!isIsolatedTestMongo()) throw new Error('Use an isolated local or explicit CI Mongo worker');
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
  });
  afterAll(async () => { if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase(); await app?.close(); });
  it.each(['/api/auth/login', '/api/auth/login/', '/api/auth/login/2fa', '/api/auth/register', '/API/AUTH/LOGIN'])('%s rejects a forged context before password work or session creation', async path => {
    const validate = jest.spyOn(app.get(AuthService), 'validate');
    const register = jest.spyOn(app.get(AuthService), 'register');
    try {
      const response = await request(app.getHttpServer()).post(path).set('x-idlezero-internal-context', 'forged').send({ username: 'context-user', password: 'test-only-not-a-credential' }).expect(401);
      expect(response.headers['set-cookie']).toBeUndefined(); expect(validate).not.toHaveBeenCalled(); expect(register).not.toHaveBeenCalled();
    } finally { validate.mockRestore(); register.mockRestore(); }
  });
  it('refuses forged context on CSRF issuance and still enforces local CSRF on password routes', async () => {
    await request(app.getHttpServer()).get('/api/auth/csrf').set('x-idlezero-internal-context', 'forged').expect(401);
    await request(app.getHttpServer()).post('/api/auth/login').send({ username: 'nobody', password: 'not-a-credential' }).expect(403);
    const response = await request(app.getHttpServer()).get('/api/auth/csrf').expect(200);
    expect(typeof response.body.csrfToken).toBe('string');
  });
  it('the header name from before the rename is no context at all: the request is handled as if it carried none', async () => {
    // With the old name the api must neither refuse (as it does for a forged NEW header) nor skip its own protection.
    const issued = await request(app.getHttpServer()).get('/api/auth/csrf').set('x-spot-internal-context', 'forged').expect(200); // rename-keep
    expect(typeof issued.body.csrfToken).toBe('string');
    await request(app.getHttpServer()).post('/api/auth/login').set('x-spot-internal-context', 'forged') // rename-keep
      .send({ username: 'nobody', password: 'not-a-credential' }).expect(403); // local CSRF still applies
    await request(app.getHttpServer()).get('/api/mt/vms').set('x-spot-internal-context', 'forged').expect(401); // rename-keep
  });
});
