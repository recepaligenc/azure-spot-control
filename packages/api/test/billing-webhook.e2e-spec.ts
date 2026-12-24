import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

// Proves the webhook security WIRING (not unit-testable): @Public bypasses the global SessionAuthGuard + the
// CSRF exemption lets the unauthenticated POST through, while the org-bound billing routes stay protected.
describe('Billing webhook wiring (e2e)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    configureApp(app);
    await app.init();
  });
  afterAll(async () => app?.close());
  const server = () => app.getHttpServer();

  it('POST /billing/webhook is PUBLIC + CSRF-exempt — no session/CSRF token → NOT 401/403 (billing unconfigured → 503)', async () => {
    const res = await request(server()).post('/api/billing/webhook').set('stripe-signature', 'x').send({});
    expect(res.status).not.toBe(401); // passed the global SessionAuthGuard (@Public)
    expect(res.status).not.toBe(403); // passed CSRF (exempt path)
    expect(res.status).toBe(503); // STRIPE_WEBHOOK_SECRET unset in test → billing not configured
  });

  it('GET /billing/me WITHOUT a session → 401 (the org-bound routes are still protected)', async () => {
    await request(server()).get('/api/billing/me').expect(401);
  });

  it('POST /billing/checkout is NOT exempt — a token-less POST is blocked by CSRF (403), unlike the webhook', async () => {
    // proves the exemption is narrow to the webhook only: every other mutating billing route still needs CSRF
    await request(server()).post('/api/billing/checkout').send({ tier: 'standard' }).expect(403);
  });
});
