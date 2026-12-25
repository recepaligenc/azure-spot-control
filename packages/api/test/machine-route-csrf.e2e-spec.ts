/**
 * GW-2 (from the 2026-07-26 gateway audit) — the SESSION-LESS MACHINE routes must reach their own authentication,
 * not be 403'd by the browser CSRF middleware first.
 *
 * The audit found: `forwardableHeaders()` does not strip `Cookie`, and the api installs CSRF globally, exempting
 * only the Stripe webhook, `/api/ingest/*` and requests carrying `x-idlezero-internal-context`. A machine route NEVER
 * carries that header (`gateway/src/machine-routes.ts` — a machine route receiving a user context is a test-asserted
 * failure), so `POST /api/v1/wake` and `POST /api/agent/token` fell through to `doubleCsrfProtection`, which demands
 * `x-csrf-token` matching a cookie a machine client has no way to obtain.
 *
 * NOTHING exercised these two routes before this file — which is exactly why the defect survived. They are the same
 * class as the two already-exempt edges (session-less external POSTs authenticated by their OWN material), so the
 * fix is to state that in the exemption predicate rather than to weaken CSRF anywhere.
 *
 * These are ALSO the §5.5 negatives for the change: passing CSRF must NOT mean passing authentication. Each route
 * must still refuse an unauthenticated caller on its own terms.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

describe('GW-2 — session-less machine routes are CSRF-exempt but still self-authenticated (e2e)', () => {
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

  // ── the defect: CSRF must not pre-empt the route's own auth ──────────────────────────────────────────────────
  it('POST /api/v1/wake (M6 activator) is not 403-ed by CSRF before its own token check', async () => {
    const res = await request(server()).post('/api/v1/wake').send({ anything: true });
    // 403 here would be the CSRF middleware refusing a machine client that cannot hold a browser cookie.
    expect(res.status).not.toBe(403);
  });

  it('POST /api/agent/token (M9.1 devbox agent) is not 403-ed by CSRF before its own token check', async () => {
    const res = await request(server()).post('/api/agent/token').send({ anything: true });
    expect(res.status).not.toBe(403);
  });

  // ── §5.5: being CSRF-exempt must NOT make them open ─────────────────────────────────────────────────────────
  // codex GW2-R1-3: "any 4xx" let a DTO-validation 400 pass as proof the route reached its own auth. Assert the
  // AUTHENTICATION verdict specifically — 401 — so the test cannot be satisfied by a body-shape rejection.
  it('an UNAUTHENTICATED wake POST is refused by its OWN token check (401), not by CSRF or validation', async () => {
    // A VALID WakeRequestDto body, so validation cannot answer first and the 401 is genuinely the missing
    // `x-activator-token` verdict (activator-ingress.controller.ts:48).
    const res = await request(server())
      .post('/api/v1/wake')
      .send({ registryVersion: 0, probe: { backendUp: true, lastProbeMs: 0 } });
    expect(res.status).toBe(401);
  });

  it('an UNAUTHENTICATED agent-token POST is refused by its OWN token check (401)', async () => {
    const res = await request(server()).post('/api/agent/token').send({ boxAzureId: '/subscriptions/s/x' });
    expect(res.status).toBe(401);
  });

  // ── the exemption must be NARROW: an ordinary browser-facing mutation still needs CSRF ───────────────────────
  it('a normal mutating route with no CSRF token is STILL 403 — the exemption did not widen', async () => {
    const res = await request(server()).post('/api/auth/login').send({ username: 'x', password: 'y' });
    expect(res.status).toBe(403); // CSRF still guards the browser lane
  });

  it('a NEAR-MISS path is NOT exempt — CSRF answers first, with 403', async () => {
    // `/api/agent/token` is exempt; `/api/agents/...` must not be. The earlier version of this test rejected 404 and
    // then accepted it in the next line — self-contradictory, and a generic status would not say WHICH middleware
    // answered (codex GW2-R1-5). CSRF runs before routing, so an unexempted path is 403 even when no route exists.
    const res = await request(server()).post('/api/agents/token').send({});
    expect(res.status).toBe(403);
  });
});
