import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

describe('Correlation / request-id (§3.7, e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  const server = () => app.getHttpServer();

  it('mints an x-request-id on a response that did not supply one', async () => {
    const res = await request(server()).get('/api/health').expect(200);
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-request-id']).toMatch(/[0-9a-f-]{8,}/); // a uuid-ish id
  });

  it('echoes a caller-supplied x-request-id (so a trace spans hops)', async () => {
    const res = await request(server()).get('/api/health').set('x-request-id', 'trace-abc-123').expect(200);
    expect(res.headers['x-request-id']).toBe('trace-abc-123');
  });

  it('stamps requestId into the ERROR body + header (client error ↔ server log)', async () => {
    const res = await request(server()).get('/api/mt/vms').set('x-request-id', 'trace-err-9').expect(401);
    expect(res.headers['x-request-id']).toBe('trace-err-9');
    expect(res.body.requestId).toBe('trace-err-9');
    expect(res.body).toMatchObject({ statusCode: 401 }); // envelope preserved
  });
});
