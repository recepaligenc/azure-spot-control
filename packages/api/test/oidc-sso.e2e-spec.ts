// APP-CLOUD-20260926-R1: Entra authorizes cloud connections, never application login.
// Protocol cryptography remains exercised by pkce/id-token/provider and interactive-connect suites.
if (process.env.MONGO_DB) process.env.MONGO_DB += '_oidc';
process.env.AUTH_SSO_ENABLED = 'true';
process.env.AUTH_PERSONAL_SIGNIN_ENABLED = 'true';
process.env.AUTH_SSO_CLIENT_ID = 'app-client-e2e';
process.env.AUTH_SSO_CLIENT_SECRET = 'test-only';
process.env.AUTH_SSO_REDIRECT_URI = 'https://app.example/api/auth/oidc/callback';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';

describe('Microsoft application login is removed from the real composition root', () => {
  let app: INestApplication, mongo: MongoService;
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw new Error('This test requires isolated Mongo');
  });
  afterAll(async () => {
    if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });
  it.each(['status', 'start', 'start?profile=personal', 'start?profile=corporate', 'callback?state=x&code=x'])('GET %s is unavailable even with old flags enabled', async path => {
    const usersBefore = await mongo.registryCollection('users').countDocuments();
    const orgsBefore = await mongo.registryCollection('orgs').countDocuments();
    const agent = request.agent(app.getHttpServer());
    const response = await agent.get(`/api/auth/oidc/${path}`).expect(404);
    expect(response.headers.location).toBeUndefined();
    expect(response.headers['set-cookie']).toBeUndefined();
    await agent.get('/api/auth/me').expect(401);
    expect(await mongo.registryCollection('users').countDocuments()).toBe(usersBefore);
    expect(await mongo.registryCollection('orgs').countDocuments()).toBe(orgsBefore);
  });
});
