import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { MongoService } from '../src/mongo/mongo.service';
import { PlatformBillingController, refundHoldReview, type PlatformRefundDoc } from '../src/billing/platform-billing.controller';
import { StripeWebhookController } from '../src/billing/billing.controller';
import { BillingService, type SubscriptionDoc } from '../src/billing/billing.service';
import { PlatformReconcileJobService } from '../src/billing/platform-reconcile-job.service';
import { StripeService } from '../src/billing/stripe.service';
import type { RefundPlan } from '../src/billing/stripe-mapping';
import { assertMongoIfRequired, mongoRequired } from './mongo-guard';

type RefundParams = { payment_intent: string; amount: number; metadata: Record<string, string> };
type SdkRefund = RefundParams & { id: string; status: string; created: number; currency: string };
const req = { session: { userId: 'rd1-admin' } } as unknown as Request;
const subId = 'rd1-sub';
const orgId = 'rd1-org';
function plan(...amounts: number[]): RefundPlan {
  return { total: amounts.reduce((a, b) => a + b, 0), currency: 'usd',
    allocations: amounts.map((amount, i) => ({ paymentIntent: `pi_rd1${i}`, amount, invoiceId: `in_rd1${i}` })) };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
/**
 * What makes a line SUBSCRIPTION SERVICE to the planner (F02, 2026-09-19). Without it the line is `unclassified` and
 * the refund is HELD rather than computed — correct for a line nobody can read, and it would turn these fixtures into
 * a test of the hold instead of the checkpoint durability they exist for.
 */
const SUBSCRIPTION_LINE = { parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } };
/**
 * The totals and balances a FINALISED Stripe invoice always carries. Since the refund review of 2026-09-22 the planner
 * reads an invoice only if they add up — an untaxed invoice paid in full, no balance movement, no credit notes — and
 * holds the refund otherwise. A fixture without them would test the hold, not the durability these tests exist for.
 */
const finalised = (amount: number) => ({ total: amount, total_excluding_tax: amount, starting_balance: 0, ending_balance: 0,
  pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0 });

/** Amount-only comparisons omit the source evidence, which has its own assertions. */
function withoutInputs(p: RefundPlan | undefined): Omit<RefundPlan, 'inputs' | 'refundSources' | 'sourcesObservedAt'> | undefined {
  if (!p) return p;
  const { inputs: _inputs, refundSources: _refundSources, sourcesObservedAt: _sourcesObservedAt, ...rest } = p;
  return rest;
}

/** A v2 plan computed from these paid invoices before any foreign refund existed. */
function withInputs(p: RefundPlan): RefundPlan {
  return { ...p, inputs: {
    version: 2, refundSourcesDigest: createHash('sha256').update(JSON.stringify([])).digest('hex'),
    fundingPaymentIntents: p.allocations.map((a) => a.paymentIntent).sort(), foreignRefunded: 0, creditNotes: 0,
    paidInvoices: p.allocations.map((a) => a.invoiceId).sort(),
  }, refundSources: [], sourcesObservedAt: new Date().toISOString() };
}

function invoicesFor(p: RefundPlan) {
  // Entirely unused future periods keep exact minor-unit expectations independent of wall-clock rounding.
  const start = Math.floor(Date.now() / 1000) + 86_400;
  return p.allocations.map((a) => ({ id: a.invoiceId, status: 'paid', created: start,
    currency: p.currency, amount_paid: a.amount, ...finalised(a.amount),
    lines: { data: [{ amount: a.amount, period: { start, end: start + 2_592_000 }, ...SUBSCRIPTION_LINE }], has_more: false },
    payments: { data: [{ status: 'paid', amount_paid: a.amount, payment: { payment_intent: a.paymentIntent } }], has_more: false },
  }));
}

// Real Mongo + actual planner, executor, controller and webhook. Only Stripe SDK I/O is simulated;
// auth/CSRF and full AppModule registration are exercised separately in platform-billing.e2e-spec.ts.
const describeMongo = mongoRequired() ? describe : describe.skip;
describeMongo('Platform refund checkpoint durability (real Mongo)', () => {
  let mongo: MongoService;
  let controller: PlatformBillingController;
  let webhook: StripeWebhookController;
  let ledger: SdkRefund[];
  let invoices: ReturnType<typeof invoicesFor>;
  let subscriptionStatus: string;
  let canceledAtUnix: number | null; // when the cancel was REQUESTED
  let endedAtUnix: number | null;    // when the subscription actually STOPPED — the instant a refund is owed for
  let refundStatus: string;
  let event: unknown;
  let sdk: ReturnType<typeof makeSdk>;
  const col = () => mongo.registryCollection<PlatformRefundDoc>('platform_refunds');
  const read = () => col().findOne({ _id: subId });
  const retry = () => controller.refundRetry(orgId, req);
  const createRefund = (params: RefundParams): SdkRefund => {
    const refund = { ...params, id: `re_rd1${ledger.length + 1}`, status: refundStatus,
      created: Math.floor(Date.now() / 1000), currency: 'usd' };
    ledger.push(refund);
    return { ...refund };
  };
  function makeSdk() {
    return {
      invoices: { list: jest.fn(() => ({ autoPagingToArray: async () => invoices })) },
      refunds: {
        list: jest.fn(({ payment_intent }: { payment_intent: string }) => ({
          autoPagingToArray: async () => ledger.filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })),
        })),
        create: jest.fn(async (params: RefundParams, _options: { idempotencyKey: string }) => createRefund(params)),
      },
      subscriptions: {
        // A real canceled subscription always reports WHEN, and the refund path needs it to tell one
        // cancellation from another (B01). A fake without it can only be asked "is it canceled?", which is
        // exactly the question that let an old plan answer for a later cancellation.
        retrieve: jest.fn(async (_id: string) => ({
          id: subId, status: subscriptionStatus, schedule: null,
          canceled_at: canceledAtUnix as number | null,
          ended_at: endedAtUnix as number | null,
        })),
        cancel: jest.fn(async (_id: string) => { subscriptionStatus = 'canceled'; return { id: subId, status: subscriptionStatus }; }),
      },
      webhooks: { constructEvent: jest.fn(() => event) },
    };
  }
  async function seed(p = plan(500), status: PlatformRefundDoc['status'] = 'pending', executed: unknown = [], legacyPlan = false) {
    // Ordinary durability fixtures represent a current, identity-bound plan. Explicit legacy cases retain
    // their old plan and the independently supplied provider invoices; aborts must also re-plan from fresh facts.
    const bound = !legacyPlan && status !== 'aborted' && !p.hold;
    if (bound) invoices = invoicesFor(p);
    if (status !== 'aborted' && status !== 'planned') subscriptionStatus = 'canceled';
    const doc: Record<string, unknown> = { _id: subId, rootOrgId: orgId, plan: bound ? (p.inputs ? p : withInputs(p)) : p, status, executed,
      lease: status === 'executing' ? { runId: 'dead-owner', at: new Date(Date.now() - 180_000) } : null,
      error: null, createdAt: new Date(), updatedAt: new Date() };
    if (executed === undefined) delete doc.executed;
    await col().insertOne(doc as unknown as PlatformRefundDoc);
  }
  async function outsideRequest() {
    const rec = await read();
    if (!rec) throw new Error('the held fixture must exist before it can be reviewed');
    const { revision, snapshotDigest } = refundHoldReview(rec);
    if (typeof snapshotDigest !== 'string') throw new Error('the held fixture must expose a current snapshot digest');
    return { subscriptionId: subId, revision, snapshotDigest };
  }
  async function settle(id: string, status: string) {
    const refund = ledger.find((r) => r.id === id);
    if (refund) refund.status = status;
    event = { id: `evt_${id}_${status}`, type: 'refund.updated', created: 1,
      data: { object: { id, status, metadata: { spotctlSubscription: subId } } } };
    await webhook.webhook({ rawBody: Buffer.from('{}') } as Request & { rawBody: Buffer }, 'synthetic-signature');
  }
  beforeAll(async () => {
    if (!process.env.MONGO_DB || !process.env.MONGO_URI) throw new Error('Use scripts/e2e.sh with an explicit isolated Mongo database');
    mongo = new MongoService();
    await mongo.onModuleInit();
    assertMongoIfRequired(mongo.isConnected());
  }, 60_000);
  beforeEach(async () => {
    await col().deleteMany({ _id: subId });
    await mongo.registryCollection('platform_audit').deleteMany({ target: orgId });
    await mongo.registryCollection<SubscriptionDoc>('subscriptions').replaceOne({ _id: orgId }, {
      _id: orgId, planTier: 'professional', status: 'active', stripeSubscriptionId: subId, updatedAt: new Date(),
      // INSIDE its current period: since D17 (2026-09-24) an immediate cancel may only refund within 14 days of
      // the period's start, which is derived from these two fields. Without them the guard fails closed and
      // this suite would be testing the refusal instead of the checkpoint machinery it is about.
      billingInterval: 'month' as const, currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000),
    }, { upsert: true });
    ledger = []; invoices = invoicesFor(plan(500)); subscriptionStatus = 'active'; refundStatus = 'succeeded';
    canceledAtUnix = Math.floor(Date.now() / 1000);
    endedAtUnix = canceledAtUnix; // an immediate cancel: both are the same moment
    sdk = makeSdk();
    // Do not construct the service from ambient credentials: all real methods use this synthetic SDK.
    const stripe = Object.assign(Object.create(StripeService.prototype) as StripeService,
      { stripe: sdk, webhookSecret: 'synthetic-secret', priceMap: {}, intervalMap: {} });
    const billing = new BillingService(mongo);
    const reconcile = new PlatformReconcileJobService(mongo, billing, stripe, { cancellationOutcome: jest.fn() } as never);
    // The usage half of D17 is STUBBED here on purpose: this suite is about refund-checkpoint durability, and
    // `hasEverUsedService` has its own tests. A workspace that never used the service is the state that lets
    // the refund path run at all.
    const entitlement = { hasEverUsedService: async () => false, claimUnusedCancellation: jest.fn(), cancellationOutcome: jest.fn() } as never;
    controller = new PlatformBillingController(mongo, billing, stripe, reconcile, entitlement);
    webhook = new StripeWebhookController(stripe, billing, mongo);
  });
  /**
   * Refund review 2026-09-22, against REAL Mongo: the dotted-path writes and the CAS on `plan.hold.reason` are exactly
   * where a fake collection and the database could disagree.
   */
  describe('a plan the customer history no longer matches (M1) and a hold settled outside (M7)', () => {
    it('a refund made by hand AFTER part of the plan was paid: nothing more is paid, the record is HELD, and a person closes it', async () => {
      const p = withInputs(plan(250, 250));
      invoices = invoicesFor(p);
      await seed(p, 'pending', []);
      sdk.refunds.create.mockImplementationOnce(async (params: RefundParams) => {
        const ours = createRefund(params);
        // Someone refunds by hand in the dashboard while the second allocation is still to come.
        ledger.push({ id: 're_hand', payment_intent: 'pi_rd11', amount: 40, status: 'succeeded',
          created: Math.floor(Date.now() / 1000), currency: 'usd', metadata: {} });
        return ours;
      });
      const out = (await retry()).refund;
      expect(out).toMatchObject({ settled: false, error: null, held: { reason: 'changed-during-refund', refundedSoFar: 250, plannedTotal: 500 } });
      expect(sdk.refunds.create).toHaveBeenCalledTimes(1);
      const held = await read();
      expect(held).toMatchObject({ status: 'held', lease: null, plan: { total: 500, hold: { reason: 'changed-during-refund', refundedSoFar: 250 } } });
      expect(held?.executed).toHaveLength(1);
      // Retry cannot move a held record and pays nothing more.
      await retry().catch(() => undefined);
      expect(sdk.refunds.create).toHaveBeenCalledTimes(1);
      await controller.resolveRefundOutside(orgId, await outsideRequest(), req);
      expect(await read()).toMatchObject({ status: 'resolved_outside', resolvedOutside: { by: 'rd1-admin', hold: { reason: 'changed-during-refund' } } });
      const audit = await mongo.registryCollection('platform_audit').findOne({ target: orgId, action: 'refund.resolved-outside' });
      expect(audit).toBeTruthy();
    });

    it('a SERVICE refund made by hand BEFORE anything was paid: the plan is re-based and pays the new, smaller figure', async () => {
      const p = withInputs(plan(250, 250));
      invoices = invoicesFor(p);
      subscriptionStatus = 'canceled';
      await seed(p, 'pending', []);
      ledger.push({ id: 're_hand', payment_intent: 'pi_rd10', amount: 100, status: 'succeeded',
        created: Math.floor(Date.now() / 1000), currency: 'usd', metadata: { spotctlRefundType: 'service' } });
      await retry();
      const paid = sdk.refunds.create.mock.calls.reduce((sum, [c]) => sum + c.amount, 0);
      expect(paid).toBe(400); // 500 unused − the 100 service refund already returned; the frozen plan would have paid 500
      expect(await read()).toMatchObject({ plan: { total: 400, deductedServiceRefunds: 100 } });
    });

    it('closing is refused for a D1 hold, and a second close finds the record no longer held', async () => {
      const d1 = { total: 0, currency: 'usd', allocations: [], hold: { reason: 'unlabelled-prior-refund' as const, unlabelledAmount: 1, unlabelledCount: 1, ifService: 0, ifGoodwill: 1 } };
      await seed(d1 as RefundPlan, 'held', []);
      await expect(controller.resolveRefundOutside(orgId, await outsideRequest(), req)).rejects.toThrow(/answer it instead/);
      await col().updateOne({ _id: subId }, { $set: { 'plan.hold': { reason: 'unclassified-invoice-line', lines: [] } } } as never);
      await controller.resolveRefundOutside(orgId, await outsideRequest(), req);
      await expect(controller.resolveRefundOutside(orgId, await outsideRequest(), req)).rejects.toThrow(/not held/);
    });
  });

  afterAll(async () => {
    if (mongo?.isConnected()) {
      await col().deleteMany({ _id: subId });
      await mongo.registryCollection('platform_audit').deleteMany({ target: orgId });
      await mongo.registryCollection<SubscriptionDoc>('subscriptions').deleteOne({ _id: orgId });
    }
    await mongo?.onApplicationShutdown();
  });

  it.each(['new', 'aborted'] as const)('%s immediate cancel persists an array and the new plan before provider cancellation', async (kind) => {
    if (kind === 'aborted') await seed(plan(900), 'aborted', null);
    sdk.subscriptions.cancel.mockImplementationOnce(async () => {
      expect(await read()).toMatchObject({ status: 'planned', executed: [], plan: plan(500) });
      subscriptionStatus = 'canceled';
      return { id: subId, status: subscriptionStatus };
    });
    const result = await controller.cancel(orgId, { immediate: true }, req);
    expect(result.refund).toMatchObject({ amount: 500, settled: true, error: null });
    expect(await read()).toMatchObject({ status: 'succeeded', lease: null, plan: plan(500),
      executed: [{ paymentIntent: 'pi_rd10', amount: 500, status: 'succeeded' }] });
    expect(sdk.refunds.create).toHaveBeenCalledTimes(1);
  });

  for (const status of ['pending', 'failed', 'submitted', 'executing'] as const) {
    it.each(['null', 'missing'] as const)(`re-plans an unbound legacy %s checkpoint under a ${status} lease from complete fresh facts`, async (kind) => {
      // The stored 900 is stale; the actual unused paid invoice is 500. No live refund exists.
      await seed(plan(900), status, null, true);
      if (kind === 'missing') await col().updateOne({ _id: subId }, { $unset: { executed: '' } });
      expect((await retry()).refund).toMatchObject({ amount: 500, settled: true, error: null });
      expect(await read()).toMatchObject({ status: 'succeeded', plan: { total: 500, inputs: { version: 2,
        refundSourcesDigest: createHash('sha256').update(JSON.stringify([])).digest('hex') } },
        executed: [{ amount: 500, refundId: 're_rd11' }] });
      expect(sdk.invoices.list).toHaveBeenCalled();
      expect(sdk.subscriptions.retrieve).toHaveBeenCalled();
      expect(sdk.refunds.create).toHaveBeenCalledTimes(1);
      expect(sdk.refunds.create.mock.calls[0][0].amount).toBe(500);
    });
  }

  for (const liveStatus of ['succeeded', 'pending', 'requires_action'] as const) {
    it.each(['null', 'missing'] as const)(`holds an unbound legacy %s checkpoint with an orphan ${liveStatus} refund without paying again`, async (kind) => {
      await seed(plan(500), 'failed', null, true);
      if (kind === 'missing') await col().updateOne({ _id: subId }, { $unset: { executed: '' } });
      refundStatus = liveStatus;
      createRefund({ payment_intent: 'pi_rd10', amount: 500,
        metadata: { spotctlSubscription: subId, kind: 'immediate-cancel-unused' } });
      expect((await retry()).refund).toMatchObject({ settled: false, error: null,
        held: { reason: 'changed-during-refund' } });
      expect(await read()).toMatchObject({ status: 'held', executed: [] });
      expect(sdk.invoices.list).toHaveBeenCalled();
      expect(sdk.refunds.create).not.toHaveBeenCalled();
      expect(ledger).toHaveLength(1);
    });
  }

  it.each(['null', 'missing'] as const)('recovers a v2-bound plan with a %s checkpoint from the exact provider refund without a second refund', async (kind) => {
    await seed(plan(500), 'failed', null);
    if (kind === 'missing') await col().updateOne({ _id: subId }, { $unset: { executed: '' } });
    createRefund({ payment_intent: 'pi_rd10', amount: 500,
      metadata: { spotctlSubscription: subId, kind: 'immediate-cancel-unused' } });
    expect((await retry()).refund).toMatchObject({ settled: true, error: null });
    expect(sdk.invoices.list).toHaveBeenCalled();
    expect(sdk.refunds.create).not.toHaveBeenCalled();
    expect(ledger).toHaveLength(1);
    expect((await read())?.executed).toEqual([{ paymentIntent: 'pi_rd10', amount: 500, refundId: 're_rd11', status: 'succeeded' }]);
  });

  it('does not pay an unbound legacy plan when complete provider facts cannot be read', async () => {
    await seed(plan(900), 'failed', null, true);
    sdk.invoices.list.mockImplementationOnce(() => ({ autoPagingToArray: async () => { throw new Error('synthetic history unavailable'); } }));
    expect((await retry()).refund).toMatchObject({ settled: false, error: expect.stringMatching(/history unavailable/) });
    expect(await read()).toMatchObject({ status: 'failed', plan: { total: 900 } });
    expect((await read())?.plan.inputs).toBeUndefined();
    expect(sdk.refunds.create).not.toHaveBeenCalled();
    expect(ledger).toHaveLength(0);
  });

  it('persists the first allocation before a later provider failure, then retries only the unfinished allocation', async () => {
    await seed(plan(500, 700));
    sdk.refunds.create.mockImplementationOnce(async (params) => createRefund(params))
      .mockImplementationOnce(async () => {
        expect((await read())?.executed).toHaveLength(1);
        throw new Error('synthetic second allocation failure');
      });
    expect((await retry()).refund.error).toMatch(/second allocation failure/);
    expect(await read()).toMatchObject({ status: 'failed', executed: [{ paymentIntent: 'pi_rd10', amount: 500 }] });
    sdk.refunds.list.mockClear(); sdk.refunds.create.mockClear();
    expect((await retry()).refund).toMatchObject({ settled: true, amount: 1200 });
    // The identity guard re-reads every funding payment; only the unfinished allocation may create money.
    expect(sdk.refunds.list.mock.calls.map(([p]) => p.payment_intent)).toEqual(expect.arrayContaining(['pi_rd10', 'pi_rd11']));
    expect(sdk.refunds.create.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_rd11', amount: 700 });
    expect(sdk.refunds.create).toHaveBeenCalledTimes(1);
    expect((await read())?.executed).toHaveLength(2);
  });

  it('refuses a concurrent retry while the first lease is fresh', async () => {
    await seed();
    const started = gate(), release = gate();
    sdk.refunds.create.mockImplementationOnce(async (params) => {
      started.release(); await release.promise; return createRefund(params);
    });
    const first = retry();
    try {
      await started.promise;
      expect((await retry()).refund).toMatchObject({ settled: false, error: expect.stringMatching(/executing|progress/i) });
    } finally { release.release(); }
    expect((await first).refund.settled).toBe(true);
    expect(sdk.refunds.create).toHaveBeenCalledTimes(1);
  });

  it('fences an old owner after stale takeover before it can send the next allocation', async () => {
    await seed(plan(500, 700));
    const started = gate(), release = gate();
    sdk.refunds.create.mockImplementationOnce(async (params) => {
      const refund = createRefund(params); started.release(); await release.promise; return refund;
    });
    const oldOwner = retry();
    let takeover: Awaited<ReturnType<typeof retry>> | undefined;
    try {
      await started.promise;
      await col().updateOne({ _id: subId }, { $set: { 'lease.at': new Date(Date.now() - 180_000) } });
      takeover = await retry();
      expect(takeover.refund.settled).toBe(true);
    } finally { release.release(); }
    expect((await oldOwner).refund.error).toMatch(/lost the refund execution lease/);
    expect(await read()).toMatchObject({ status: 'succeeded', lease: null, executed: takeover?.refund.refunds });
    expect(sdk.refunds.create.mock.calls.map(([p]) => p.payment_intent)).toEqual(['pi_rd10', 'pi_rd11']);
  });

  it('preserves a webhook update during execution, keeps pending submitted, and promotes after the final webhook', async () => {
    await seed(plan(500, 700)); refundStatus = 'pending';
    sdk.refunds.create.mockImplementationOnce(async (params) => createRefund(params))
      .mockImplementationOnce(async (params) => {
        expect((await read())?.executed?.[0].status).toBe('pending');
        await settle('re_rd11', 'succeeded');
        return createRefund(params);
      });
    expect((await retry()).refund).toMatchObject({ settled: false, error: null });
    expect(await read()).toMatchObject({ status: 'submitted', executed: [{ status: 'succeeded' }, { status: 'pending' }] });
    await settle('re_rd12', 'succeeded');
    expect(await read()).toMatchObject({ status: 'succeeded', executed: [{ status: 'succeeded' }, { status: 'succeeded' }] });
  });

  const checkpoint = { paymentIntent: 'pi_rd10', amount: 500, refundId: 're_valid', status: 'succeeded' };
  it.each([
    ['object', { accidental: 'object' }], ['string', 'corrupt'], ['null entry', [null]],
    ['amount mismatch', [{ ...checkpoint, amount: 499 }]], ['foreign allocation', [{ ...checkpoint, paymentIntent: 'pi_foreign' }]],
    ['missing refund id', [{ ...checkpoint, refundId: '' }]], ['invalid status', [{ ...checkpoint, status: 'invented' }]],
    ['fractional amount', [{ ...checkpoint, amount: 500.5 }]],
    ['duplicate refund id', [checkpoint, { ...checkpoint, status: 'failed' }]],
    ['duplicate active allocation', [checkpoint, { ...checkpoint, refundId: 're_duplicate' }]],
  ] as Array<[string, unknown]>)('rejects %s without refund SDK calls or discarding stored evidence', async (_name, executed) => {
    await seed(plan(500), 'pending', executed);
    const result = await retry();
    expect(result.refund).toMatchObject({ settled: false, error: expect.stringMatching(/invalid refund checkpoints/) });
    expect(await read()).toMatchObject({ status: 'failed', lease: null, executed });
    expect(sdk.refunds.list).not.toHaveBeenCalled();
    expect(sdk.refunds.create).not.toHaveBeenCalled();
  });

  it.each([
    [false, plan(500), plan(100, 150)],
    [false, plan(200, 300), plan(250)], // fewer allocations also detects settlement using the old count
    [true, plan(500), plan(250)],
  ] as const)('uses the acquired plan after an aborted/replan race, including error=%s response amounts', async (fail, old, replacement) => {
    await seed(old, 'aborted', null);
    invoices = invoicesFor(replacement);
    const retrieved = gate(), releaseRetrieve = gate(), canceled = gate(), releaseCancel = gate();
    sdk.subscriptions.retrieve.mockImplementationOnce(async () => {
      retrieved.release(); await releaseRetrieve.promise;
      return { id: subId, status: 'canceled', schedule: null, canceled_at: canceledAtUnix as number | null, ended_at: endedAtUnix as number | null };
    });
    sdk.subscriptions.cancel.mockImplementationOnce(async () => {
      subscriptionStatus = 'canceled'; canceled.release(); await releaseCancel.promise;
      return { id: subId, status: subscriptionStatus };
    });
    if (fail) sdk.refunds.create.mockRejectedValue(new Error('synthetic SDK failure'));
    const retried = retry();
    await retrieved.promise;
    const cancel = controller.cancel(orgId, { immediate: true }, req);
    try {
      await canceled.promise;
      // A recomputed plan also records what it was computed FROM (refund review M1) — the amounts are the point here,
      // and the recorded inputs must describe the very invoices the replacement was computed from.
      expect(withoutInputs((await read())?.plan)).toEqual({ ...replacement, metadataGeneration: 1 });
      expect((await read())?.plan.inputs?.paidInvoices).toEqual(invoices.map((i) => i.id).sort());
      releaseRetrieve.release();
      expect((await retried).refund).toMatchObject({ amount: 250, currency: 'usd', settled: !fail,
        error: fail ? 'synthetic SDK failure' : null });
    } finally { releaseRetrieve.release(); releaseCancel.release(); }
    await cancel;
    expect(withoutInputs((await read())?.plan)).toEqual({ ...replacement, metadataGeneration: 1 });
    expect(sdk.refunds.create.mock.calls.every(([p]) => p.amount !== 500)).toBe(true);
    if (!fail) {
      expect(sdk.refunds.create.mock.calls.map(([p]) => p.amount)).toEqual(replacement.allocations.map((a) => a.amount));
      expect(await read()).toMatchObject({ status: 'succeeded', executed: replacement.allocations.map((a) => ({ amount: a.amount })) });
    }
  });

  it('retains failed-attempt history without stranding a valid replacement (known F14 still needs a convergence retry)', async () => {
    await seed(plan(500), 'failed', [{ ...checkpoint, refundId: 're_old', status: 'failed' }, checkpoint]);
    expect((await retry()).refund.settled).toBe(false);
    expect(await read()).toMatchObject({ status: 'failed', executed: [checkpoint] });
    expect((await retry()).refund.settled).toBe(true);
    expect(sdk.refunds.list).not.toHaveBeenCalled();
    expect(sdk.refunds.create).not.toHaveBeenCalled();
  });

  it.each(['none', 'succeeded'] as const)('keeps terminal %s retry a no-op', async (status) => {
    await seed(status === 'none' ? plan() : plan(500), status, status === 'none' ? [] : [checkpoint]);
    const before = await read();
    expect((await retry()).refund.settled).toBe(true);
    expect(await read()).toEqual(before);
    expect(sdk.invoices.list).not.toHaveBeenCalled();
    expect(sdk.refunds.list).not.toHaveBeenCalled();
    expect(sdk.refunds.create).not.toHaveBeenCalled();
  });

  /**
   * B06 — a zero-amount plan must not be terminal before the cancel is known to have landed.
   *
   * Found by the 2026-09-10 independent review with a real-Mongo reproduction. The record was written straight to
   * 'none' — a TERMINAL SUCCESS — at plan time. The proved-failed branch only aborts a 'planned' record and the
   * replan condition only fires on an absent or 'aborted' prior, so a failed zero-amount cancel left a permanent
   * 'none'. The customer then paid for a real period, cancelled again, and that stale zero answered for it.
   *
   * These live in the REAL-MONGO suite on purpose. The defect is not inside any one function: it is the CAS
   * filter, the replan predicate and the stored status disagreeing about what 'none' means. A fake collection
   * would have satisfied all three separately and stayed green — the exact shape the review criticised.
   */
  it('B06: a zero-amount plan whose cancel is PROVED not to have landed aborts — it does not become terminal', async () => {
    invoices = []; // nothing refundable → computeRefundPlan totals 0
    sdk.subscriptions.cancel.mockImplementation(async () => { throw new Error('cancel rejected'); });

    await expect(controller.cancel(orgId, { immediate: true }, req)).rejects.toThrow(/cancel rejected/);

    // 'aborted', never 'none': the subscription is still live, so nothing about this is finished.
    expect(await read()).toMatchObject({ status: 'aborted' });
    expect(subscriptionStatus).toBe('active');
  });

  it('B06: after that failure a newly paid period is REPLANNED and actually refunded — not answered with the stale zero', async () => {
    invoices = [];
    sdk.subscriptions.cancel.mockImplementation(async () => { throw new Error('cancel rejected'); });
    await expect(controller.cancel(orgId, { immediate: true }, req)).rejects.toThrow(/cancel rejected/);

    // The customer keeps the subscription and pays for a period that IS refundable.
    invoices = invoicesFor(plan(500));
    sdk.subscriptions.cancel.mockImplementation(async () => { subscriptionStatus = 'canceled'; return { id: subId, status: subscriptionStatus }; });

    const out = await controller.cancel(orgId, { immediate: true }, req);

    // The whole point: 500 owed, 500 returned. Before the fix this was 0 with settled:true and no SDK call.
    expect(out.refund?.amount).toBe(500);
    expect(sdk.refunds.create).toHaveBeenCalled();
    expect(await read()).toMatchObject({ plan: expect.objectContaining({ total: 500 }) });
  });

  it('B06: a zero-amount plan whose cancel DOES land is terminal none, settled, with no refund call', async () => {
    // The legitimate case the fix must not disturb: nothing was owed and the cancel happened.
    invoices = [];
    const out = await controller.cancel(orgId, { immediate: true }, req);
    expect(subscriptionStatus).toBe('canceled');
    expect(out.refund).toMatchObject({ amount: 0, settled: true });
    expect(await read()).toMatchObject({ status: 'none' });
    expect(sdk.refunds.create).not.toHaveBeenCalled();
  });

  /**
   * B01 — "the subscription is canceled" does not say WHICH cancellation, and a plan is computed for one.
   *
   * The reported failure: attempt #1 freezes 500 for an unused remainder and its cancel comes back ambiguous, so
   * the plan is preserved rather than aborted. The customer keeps the service and consumes the whole period. A
   * later cancellation ends the subscription, the self-heal sees `canceled: true`, and the frozen 500 is paid out
   * for time that was used.
   *
   * The pair below is the whole point. The first test alone would be satisfied by recomputing at the PRESENT
   * instant, which is the obvious repair and underpays a customer whose subscription really did end weeks ago —
   * the second test is that counterexample, and the two together only pass if the plan is re-based onto the
   * instant the subscription ACTUALLY ended.
   */
  describe('B01 — a plan answers the cancellation it was computed for', () => {
    // One paid period, fixed in time, so "early in the period" and "after it ended" are unambiguous instants.
    const periodStart = Math.floor(Date.UTC(2026, 6, 1) / 1000);
    const periodEnd = Math.floor(Date.UTC(2026, 6, 31) / 1000);
    const earlyInPeriod = new Date(Date.UTC(2026, 6, 2)); // attempt #1: almost all of it unused
    const afterItEnded = new Date(Date.UTC(2026, 7, 15)); // a later cancellation: nothing left unused

    const paidPeriod = () => [{
      id: 'in_b01', status: 'paid', created: periodStart, currency: 'usd', amount_paid: 1000, ...finalised(1000),
      lines: { data: [{ amount: 1000, period: { start: periodStart, end: periodEnd }, ...SUBSCRIPTION_LINE }], has_more: false },
      payments: { data: [{ status: 'paid', amount_paid: 1000, payment: { payment_intent: 'pi_b01' } }], has_more: false },
    }];

    async function seedAmbiguousAttempt() {
      // Exactly what an ambiguous cancel leaves behind: a frozen plan, its basis, and no execution.
      await col().insertOne({
        _id: subId, rootOrgId: orgId, plan: plan(1000), status: 'planned', executed: [], lease: null, error: null,
        basisAt: earlyInPeriod, attemptId: 'attempt-one', attemptIdSource: 'minted', mode: 'immediate',
        createdAt: earlyInPeriod, updatedAt: earlyInPeriod,
      } as unknown as PlatformRefundDoc);
    }

    it('a LATER cancellation does not get answered with the earlier attempt\'s frozen amount', async () => {
      invoices = paidPeriod();
      await seedAmbiguousAttempt();
      subscriptionStatus = 'canceled';
      sdk.subscriptions.retrieve.mockResolvedValue({
        id: subId, status: 'canceled', canceled_at: Math.floor(afterItEnded.getTime() / 1000), ended_at: Math.floor(afterItEnded.getTime() / 1000), schedule: null,
      });

      const out = await retry();

      // The period was fully used by the time this cancellation happened, so nothing is owed for it.
      expect(out.refund).toMatchObject({ amount: 0, settled: true });
      expect(sdk.refunds.create).not.toHaveBeenCalled();
      // The correction is recorded, not silent: what the plan used to say is still readable.
      expect(await read()).toMatchObject({ status: 'none', rebasedFrom: expect.objectContaining({ total: 1000 }) });
    });

    it('but a cancellation that DID happen at the attempt\'s instant still pays the full amount', async () => {
      // The counterexample. If this passed by recomputing "now", it would answer 0 and underpay.
      invoices = paidPeriod();
      await seedAmbiguousAttempt();
      subscriptionStatus = 'canceled';
      sdk.subscriptions.retrieve.mockResolvedValue({
        id: subId, status: 'canceled', canceled_at: Math.floor(earlyInPeriod.getTime() / 1000), ended_at: Math.floor(earlyInPeriod.getTime() / 1000), schedule: null,
      });

      const out = await retry();

      expect(out.refund?.amount).toBeGreaterThan(0);
      expect(sdk.refunds.create).toHaveBeenCalled();
    });

    it('a cancellation Stripe cannot date is REFUSED, not guessed at', async () => {
      invoices = paidPeriod();
      await seedAmbiguousAttempt();
      subscriptionStatus = 'canceled';
      sdk.subscriptions.retrieve.mockResolvedValue({ id: subId, status: 'canceled', canceled_at: null, ended_at: null, schedule: null });

      const out = await retry();

      expect(out.refund?.settled).toBe(false);
      expect(out.refund?.error).toMatch(/did not report when/);
      expect(sdk.refunds.create).not.toHaveBeenCalled();
      expect(await read()).toMatchObject({ status: 'planned' }); // untouched — nothing was assumed
    });
  });

  /**
   * B04 — Stripe does not promise webhook order, and this write used to take whatever arrived last.
   *
   * A `pending` delivered after its own `succeeded` left the record saying succeeded and its checkpoint saying
   * pending: two halves of one answer disagreeing permanently, with nothing to say which was true.
   */
  describe('B04 — a late event does not move a settled checkpoint backwards', () => {
    it('a `pending` arriving AFTER `succeeded` leaves the checkpoint settled', async () => {
      await seed(plan(500), 'submitted', [{ ...checkpoint, status: 'pending' }]);
      await settle(checkpoint.refundId, 'succeeded');
      expect((await read())?.executed?.[0]).toMatchObject({ status: 'succeeded' });

      // The reordered delivery. It must be ACKED — throwing would make Stripe redeliver it forever — and change
      // nothing.
      await settle(checkpoint.refundId, 'pending');

      expect((await read())?.executed?.[0]).toMatchObject({ status: 'succeeded' });
    });

    it('but a genuine LATE FAILURE is still applied — the rule refuses a step backwards, not a correction', async () => {
      // A refund can be reported succeeded and then fail days later at the bank. Freezing terminal statuses would
      // replace a visible disagreement with a silently suppressed failure, which is the worse of the two.
      await seed(plan(500), 'submitted', [{ ...checkpoint, status: 'pending' }]);
      await settle(checkpoint.refundId, 'succeeded');
      await settle(checkpoint.refundId, 'failed');

      // My first version of this asserted the checkpoint now reads 'failed'. It does not, and the system is
      // right: a dead checkpoint is DROPPED so a retry re-attempts exactly that allocation (the F14 behaviour).
      // What "applied" means here is that the record demoted and the allocation became retryable again.
      const after = await read();
      expect(after).toMatchObject({ status: 'failed' });
      expect(after?.executed ?? []).toHaveLength(0);
    });

    it('an ordinary forward step still lands', async () => {
      await seed(plan(500), 'submitted', [{ ...checkpoint, status: 'pending' }]);
      await settle(checkpoint.refundId, 'succeeded');
      expect((await read())?.executed?.[0]).toMatchObject({ status: 'succeeded' });
    });
  });

  /**
   * B02 — the terminal state must converge from every state that can legitimately hold a settled plan.
   *
   * The promotion used to match only `submitted`, and the state it missed is the one a RETRY produces: an
   * allocation fails, the record is marked failed, the operator retries, the replacement succeeds — and the
   * webhook that carries "everything settled" matched nothing. The money was fully refunded and the record said
   * failed forever, with a stale error beside it.
   */
  describe('B02 — a settled plan converges from failed, not only from submitted', () => {
    it('a FAILED record whose allocations all settle is promoted, and its stale error is cleared', async () => {
      await seed(plan(500), 'failed', [{ ...checkpoint, status: 'pending' }]);
      await col().updateOne({ _id: subId }, { $set: { error: 'refund re_old did not settle' } });

      await settle(checkpoint.refundId, 'succeeded');

      expect(await read()).toMatchObject({ status: 'succeeded', error: null });
    });

    it('a PENDING record settles too — an executor that died after Stripe succeeded still converges', async () => {
      await seed(plan(500), 'pending', [{ ...checkpoint, status: 'pending' }]);
      await settle(checkpoint.refundId, 'succeeded');
      expect(await read()).toMatchObject({ status: 'succeeded' });
    });

    it('an EXECUTING record is left to its lease-holder — promoting underneath it is the mistake, not the fix', async () => {
      await seed(plan(500), 'executing', [{ ...checkpoint, status: 'pending' }]);
      await settle(checkpoint.refundId, 'succeeded');
      expect((await read())?.status).toBe('executing');
    });

    it('the ordinary submitted promotion is unchanged', async () => {
      await seed(plan(500), 'submitted', [{ ...checkpoint, status: 'pending' }]);
      await settle(checkpoint.refundId, 'succeeded');
      expect(await read()).toMatchObject({ status: 'succeeded' });
    });
  });

  /**
   * Three defects an independent review found in the FIRST versions of these fixes. Each is a case where my own
   * change made things worse, so each is pinned here rather than only argued in a comment.
   */
  describe('regressions the first attempt introduced', () => {
    const periodStart = Math.floor(Date.UTC(2026, 6, 1) / 1000);
    const periodEnd = Math.floor(Date.UTC(2026, 6, 31) / 1000);
    const earlyInPeriod = new Date(Date.UTC(2026, 6, 2));
    const afterItEnded = new Date(Date.UTC(2026, 7, 15));
    const paidPeriod = () => [{
      id: 'in_reg', status: 'paid', created: periodStart, currency: 'usd', amount_paid: 1000, ...finalised(1000),
      lines: { data: [{ amount: 1000, period: { start: periodStart, end: periodEnd }, ...SUBSCRIPTION_LINE }], has_more: false },
      payments: { data: [{ status: 'paid', amount_paid: 1000, payment: { payment_intent: 'pi_reg' } }], has_more: false },
    }];

    it('B01: a NEW cancel does not refund a figure the EARLIER attempt computed', async () => {
      /**
       * The first fix re-based only inside the retry/self-heal path. The cancel path still promoted a reused
       * frozen plan straight to `pending`, so an ambiguous earlier attempt's 500 was paid for a period the
       * customer had since consumed. Same rule, the other door.
       */
      invoices = paidPeriod();
      await col().insertOne({
        _id: subId, rootOrgId: orgId, plan: plan(1000), status: 'planned', executed: [], lease: null, error: null,
        basisAt: earlyInPeriod, attemptId: 'attempt-one', attemptIdSource: 'minted', mode: 'immediate',
        createdAt: earlyInPeriod, updatedAt: earlyInPeriod,
      } as unknown as PlatformRefundDoc);
      canceledAtUnix = Math.floor(afterItEnded.getTime() / 1000); endedAtUnix = canceledAtUnix;

      const out = await controller.cancel(orgId, { immediate: true }, req);

      // The period was fully used by the time this cancellation happened, so nothing is owed for it.
      expect(out.refund).toMatchObject({ amount: 0, settled: true });
      expect(sdk.refunds.create).not.toHaveBeenCalled();
      expect(await read()).toMatchObject({ status: 'none' });
    });

    it('B01: and the counterexample still holds on the cancel path — a cancellation at the attempt\'s instant pays in full', async () => {
      invoices = paidPeriod();
      await col().insertOne({
        _id: subId, rootOrgId: orgId, plan: plan(1000), status: 'planned', executed: [], lease: null, error: null,
        basisAt: earlyInPeriod, attemptId: 'attempt-one', attemptIdSource: 'minted', mode: 'immediate',
        createdAt: earlyInPeriod, updatedAt: earlyInPeriod,
      } as unknown as PlatformRefundDoc);
      canceledAtUnix = Math.floor(earlyInPeriod.getTime() / 1000); endedAtUnix = canceledAtUnix;

      const out = await controller.cancel(orgId, { immediate: true }, req);

      expect(out.refund?.amount).toBeGreaterThan(0);
      expect(sdk.refunds.create).toHaveBeenCalled();
    });

    it('B06: the status a cancel writes always agrees with the plan the DOCUMENT holds', async () => {
      /**
       * The first fix derived the status from a LOCAL total. With two concurrent cancels the create is
       * `$setOnInsert`, so the FIRST document survives while the second caller keeps its own total — and a caller
       * that computed zero settled somebody else's owed plan at `none`. Plan and status are now written from one
       * recomputation, so they cannot disagree; this asserts that as an invariant rather than trusting the shape.
       */
      invoices = paidPeriod();
      canceledAtUnix = Math.floor(earlyInPeriod.getTime() / 1000); endedAtUnix = canceledAtUnix;
      await controller.cancel(orgId, { immediate: true }, req);

      const rec = await read();
      expect(rec).toBeTruthy();
      const claimsNothingOwed = rec!.status === 'none';
      expect(claimsNothingOwed).toBe(rec!.plan.total === 0);
    });

    it('B02: the version guard does not break the ordinary promotion it now carries', async () => {
      /**
       * HONEST SCOPE. The defect this guard closes is a lost update — a handler that read all-succeeded resuming
       * after another marked the record `failed` — and reproducing that interleaving needs a pause between the
       * handler's read and its write, which this code has no seam for. So the INTERLEAVING is pinned at the unit
       * level instead (`billing.controller.spec.ts` asserts the promotion filter carries `updatedAt`), and what
       * this test proves is the other half: adding a version to that filter did not break the normal path.
       *
       * Said rather than implied, because a test named for a race that does not race is worse than no test.
       */
      await seed(plan(500), 'submitted', [{ ...checkpoint, status: 'pending' }]);
      await settle(checkpoint.refundId, 'succeeded');
      expect(await read()).toMatchObject({ status: 'succeeded', error: null });
    });
  });

  /**
   * B03 + B08 — two writers judge this record, and a verdict is only valid against the checkpoints it read.
   *
   * B03: the executor's lease answers "am I still the executor?" and says nothing about a webhook having changed
   * a checkpoint in between; it wrote its stale verdict and a FAILED refund was recorded as complete.
   * B08: the first repair guarded on `updatedAt`, and a Date is not a version — two writes inside one
   * millisecond carry the same value and a controlled test walked straight through it.
   *
   * HONEST SCOPE, because it would be easy to overclaim: the interleaving itself has no seam to pause on, so
   * what these pin is the MECHANISM the guard rests on — that the version moves whenever the checkpoints move,
   * and that it cannot collide the way a timestamp can. The filters that use it are pinned at the unit level.
   */
  describe('B03/B08 — the checkpoint version', () => {
    it('moves whenever a checkpoint changes, so a stale verdict cannot match', async () => {
      await seed(plan(500), 'submitted', [{ ...checkpoint, status: 'pending' }]);
      const before = (await read())?.checkpointsRev ?? 0;

      await settle(checkpoint.refundId, 'succeeded');

      expect((await read())?.checkpointsRev ?? 0).toBeGreaterThan(before);
    });

    it('is a COUNTER, not a clock — two writes in the same millisecond get different versions', async () => {
      // The exact shape that defeated the `updatedAt` guard.
      await seed(plan(500), 'submitted', [{ ...checkpoint, status: 'pending' }]);
      const start = (await read())?.checkpointsRev ?? 0;

      await col().updateOne({ _id: subId }, { $inc: { checkpointsRev: 1 }, $set: { updatedAt: new Date(1_000) } } as never);
      await col().updateOne({ _id: subId }, { $inc: { checkpointsRev: 1 }, $set: { updatedAt: new Date(1_000) } } as never);

      const after = await read();
      expect(after?.checkpointsRev).toBe(start + 2);
      // …while the timestamp the first guard used is identical across both writes.
      expect(after?.updatedAt.getTime()).toBe(1_000);
    });

    it('a row written BEFORE the field exists fences at 0 rather than matching nothing', async () => {
      // Legacy rows carry no `checkpointsRev`. `atCheckpointRev(0)` must still find them, or every existing
      // record would become unwritable the moment this shipped.
      await col().insertOne({
        _id: subId, rootOrgId: orgId, plan: plan(500), status: 'submitted',
        executed: [{ ...checkpoint, status: 'pending' }], lease: null, error: null,
        createdAt: new Date(), updatedAt: new Date(),
      } as unknown as PlatformRefundDoc);
      expect((await read())?.checkpointsRev).toBeUndefined();

      await settle(checkpoint.refundId, 'succeeded');

      expect(await read()).toMatchObject({ status: 'succeeded' });
    });
  });
});
