import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

/**
 * Guard-wiring proof (auth-guard-dedup, 2026-07-23): route-level @UseGuards(SessionAuthGuard) was removed
 * everywhere — authentication now rests SOLELY on the global APP_GUARD (auth.module.ts). This spec pins that
 * wiring on real HTTP: representative org-scoped, platform, and mutating routes still 401 with no session,
 * and @Public() routes (health, webhook) still bypass. If someone ever removes the APP_GUARD registration,
 * THIS fails loudly — the dedup must never silently unauthenticate the API.
 */
describe('Global auth guard wiring (post-dedup e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  }, 60000);

  afterAll(async () => {
    await app?.close();
  });

  const server = () => app.getHttpServer();

  it('representative READ routes across modules 401 without a session (the GLOBAL guard, no route-level duplicate)', async () => {
    for (const p of ['/api/orgs/context', '/api/mt/vms', '/api/billing/me', '/api/mt/cost/trend', '/api/platform/billing/subscriptions', '/api/mt/settings']) {
      await request(server()).get(p).expect(401);
    }
  });

  it('a MUTATING gateway-context route dies unauthenticated with NO side effect (CSRF or 401 — never 2xx)', async () => {
    const res = await request(server()).post('/api/mt/vms').send({ name: 'x' });
    expect([401, 403]).toContain(res.status); // CSRF middleware may answer first — either way: refused
  });

  it('a formerly route-level-only guarded controller (provision) still 401s — the pure global-guard pin (codex)', async () => {
    await request(server()).get('/api/provision/policy').expect(401);
  });

  it('@Public() routes still bypass: health is open; the Stripe webhook reaches its OWN validation (503 unconfigured / 400 bad signature — never 401)', async () => {
    await request(server()).get('/api/health').expect(200);
    const res = await request(server()).post('/api/billing/webhook').send({});
    // e2e runs with Stripe UNCONFIGURED → constructWebhookEvent answers 503; with a secret + bad
    // signature it would be 400. Either proves the route is reachable without a session (the point here).
    expect([400, 503]).toContain(res.status);
    expect(res.status).not.toBe(401);
  });
});
