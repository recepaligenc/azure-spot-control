import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { StripeService } from '../src/billing/stripe.service';
import { StripeWebhookController } from '../src/billing/billing.controller';
import { PlatformBillingController, type PlatformRefundDoc } from '../src/billing/platform-billing.controller';
import type { RefundDecisionConfirmV1, RefundHoldReviewV1, RefundReviewRequestV1 } from '@idlezero/contracts';
import { seedUser } from './seed-user';
import { assertMongoIfRequired, mongoRequired, localTestMongoPort } from './mongo-guard';

const org = 'r5-review-org', sub = 'sub_r5review', user = 'r5-review-admin';
const start = Date.parse('2026-07-01T00:00:00Z') / 1000, end = start + 28 * 86400;
const basis = new Date((start + 14 * 86400) * 1000), password = 'R5-Strong-Test-Passphrase!';
const invoice = { id: 'in_r5review', created: start, livemode: false, status: 'paid', currency: 'usd', amount_paid: 10000,
  total: 10000, total_excluding_tax: 10000, starting_balance: 0, ending_balance: 0, pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
  lines: { data: [{ amount: 10000, period: { start, end }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } }], has_more: false },
  payments: { data: [{ status: 'paid', amount_paid: 10000, payment: { payment_intent: 'pi_r5review' } }], has_more: false } };
const base = `/api/platform/billing/subscriptions/${org}`;
const describeMongo = mongoRequired() ? describe : describe.skip;
// Actual AppModule, auth/session/CSRF/DTO, controller, planner, executor and Mongo CAS. Only Stripe SDK I/O is fake.
describeMongo('R5 held refund review HTTP + Mongo', () => {
  let app: INestApplication, mongo: MongoService, stripe: StripeService;
  let agent: ReturnType<typeof request.agent>, csrf: string, actor: string;
  let source: { id: string; amount: number; currency: string; created: number; status: string; payment_intent: string; metadata: Record<string, string> };
  let event: unknown;
  const create = jest.fn(async (args: { amount: number }) => ({ id: 're_r5new', status: 'pending', amount: args.amount }));
  const sdk = { invoices: { list: jest.fn(() => ({ autoPagingToArray: async () => [structuredClone(invoice)] })) },
    refunds: { list: jest.fn(() => ({ autoPagingToArray: async () => [structuredClone(source)] })), create },
    subscriptions: { retrieve: jest.fn(async () => ({ id: sub, status: 'canceled', ended_at: basis.getTime() / 1000, canceled_at: basis.getTime() / 1000 })) },
    webhooks: { constructEvent: jest.fn(() => event) } };
  const col = () => mongo.registryCollection<PlatformRefundDoc>('platform_refunds');
  const read = () => col().findOne({ _id: sub });
  const post = (path: string, body: unknown) => agent.post(`${base}/${path}`).set('x-csrf-token', csrf).send(body as object);
  async function displayed(): Promise<RefundHoldReviewV1> {
    const list = await agent.get('/api/platform/billing/subscriptions').expect(200);
    return list.body.subscriptions.find((r: { rootOrgId: string }) => r.rootOrgId === org).refundHolds[0].review;
  }
  async function decision(treatAs: 'service' | 'goodwill' = 'service'): Promise<RefundReviewRequestV1> {
    const review = await displayed();
    return { subscriptionId: sub, revision: review.revision, snapshotDigest: review.snapshotDigest!, decisions: [{ refundId: source.id, treatAs }] };
  }
  async function confirmed(): Promise<RefundDecisionConfirmV1> {
    const req = await decision(); const r = await post('refund-hold-preview', req).expect(201);
    expect(r.body.preview.amount).toBe(3000); return { ...req, previewDigest: r.body.preview.previewDigest };
  }
  beforeAll(async () => {
    // No new suite is allowed to run against a developer/application database.
    const uri = new URL(process.env.MONGO_URI ?? '');
    const local = uri.port === localTestMongoPort() && /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(process.env.MONGO_DB ?? '');
    const ci = process.env.CI === 'true' && uri.port === '27017' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? '');
    if (process.env.NODE_ENV !== 'test' || uri.protocol !== 'mongodb:' || !['localhost', '127.0.0.1'].includes(uri.hostname) || uri.username || uri.password || !(local || ci)) throw new Error('Use the isolated e2e wrapper or explicit CI worker');
    stripe = Object.assign(Object.create(StripeService.prototype) as StripeService, { stripe: sdk, webhookSecret: 'fixture-only', priceMap: {}, intervalMap: {} });
    const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(StripeService).useValue(stripe).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    actor = await seedUser(app, user, await AuthService.hash(password), 'admin');
    await mongo.registryCollection('orgs').replaceOne({ _id: org } as never, { _id: org, name: 'R5 review', path: `/${org}/`, parentId: null, suspendedAt: null, createdAt: new Date() } as never, { upsert: true });
    await mongo.registryCollection('subscriptions').replaceOne({ _id: org } as never, { _id: org, planTier: 'professional', status: 'canceled', stripeSubscriptionId: sub, billingInterval: 'month', currentPeriodEnd: basis, updatedAt: new Date() } as never, { upsert: true });
    agent = request.agent(app.getHttpServer()); csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username: user, password }).expect(200);
  }, 60000);
  beforeEach(async () => {
    jest.clearAllMocks(); source = { id: 're_r5prior', amount: 2000, currency: 'usd', created: start + 86400, status: 'succeeded', payment_intent: 'pi_r5review', metadata: {} };
    const plan = await stripe.computeRefundPlan(sub, basis);
    await col().replaceOne({ _id: sub }, { _id: sub, rootOrgId: org, plan, status: 'held', executed: [], basisAt: basis, heldSince: new Date('2026-09-25'), reviewRevision: 0, checkpointsRev: 0, lease: null, error: null, createdAt: basis, updatedAt: basis } as PlatformRefundDoc, { upsert: true });
  });
  afterAll(async () => { await app?.close(); });
  it('new HTTP DTO requires exact choices and preview; snapshot exposes safe details; confirm persists actor and one allocation', async () => {
    const review = await displayed(); expect(review).toMatchObject({ detailsComplete: true, heldSince: '2026-09-25T00:00:00.000Z', sources: [{ refundId: source.id, mode: 'test', amount: 2000 }] });
    await post('refund-hold', { subscriptionId: sub, treatAs: 'service' }).expect(400);
    const req = await decision(); await post('refund-hold-preview', { ...req, decisions: [] }).expect(400);
    await post('refund-hold', req).expect(409); expect(create).not.toHaveBeenCalled();
    const proof = await confirmed(); await post('refund-hold', proof).expect(201);
    expect(create).toHaveBeenCalledTimes(1); expect(create).toHaveBeenCalledWith(expect.objectContaining({ amount: 3000 }), expect.anything());
    expect(await read()).toMatchObject({ status: 'submitted', holdDecision: { by: actor, decisions: [{ refundId: source.id, treatAs: 'service' }] }, executed: [{ amount: 3000, refundId: 're_r5new' }] });
  });
  it('two confirmed concurrent requests acquire one Mongo decision and never duplicate the payment', async () => {
    const proof = await confirmed(); const results = await Promise.all([post('refund-hold', proof), post('refund-hold', proof)]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]); expect(create).toHaveBeenCalledTimes(1);
  });
  it('a decision committed before lost Mongo acknowledgement is reported unknown and durable retry pays once', async () => {
    const proof = await confirmed(); const collection = col(); const original = collection.updateOne.bind(collection);
    const update = jest.spyOn(collection, 'updateOne').mockImplementation(async (...args: Parameters<typeof original>) => {
      const result = await original(...args);
      if ((args[1] as { $set?: { holdDecision?: unknown } }).$set?.holdDecision) throw new Error('simulated lost acknowledgement after commit');
      return result;
    });
    const ctrl = app.get(PlatformBillingController) as unknown as { refunds: () => typeof collection };
    const accessor = jest.spyOn(ctrl, 'refunds').mockReturnValue(collection);
    try {
      const result = await post('refund-hold', proof).expect(409);
      expect(result.body.message).toMatch(/result is unknown/);
      expect(await read()).toMatchObject({ status: 'pending', holdDecision: { by: actor } }); expect(create).not.toHaveBeenCalled();
    } finally { accessor.mockRestore(); update.mockRestore(); }
    await post('refund-retry', {}).expect(201); expect(create).toHaveBeenCalledTimes(1);
  });
  it('provider metadata drift invalidates prior preview, with no automatic larger refund', async () => {
    const proof = await confirmed(); source.metadata.spotctlRefundType = 'goodwill';
    await post('refund-hold', proof).expect(409); expect(create).not.toHaveBeenCalled(); expect((await read())?.status).toBe('held');
    await post('refund-hold-refresh', { subscriptionId: sub }).expect(201);
    const shown = await displayed(); const req = { subscriptionId: sub, revision: shown.revision, snapshotDigest: shown.snapshotDigest, decisions: [] };
    const preview = await post('refund-hold-preview', req).expect(201); expect(preview.body.preview.amount).toBe(5000);
    await post('refund-hold', { ...req, previewDigest: preview.body.preview.previewDigest }).expect(201);
    expect(create).toHaveBeenCalledTimes(1); expect(create.mock.calls[0][0].amount).toBe(5000);
  });
  it('a real refresh CAS invalidates an earlier confirmed preview', async () => {
    const proof = await confirmed(); await post('refund-hold-refresh', { subscriptionId: sub }).expect(201);
    await post('refund-hold', proof).expect(409); expect(create).not.toHaveBeenCalled(); expect((await read())?.reviewRevision).toBe(1);
  });
  it('a webhook checkpoint transition changes displayed digest even with the same review revision', async () => {
    await col().updateOne({ _id: sub }, { $set: { 'plan.hold': { reason: 'changed-during-refund', refundedSoFar: 3000, plannedTotal: 5000, what: 'fixture' }, executed: [{ paymentIntent: 'pi_r5review', amount: 3000, refundId: 're_r5paid', status: 'succeeded' }] } } as never);
    const shown = await displayed();
    event = { id: 'evt_r5failed', type: 'refund.updated', created: 1, data: { object: { id: 're_r5paid', status: 'failed', metadata: { spotctlSubscription: sub } } } };
    await app.get(StripeWebhookController).webhook({ rawBody: Buffer.from('{}') } as never, 'fixture');
    await post('refund-resolved-outside', { subscriptionId: sub, revision: shown.revision, snapshotDigest: shown.snapshotDigest, amountMinor: 2000, currency: 'usd' }).expect(409);
    const fresh = await displayed(); expect(fresh.revision).toBe(shown.revision); expect(fresh.snapshotDigest).not.toBe(shown.snapshotDigest); expect((await read())?.status).toBe('held');
    await post('refund-resolved-outside', { subscriptionId: sub, revision: fresh.revision, snapshotDigest: fresh.snapshotDigest, amountMinor: 5000, currency: 'usd' }).expect(201);
    expect(await read()).toMatchObject({ resolvedOutside: { by: actor, attestation: { amountMinor: 5000, currency: 'usd' } } }); expect(create).not.toHaveBeenCalled();
  });
  it('outside attestation rejects malformed/foreign currency; explicit zero is persisted separately from payment', async () => {
    await col().updateOne({ _id: sub }, { $set: { 'plan.hold': { reason: 'unclassified-invoice-line', lines: [] } } } as never);
    const shown = await displayed(); const req = { subscriptionId: sub, revision: shown.revision, snapshotDigest: shown.snapshotDigest };
    await post('refund-resolved-outside', { ...req, amountMinor: '123', currency: 'usd' }).expect(400);
    await post('refund-resolved-outside', { ...req, amountMinor: 123, currency: 'eur' }).expect(400);
    await post('refund-resolved-outside', { ...req, amountMinor: 0, currency: 'usd' }).expect(201);
    expect(await read()).toMatchObject({ resolvedOutside: { attestation: { amountMinor: 0, currency: 'usd' } } }); expect(create).not.toHaveBeenCalled();
  });
  it('legacy hold refresh writes complete v2 sources without inventing held-since or moving money', async () => {
    await col().updateOne({ _id: sub }, { $unset: { 'plan.inputs': '', 'plan.refundSources': '', 'plan.sourcesObservedAt': '', heldSince: '', reviewRevision: '', checkpointsRev: '' } } as never);
    expect(await displayed()).toMatchObject({ detailsComplete: false, heldSince: null });
    await post('refund-hold-refresh', { subscriptionId: sub }).expect(201);
    expect(await displayed()).toMatchObject({ revision: 1, detailsComplete: true, heldSince: null }); expect(create).not.toHaveBeenCalled();
  });
});
