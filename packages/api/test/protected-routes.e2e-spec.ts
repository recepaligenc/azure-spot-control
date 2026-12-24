import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

// Auth boundary smoke test on the surviving multi-tenant routes (Postgres→Mongo cut-over: the legacy
// /vms,/accounts,/status,/cost single-tenant routes this file used were deleted). This file keeps the focused
// "protected routes reject the UNAUTHENTICATED caller" concern: GET reads → 401, and no-session mutations →
// 401|403 (blocked before the handler, whichever guard runs first). The org-scoped happy paths (authenticated
// reads, bad-input 400, cross-org isolation) AND the hard "logged-in-but-no-CSRF-token → 403" assertion are
// covered exhaustively by mt-vms-isolation, mt-cost-budget-isolation, and mt-routes-adversarial (which set up a
// real org session first) — not duplicated here.
describe('Protected routes (e2e)', () => {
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

  it('GET /api/mt/vms requires auth → 401', async () => {
    await request(server()).get('/api/mt/vms').expect(401);
  });

  it('GET /api/mt/accounts requires auth → 401', async () => {
    await request(server()).get('/api/mt/accounts').expect(401);
  });

  it('GET /api/mt/cost requires auth → 401', async () => {
    await request(server()).get('/api/mt/cost').expect(401);
  });

  it('GET /api/mt/metrics requires auth → 401', async () => {
    await request(server()).get('/api/mt/metrics').expect(401);
  });

  // A no-session POST carries no valid CSRF token (tokens are session-bound) AND no auth — blocked either way,
  // 401 (auth) or 403 (CSRF), whichever guard runs first. The state change never reaches the handler.
  const reject401or403 = (res: request.Response) => {
    if (res.status !== 401 && res.status !== 403) throw new Error(`expected 401|403, got ${res.status}`);
  };

  it('POST /api/mt/vms/:id/start with no session is rejected before the handler (401|403)', async () => {
    await request(server()).post('/api/mt/vms/does-not-exist/start').send({}).expect(reject401or403);
  });

  it('DELETE /api/mt/vms/:id with no session is rejected before the handler (401|403)', async () => {
    await request(server()).delete('/api/mt/vms/does-not-exist').send({}).expect(reject401or403);
  });

  // The logged-in-but-missing-CSRF-token → hard 403 case is covered definitively by mt-routes-adversarial
  // ("a mutating route requires CSRF → 403 without the token"), which sets up a real org session first.
});
