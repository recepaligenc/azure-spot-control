import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

/**
 * Platform billing oversight — adversarial + contract e2e (§5.5): the global-admin-only console surface.
 *  - every route 401s without a session and 403s for a non-admin GLOBAL role (org roles are irrelevant here);
 *  - mutations demand CSRF;
 *  - the ASYNC reconcile contract: start returns immediately, status polls to a terminal state — with Stripe
 *    UNCONFIGURED in e2e the sweep must complete with per-org FAILURES (never a false "synced", never a hang).
 */
const PW = 'Sup3r-Secret-Pw!';

describe('Platform billing oversight (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY, never a silent skip
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
      const passwordHash = await AuthService.hash(PW);
      await seedUser(app, 'pb-admin', passwordHash, 'admin');
      await seedUser(app, 'pb-operator', passwordHash, 'operator');
      const now = new Date();
      await mongo.registryCollection('orgs').insertOne({ _id: 'oPlatRoot', name: 'Plat Acme', parentId: null, path: '/oPlatRoot/', suspendedAt: null, createdAt: now } as never);
      await mongo.registryCollection('subscriptions').insertOne({
        _id: 'oPlatRoot', planTier: 'professional', status: 'active', billingInterval: 'month',
        stripeCustomerId: null, stripeSubscriptionId: 'sub_e2e_1', currentPeriodEnd: now,
        pendingDowngradeTier: null, lastStripeEventTs: now, needsReconcile: false, updatedAt: now,
      } as never);
    }
  }, 60000);

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login(username: string) {
    const agent = request.agent(server());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username, password: PW }).expect(200);
    return { agent, csrf };
  }

  const READS = ['/api/mt/platform/orgs', '/api/platform/billing/subscriptions', '/api/platform/billing/invoices/oPlatRoot', '/api/platform/billing/reconcile/status'];
  // Refresh/preview also require the global admin and CSRF; they read financial facts and update review evidence.
  const MUTATIONS = ['/api/platform/billing/subscriptions/oPlatRoot/cancel', '/api/platform/billing/subscriptions/oPlatRoot/refund-retry', '/api/platform/billing/reconcile',
    '/api/platform/billing/subscriptions/oPlatRoot/refund-hold', '/api/platform/billing/subscriptions/oPlatRoot/refund-resolved-outside',
    '/api/platform/billing/subscriptions/oPlatRoot/refund-hold-refresh', '/api/platform/billing/subscriptions/oPlatRoot/refund-hold-preview'];

  it('every platform route is DENIED without a session (reads 401; mutations die at CSRF first, 403 — no side effect either way)', async () => {
    for (const p of READS) await request(server()).get(p).expect(401);
    for (const p of MUTATIONS) await request(server()).post(p).send({}).expect(403); // CSRF middleware precedes auth
  });

  it('a non-admin GLOBAL role gets 403 on every platform route (oversight is admin-only, §5.2)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login('pb-operator');
    for (const p of READS) await agent.get(p).expect(403);
    for (const p of MUTATIONS) await agent.post(p).set('x-csrf-token', csrf).send({}).expect(403);
  });

  it('the refund-decision routes reject a malformed body with 400 before touching any record', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login('pb-admin');
    const base = '/api/platform/billing/subscriptions/oPlatRoot';
    await agent.post(`${base}/refund-hold`).set('x-csrf-token', csrf).send({ subscriptionId: 'sub_x', treatAs: 'sometimes' }).expect(400);
    await agent.post(`${base}/refund-hold`).set('x-csrf-token', csrf).send({ treatAs: 'service' }).expect(400);
    await agent.post(`${base}/refund-hold-preview`).set('x-csrf-token', csrf).send({ subscriptionId: 'sub_x' }).expect(400);
    await agent.post(`${base}/refund-hold-refresh`).set('x-csrf-token', csrf).send({ subscriptionId: 42 }).expect(400);
    await agent.post(`${base}/refund-resolved-outside`).set('x-csrf-token', csrf).send({}).expect(400);
    await agent.post(`${base}/refund-resolved-outside`).set('x-csrf-token', csrf).send({ subscriptionId: 42 }).expect(400);
    // A well-formed request for a record this org does not hold is 404, not a silent success.
    await agent.post(`${base}/refund-resolved-outside`).set('x-csrf-token', csrf).send({ subscriptionId: 'sub_nobody', revision: 0, snapshotDigest: 'a'.repeat(64) }).expect(404);
  });

  it('every mutation without CSRF is refused even for the admin (no side effect)', async () => {
    if (!mongoOn) return;
    const { agent } = await login('pb-admin');
    for (const p of MUTATIONS) await agent.post(p).send({}).expect(403);
  });

  it('admin reads: orgs overview (box count + disclosed null spend) and the subscription breakdown', async () => {
    if (!mongoOn) return;
    const { agent } = await login('pb-admin');
    const orgs = (await agent.get('/api/mt/platform/orgs').expect(200)).body as Array<Record<string, unknown>>;
    const row = orgs.find((o) => o.id === 'oPlatRoot');
    expect(row).toMatchObject({ name: 'Plat Acme', boxes: 0, spend: null, state: 'active' });
    const subs = (await agent.get('/api/platform/billing/subscriptions').expect(200)).body;
    expect(subs.subscriptions.find((s: { rootOrgId: string }) => s.rootOrgId === 'oPlatRoot')).toMatchObject({
      orgName: 'Plat Acme', planTier: 'professional', billingInterval: 'month', status: 'active',
    });
    expect(subs.summary.professional).toMatchObject({ month: 1 });
  });

  it('invoices: a customer-less subscription yields an empty list; an unknown org 404s', async () => {
    if (!mongoOn) return;
    const { agent } = await login('pb-admin');
    expect((await agent.get('/api/platform/billing/invoices/oPlatRoot').expect(200)).body).toEqual({ invoices: [] });
    await agent.get('/api/platform/billing/invoices/oNope').expect(404);
  });

  it('ASYNC reconcile: start returns a running job immediately; status reaches a terminal state where the unconfigured-Stripe org is a FAILURE (honest, never a fake sync, never a hang)', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login('pb-admin');
    const start = (await agent.post('/api/platform/billing/reconcile').set('x-csrf-token', csrf).send({}).expect(201)).body;
    expect(start.job).toMatchObject({ status: 'running', total: 1, processed: 0 });
    let job: Record<string, unknown> | null = null;
    for (let i = 0; i < 20; i++) {
      job = (await agent.get('/api/platform/billing/reconcile/status').expect(200)).body.job;
      if (job && job.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(job?.status).toBe('completed');
    expect(job?.processed).toBe(1);
    expect(job?.synced).toBe(0); // Stripe is unconfigured in e2e — claiming a sync would be a lie
    expect((job?.failed as Array<{ rootOrgId: string; reason: string }>)[0]).toMatchObject({ rootOrgId: 'oPlatRoot' });
    expect((job?.failed as Array<{ reason: string }>)[0].reason).toMatch(/billing is not configured/i);
  });

  it('platform cancel on an org with no Stripe subscription → 400, no side effect', async () => {
    if (!mongoOn) return;
    const mongo = app.get(MongoService);
    await mongo.registryCollection('orgs').insertOne({ _id: 'oNoStripe', name: 'NoStripe', parentId: null, path: '/oNoStripe/', suspendedAt: null, createdAt: new Date() } as never).catch(() => {});
    const { agent, csrf } = await login('pb-admin');
    await agent.post('/api/platform/billing/subscriptions/oNoStripe/cancel').set('x-csrf-token', csrf).send({}).expect(400);
  });

  it('admin refund-retry with valid CSRF and no refund record → 404', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login('pb-admin');
    const response = await agent.post('/api/platform/billing/subscriptions/oPlatRoot/refund-retry').set('x-csrf-token', csrf).send({}).expect(404);
    expect(response.body.message).toBe('no refund record for this org — nothing to retry');
  });
});
