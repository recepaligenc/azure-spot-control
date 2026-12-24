import { refundHoldReview } from './platform-billing.controller';
import { validate } from 'class-validator';
import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { PlatformBillingController , PlatformTerminateDto} from './platform-billing.controller';
import { RefundPlanDriftError, StripeService } from './stripe.service';
import { liveRefundState } from './platform-billing.controller';
import { isDeepStrictEqual, types } from 'node:util';

type RefundRow = Record<string, unknown>;

/** Only the Mongo operations used by these controller tests; unsupported operations fail loudly.
 * Reads/writes cross a deep-copy boundary like the driver, and an invalid update never partly commits.
 * The separate real-Mongo suite is the authority for database behavior, not this small double. */
function refundCollection(store: Map<string, RefundRow>) {
  const snapshot = <T>(value: T): T => structuredClone(value);
  const at = (doc: RefundRow, path: string): unknown => path.split('.').reduce<unknown>(
    (value, key) => value && typeof value === 'object' ? (value as RefundRow)[key] : undefined, doc,
  );
  const set = (doc: RefundRow, path: string, value: unknown) => {
    const keys = path.split('.');
    let target = doc;
    for (const key of keys.slice(0, -1)) {
      if (!(key in target)) target[key] = {};
      if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) throw new Error(`cannot set nested field ${path}`);
      target = target[key] as RefundRow;
    }
    target[keys.at(-1)!] = snapshot(value);
  };
  const matches = (doc: RefundRow, filter: RefundRow): boolean => Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return (expected as RefundRow[]).some((clause) => matches(doc, clause));
    if (key.startsWith('$')) throw new Error(`unsupported filter ${key}`);
    const value = at(doc, key);
    if (expected && typeof expected === 'object' && !types.isDate(expected)) {
      const operators = Object.entries(expected);
      return operators.every(([operator, operand]) => {
        // `null` in a filter matches a MISSING field as well as an explicit null — real Mongo's rule, and the
        // reason `atCheckpointRev(0)` is written as `$in: [0, null]`. A double that missed this would be
        // STRICTER than the database and would fail a write the database accepts.
        if (operator === '$in') return (operand as unknown[]).some((candidate) => isDeepStrictEqual(value, candidate) || (candidate === null && value === undefined));
        if (operator === '$lt' && types.isDate(value) && types.isDate(operand)) return value.getTime() < operand.getTime();
        if (operator === '$lt' && value == null) return false;
        throw new Error(`unsupported filter comparison ${operator}`);
      });
    }
    return isDeepStrictEqual(value, expected);
  });
  const expression = (value: unknown, doc: RefundRow): unknown => {
    if (typeof value === 'string' && value.startsWith('$')) return snapshot(at(doc, value.slice(1)));
    if (Array.isArray(value)) return value.map((item) => expression(item, doc));
    if (value && typeof value === 'object' && !types.isDate(value)) {
      const entries = Object.entries(value);
      if (entries.length === 1 && entries[0][0] === '$ifNull') {
        const args = entries[0][1] as unknown[];
        if (!Array.isArray(args) || args.length !== 2) throw new Error('unsupported $ifNull arguments');
        return expression(args[0], doc) ?? expression(args[1], doc);
      }
      if (entries.some(([key]) => key.startsWith('$'))) throw new Error('unsupported aggregation expression');
      return Object.fromEntries(entries.map(([key, item]) => [key, expression(item, doc)]));
    }
    return snapshot(value);
  };
  const apply = (source: RefundRow, update: RefundRow | RefundRow[], inserting = false): RefundRow => {
    const doc = snapshot(source);
    if (Array.isArray(update)) {
      for (const stage of update) {
        if (Object.keys(stage).length !== 1 || !stage.$set) throw new Error('unsupported aggregation update stage');
        const before = snapshot(doc);
        for (const [path, value] of Object.entries(stage.$set as RefundRow)) set(doc, path, expression(value, before));
      }
      return doc;
    }
    for (const [operator, fields] of Object.entries(update)) {
      if (!['$setOnInsert', '$set', '$push', '$pull', '$inc', '$max'].includes(operator)) throw new Error(`unsupported update ${operator}`);
      if (operator === '$setOnInsert' && !inserting) continue;
      for (const [path, value] of Object.entries(fields as RefundRow)) {
        // `$max` on a MISSING field SETS it; otherwise it keeps the LARGER value. Modelled because the retry
        // stamp relies on exactly that monotonicity — a double that fell back to `$set` here would accept the
        // backwards write the production code uses `$max` to refuse, and the test would prove the opposite of
        // what it claims (dates compare by instant, as Mongo does).
        if (operator === '$max') {
          const current = at(doc, path);
          const next = value as unknown;
          const asNum = (v: unknown) => (types.isDate(v) ? (v as Date).getTime() : (v as number));
          if (current === undefined || current === null || asNum(next) > asNum(current)) set(doc, path, next);
          continue;
        }
        // `$inc` on a MISSING field starts from 0, which is what real Mongo does — and what makes
        // `checkpointsRev` usable on rows written before the field existed.
        if (operator === '$inc') set(doc, path, (Number(at(doc, path) ?? 0)) + Number(value));
        else if (operator === '$set' || operator === '$setOnInsert') set(doc, path, value);
        else if (operator === '$push') {
          const array = at(doc, path);
          if (array !== undefined && !Array.isArray(array)) throw new Error(`The field '${path}' must be an array`);
          set(doc, path, [...((array as unknown[] | undefined) ?? []), value]);
        } else if (operator === '$pull') {
          const array = at(doc, path);
          if (array === undefined) continue;
          if (!Array.isArray(array)) throw new Error(`The field '${path}' must be an array`);
          set(doc, path, array.filter((entry) => !matches(entry as RefundRow, value as RefundRow)));
        } else throw new Error(`unsupported update ${operator}`);
      }
    }
    return doc;
  };
  const find = (filter: RefundRow) => [...store.entries()].find(([, doc]) => matches(doc, filter));
  return {
    findOne: async (filter: RefundRow) => snapshot(find(filter)?.[1] ?? null),
    updateOne: async (filter: RefundRow, update: RefundRow | RefundRow[], options?: { upsert?: boolean }) => {
      const found = find(filter);
      if (found) {
        store.set(found[0], apply(found[1], update));
        return { matchedCount: 1, upsertedCount: 0 };
      }
      if (!options?.upsert) return { matchedCount: 0, upsertedCount: 0 };
      if (typeof filter._id !== 'string') throw new Error('upsert requires a string _id');
      if (store.has(filter._id)) throw new Error('duplicate _id');
      store.set(filter._id, apply({ _id: filter._id }, update, true));
      return { matchedCount: 0, upsertedCount: 1 };
    },
    /**
     * UPSERT IS MODELLED HERE TOO (2026-09-25). It was not, and the double did not fail loudly about it as its
     * header promises — it silently returned null, so a caller that upserts looked to the test exactly like a
     * caller whose filter did not match. The duplicate-_id throw matters as much as the insert: it is how the
     * real driver reports losing the create race, and a double that quietly inserted instead would hide the very
     * concurrency the caller is trying to lose safely.
     */
    findOneAndUpdate: async (filter: RefundRow, update: RefundRow | RefundRow[], options?: { returnDocument?: 'before' | 'after'; upsert?: boolean }) => {
      const found = find(filter);
      if (!found) {
        if (!options?.upsert) return null;
        if (typeof filter._id !== 'string') throw new Error('upsert requires a string _id');
        if (store.has(filter._id)) throw new Error('duplicate _id');
        const created = apply({ _id: filter._id }, update, true);
        store.set(filter._id, created);
        return snapshot(options?.returnDocument === 'after' ? created : null);
      }
      const next = apply(found[1], update);
      store.set(found[0], next);
      return snapshot(options?.returnDocument === 'after' ? next : found[1]);
    },
    find: (filter: RefundRow = {}) => ({
      sort: (order: Record<string, 1 | -1>) => ({
        toArray: async () => snapshot([...store.values()].filter((doc) => matches(doc, filter)).sort((a, b) => {
          for (const [path, direction] of Object.entries(order)) {
            const left = at(a, path) as Date;
            const right = at(b, path) as Date;
            const difference = left.getTime() - right.getTime();
            if (difference) return difference * direction;
          }
          return 0;
        })),
      }),
    }),
  };
}

/**
 * Three collections, told apart — and `platform_refunds` HONOURS its status filter.
 *
 * It used to answer every unknown collection with the orgs array, so the per-org outstanding-refund count read
 * a list of organisations, found no `rootOrgId`, and produced zero for everybody. A double that always answers
 * zero cannot fail, which would have made the U03 count untestable while looking tested.
 */
const mkMongo = (
  subs: Array<Record<string, unknown>>,
  orgs: Array<Record<string, unknown>>,
  refunds: Array<Record<string, unknown>> = [],
) => ({
  registryCollection: (name: string) => ({
    find: (filter?: Record<string, unknown>) => ({
      toArray: async () => {
        if (name === 'subscriptions') return subs;
        if (name !== 'platform_refunds') return orgs;
        const status = filter?.status as { $in?: string[] } | string | undefined;
        if (typeof status === 'string') return refunds.filter((r) => r.status === status); // equality, e.g. 'held'
        const allowed = status?.$in;
        return allowed ? refunds.filter((r) => allowed.includes(r.status as string)) : refunds;
      },
    }),
  }),
}) as never;

/**
 * The usage half of the D17 refund rule. Defaults to a workspace that NEVER used the service, so every test below
 * keeps exercising what it is actually about — the refund machinery — while the eligibility tests set it on purpose.
 */
/** A subscription INSIDE its current period — what every cancel test below means. D17's refund window is
 *  measured from that period's start, so a fixture without one describes a subscription we cannot place in time. */
const INSIDE_PERIOD = { billingInterval: 'month' as const, currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000) };

const ENT = (everUsed = false) => ({ hasEverUsedService: jest.fn().mockResolvedValue(everUsed), claimUnusedCancellation: jest.fn(), cancellationOutcome: jest.fn() }) as never;

const SUB = {
  _id: 'oRoot', planTier: 'professional', status: 'active', billingInterval: 'month',
  stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1',
  // RELATIVE since D17 (2026-09-24): the fixture means "a subscription inside its current period", and the
  // refund window is measured from that period's start. Pinned to a fixed 2026-08 date it silently became a
  // subscription whose period ended weeks ago — which is a different scenario than every test here intends.
  currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000),
  pendingDowngradeTier: null, lastStripeEventTs: new Date('2026-07-19'), needsReconcile: false, updatedAt: new Date('2026-07-19'),
};

describe('PlatformBillingController — oversight (global admin)', () => {
  it('lists subscriptions with org names + a tier×interval breakdown of LIVE subs only', async () => {
    const subs = [SUB, { ...SUB, _id: 'oOther', billingInterval: 'year' }, { ...SUB, _id: 'oGone', status: 'canceled' }];
    const orgs = [{ _id: 'oRoot', parentId: null, name: 'Acme' }, { _id: 'oOther', parentId: null, name: 'Globex' }, { _id: 'oGone', parentId: null, name: 'Gone' }];
    const ctrl = new PlatformBillingController(mkMongo(subs, orgs), {} as never, {} as never, { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn().mockResolvedValue('applied') } as never, ENT());
    const res = await ctrl.subscriptions();
    expect(res.subscriptions).toHaveLength(3);
    expect(res.subscriptions[0]).toMatchObject({ orgName: 'Acme', planLabel: 'Professional', billingInterval: 'month' });
    expect(res.summary).toEqual({ professional: { month: 1, year: 1, unknown: 0 } }); // canceled excluded
  });

  /**
   * U03 — the count the operator's durable Retry control is derived from. Counted on the SERVER so an
   * outstanding refund cannot vanish with a component; a screen cannot be the record of money owed.
   */
  it('reports how many refunds each org still needs action on, counting only ACTIONABLE records', async () => {
    const subs = [SUB, { ...SUB, _id: 'oOther' }];
    const orgs = [{ _id: 'oRoot', parentId: null, name: 'Acme' }, { _id: 'oOther', parentId: null, name: 'Globex' }];
    const refunds = [
      { _id: 's1', rootOrgId: 'oRoot', status: 'failed' },
      { _id: 's2', rootOrgId: 'oRoot', status: 'aborted' },
      // Terminal records are NOT outstanding — counting them would put a Retry control on a settled org forever.
      { _id: 's3', rootOrgId: 'oRoot', status: 'succeeded' },
      { _id: 's4', rootOrgId: 'oRoot', status: 'none' },
      { _id: 's5', rootOrgId: 'oOther', status: 'pending' },
    ];
    const ctrl = new PlatformBillingController(mkMongo(subs, orgs, refunds), {} as never, {} as never, { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn() } as never, ENT());
    const res = await ctrl.subscriptions();
    expect(res.subscriptions.find((r) => r.rootOrgId === 'oRoot')?.refundsNeedingAction).toBe(2);
    expect(res.subscriptions.find((r) => r.rootOrgId === 'oOther')?.refundsNeedingAction).toBe(1);
  });

  /**
   * R5-01 — a refund no ROW can display. With no org id, or an org absent from the subscriptions list, there is
   * no line on the screen to carry its Retry control, so it would be outstanding money the operator cannot see.
   * Counted separately and surfaced rather than dropped.
   */
  it('counts actionable refunds that no subscription row can display, instead of dropping them', async () => {
    const orgs = [{ _id: 'oRoot', parentId: null, name: 'Acme' }];
    const refunds = [
      { _id: 's1', rootOrgId: 'oRoot', status: 'failed' },
      { _id: 's2', status: 'failed' },                       // no org id at all
      { _id: 's3', rootOrgId: 'oVanished', status: 'pending' }, // an org with no subscription row
      { _id: 's4', rootOrgId: 'oVanished', status: 'succeeded' }, // terminal — not outstanding, not counted
    ];
    const ctrl = new PlatformBillingController(mkMongo([SUB], orgs, refunds), {} as never, {} as never, { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn() } as never, ENT());
    const res = await ctrl.subscriptions();
    expect(res.orphanedRefunds).toBe(2);
    // ...and they are NOT silently added to the org that does exist.
    expect(res.subscriptions[0].refundsNeedingAction).toBe(1);
  });

  it('HELD refunds (D1) are listed per org with both amounts — and are not Retry work', async () => {
    const orgs = [{ _id: 'oRoot', parentId: null, name: 'Acme' }];
    const hold = { unlabelledAmount: 2000, unlabelledCount: 1, ifService: 3000, ifGoodwill: 5000 };
    const refunds = [
      { _id: 'sub_h', rootOrgId: 'oRoot', status: 'held', plan: { total: 0, currency: 'usd', allocations: [], hold } },
      { _id: 'sub_bad', rootOrgId: 'oRoot', status: 'held', plan: { total: 0, currency: 'usd', allocations: [] } }, // no amounts
    ];
    const ctrl = new PlatformBillingController(mkMongo([SUB], orgs, refunds), {} as never, {} as never, { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn() } as never, ENT());
    const res = await ctrl.subscriptions();
    expect(res.subscriptions[0].refundHolds).toMatchObject([{ subscriptionId: 'sub_h', currency: 'usd', ...hold, review: { heldSince: null, detailsComplete: false } }]);
    expect(res.subscriptions[0].refundsNeedingAction).toBe(0); // Retry cannot move a hold; a decision does
    expect(res.orphanedRefunds).toBe(1); // the held row with no amounts is surfaced, not dropped
  });

  it('an org with no refund records at all reports zero, not undefined', async () => {
    const ctrl = new PlatformBillingController(mkMongo([SUB], [{ _id: 'oRoot', parentId: null, name: 'Acme' }]), {} as never, {} as never, { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn() } as never, ENT());
    expect((await ctrl.subscriptions()).subscriptions[0].refundsNeedingAction).toBe(0);
  });

  it('invoices: 404 for an unknown org; empty for a customer-less record; mapped rows otherwise', async () => {
    const stripe = { listInvoices: jest.fn().mockResolvedValue([{ id: 'in_1', amountPaid: 4900 }]) };
    const billing = { getSubscription: jest.fn().mockResolvedValue({ ...SUB }) };
    const ctrl = new PlatformBillingController({} as never, billing as never, stripe as never, { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn().mockResolvedValue('applied') } as never, ENT());
    expect(await ctrl.invoices('oRoot')).toEqual({ invoices: [{ id: 'in_1', amountPaid: 4900 }] });
    expect(stripe.listInvoices).toHaveBeenCalledWith('cus_1');
    (billing.getSubscription as jest.Mock).mockResolvedValue(null);
    await expect(ctrl.invoices('nope')).rejects.toMatchObject({ status: 404 });
    (billing.getSubscription as jest.Mock).mockResolvedValue({ ...SUB, stripeCustomerId: null });
    expect(await ctrl.invoices('oRoot')).toEqual({ invoices: [] });
  });

  it('cancel: calls Stripe with the immediate choice and reconciles the mirror right away', async () => {
    const billing = {
      getSubscription: jest.fn()
        .mockResolvedValueOnce({ ...SUB }) // the cancel target read
        .mockResolvedValue({ ...SUB }), // reconcileOne reads
      applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
    };
    const stripe = {
      platformCancelSubscription: jest.fn().mockResolvedValue(undefined),
      retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX, customer: 'cus_1', items: { data: [{ price: { id: 'price_pro' } }] } }),
      priceMap: { price_pro: 'professional' },
      intervalMap: { price_pro: 'month' },
    };
    const auditStore: unknown[] = [];
    const refundStore = new Map<string, Record<string, unknown>>();
    const refundsCol = refundCollection(refundStore);
    const mongo = { registryCollection: (name: string) => name === 'platform_refunds'
      ? refundsCol
      : { insertOne: async (d: unknown) => { auditStore.push(d); return {}; }, find: () => ({ toArray: async () => [] }) } } as never;
    const jobSvc = { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn().mockResolvedValue('applied') };
    (stripe as Record<string, unknown>).computeRefundPlan = jest.fn().mockResolvedValue({ total: 0, currency: 'usd', allocations: [], reason: 'period fully used' });
    (stripe as Record<string, unknown>).executeRefundPlan = jest.fn();
    const ctrl = new PlatformBillingController(mongo, billing as never, stripe as never, jobSvc as never, ENT());
    const res = await ctrl.cancel('oRoot', { immediate: true } as never, { session: { userId: 'admin' } } as never);
    expect(res).toEqual({ canceled: true, immediate: true, refund: { amount: 0, currency: 'usd', refunds: [], settled: true, reason: 'period fully used', error: null } });
    expect(stripe.platformCancelSubscription).toHaveBeenCalledWith('sub_1', true);
    expect(jobSvc.reconcileOne).toHaveBeenCalledWith('oRoot'); // the mirror reflects Stripe truth promptly (shared engine)
  });

  /**
   * R1-02 / R1-03 — a frozen refund plan must say WHAT IT WAS OWED FOR (2026-09-08).
   *
   * §2 core 2 (commercial integrity): `refundPlanFromInvoices` prices the USED fraction of every positive service
   * line, so the total is a function of a clock. That clock defaulted inside `computeRefundPlan` and was never
   * written down, while the row's `createdAt` was a SECOND `new Date()` taken after the Stripe round trip. The
   * record therefore carried an instant that was NOT the one the money was derived from, and nothing at all said
   * which cancel attempt produced it. When a customer asks "why this amount", the row could not answer.
   */
  function cancelHarness(prior?: Record<string, unknown>, d17: { everUsed?: boolean; sub?: Record<string, unknown> } = {}) {
    const subDoc = { ...SUB, ...(d17.sub ?? {}) };
    const billing = {
      getSubscription: jest.fn().mockResolvedValueOnce({ ...subDoc }).mockResolvedValue({ ...subDoc }),
      applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
    };
    const auditStore: Array<Record<string, unknown>> = [];
    const refundStore = new Map<string, Record<string, unknown>>();
    if (prior) refundStore.set(SUB.stripeSubscriptionId as string, prior);
    const refundsCol = refundCollection(refundStore as never);
    const mongo = { registryCollection: (name: string) => name === 'platform_refunds'
      ? refundsCol
      : { insertOne: async (d: Record<string, unknown>) => { auditStore.push(d); return {}; }, find: () => ({ toArray: async () => [] }) } } as never;
    const stripe = {
      platformCancelSubscription: jest.fn().mockResolvedValue(undefined),
      retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX, customer: 'cus_1', items: { data: [{ price: { id: 'price_pro' } }] } }),
      priceMap: { price_pro: 'professional' }, intervalMap: { price_pro: 'month' },
      computeRefundPlan: jest.fn().mockResolvedValue({ total: 0, currency: 'usd', allocations: [], reason: 'period fully used' }),
      executeRefundPlan: jest.fn(),
      refreshHeldRefundPlan: jest.fn(), previewRefundDecision: jest.fn(),
    };
    const jobSvc = { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn().mockResolvedValue('applied') };
    // The entitlement double is RETURNED, not just injected: a test that needs usage to CHANGE mid-flight (the
    // first-use race, finding 5) has to reprogram it between the two reads, and it cannot do that through ENT().
    const entitlement = { hasEverUsedService: jest.fn().mockResolvedValue(d17.everUsed ?? false), claimUnusedCancellation: jest.fn(), cancellationOutcome: jest.fn() };
    const ctrl = new PlatformBillingController(mongo, billing as never, stripe as never, jobSvc as never, entitlement as never);
    return { ctrl, stripe, refundStore, auditStore, entitlement };
  }

  /**
   * Owner decision D1 = BYTYPE-HOLD (2026-09-19), §2 core 2. An earlier refund with no label HOLDS the cancellation
   * refund: nothing is paid, and the record must never read as settled or as "nothing refundable" — both of which
   * would close money that is owed pending a person's decision.
   */
  /**
   * OWNER DECISION D17 (2026-09-24), §2 core 2. "kullanıcı servisi hiç kullanmamış ise iade yapılabilir. ancak
   * kullanmış ise ay veya yıl sonuna kadar paketi korunmalı" — money comes back only for a workspace that never
   * used the service, and only inside the 14-day window from the current period's start.
   */
  /**
   * OWNER DECISION D18 (2026-09-24): *"kötüye kullanım ve dolandırıcılık konusunda haklısın bu özellik olmalı.
   * anında iptal olmalı"* — an abusive or fraudulent account can be cut off NOW, and nothing is refunded.
   *
   * §2 core 2 (commercial integrity): it ends a paying subscription and keeps the money, so every guard on it is
   * an invariant — the mandatory reason, the identity check, and the refusal while a refund is in flight.
   */
  describe('terminate for abuse or fraud (D18 — immediate, no refund)', () => {
    const term = (h: { ctrl: { terminate: (a: string, b: never, c: never) => Promise<unknown> } }, body: Record<string, unknown>) =>
      h.ctrl.terminate('oRoot', body as never, { session: { userId: 'admin' } } as never);
    const REASON = 'chargeback fraud — three disputed invoices, card issuer confirmed';

    it('cuts the subscription off IMMEDIATELY, computes no plan and pays nothing', async () => {
      const h = cancelHarness(undefined, { everUsed: true }); // D17 would refuse a refunding cancel here
      await expect(term(h, { reason: REASON })).resolves.toEqual({ terminated: true, refunded: false, reason: REASON });
      expect(h.stripe.platformCancelSubscription).toHaveBeenCalledWith('sub_1', true);
      expect(h.stripe.computeRefundPlan).not.toHaveBeenCalled();
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });

    it('writes a TERMINAL no-refund record — which is what makes "nothing is refunded" survive the cancel', async () => {
      /**
       * THIS ASSERTION IS THE INVERSE OF THE ONE IT REPLACES, and the replaced one is why the defect shipped.
       * It read `expect(h.refundStore.size).toBe(0)` — "no refund record is written" — which was true, was the
       * documented intent, and was the bug: with no record, `executeRefundRecord`'s self-heal revived an
       * `aborted` plan the moment Stripe reported the subscription canceled, and this termination is what made
       * that true. A test can pin an intention perfectly and still pin a defect (cross-model review, finding 2).
       */
      const h = cancelHarness(undefined, { everUsed: true });
      await term(h, { reason: REASON });
      const rec = h.refundStore.get('sub_1') as Record<string, unknown> | undefined;
      expect(rec).toBeDefined();
      expect(rec).toMatchObject({ status: 'terminated_no_refund', rootOrgId: 'oRoot' });
      expect((rec?.plan as { total: number }).total).toBe(0);
      expect((rec?.terminatedNoRefund as { reason: string }).reason).toBe(REASON);
    });

    it('CLAIMS an aborted plan instead of leaving it revivable — the whole point of D18', async () => {
      // The exact sequence: an ordinary cancel fails and leaves `aborted`; the operator terminates for abuse;
      // the termination cancels the subscription at Stripe, which is the self-heal's precondition. Before the
      // fix the next Retry re-based that plan onto the termination instant and PAID it.
      const aborted = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 4200, currency: 'usd', allocations: [] }, status: 'aborted', executed: [], lease: null, error: null };
      const h = cancelHarness(aborted, { everUsed: true });
      await expect(term(h, { reason: REASON })).resolves.toMatchObject({ terminated: true });
      const rec = h.refundStore.get('sub_1') as Record<string, unknown>;
      expect(rec.status).toBe('terminated_no_refund');
    });

    it('a terminated record is TERMINAL — a later refund retry pays nothing and never re-plans', async () => {
      // Driven through the OPERATOR'S OWN ROUTE rather than the private executor: the question is whether
      // pressing Retry after a termination can move money, and that is the button that would do it.
      const h = cancelHarness(undefined, { everUsed: true });
      await term(h, { reason: REASON });
      await (h.ctrl as unknown as { refundRetry: (a: string, b: never) => Promise<unknown> })
        .refundRetry('oRoot', { session: { userId: 'admin' } } as never);
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
      expect(h.stripe.computeRefundPlan).not.toHaveBeenCalled();
      expect((h.refundStore.get('sub_1') as Record<string, unknown>).status).toBe('terminated_no_refund');
    });

    it('a `none` record is claimed too — a stale zero plan is exactly what B06 showed can answer later', async () => {
      const none = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 0, currency: 'usd', allocations: [] }, status: 'none', executed: [], lease: null, error: null };
      const h = cancelHarness(none, { everUsed: true });
      await expect(term(h, { reason: REASON })).resolves.toMatchObject({ terminated: true });
      expect((h.refundStore.get('sub_1') as Record<string, unknown>).status).toBe('terminated_no_refund');
    });

    it('the reason is AUDITED — it is the only record of why someone was cut off', async () => {
      const h = cancelHarness();
      await term(h, { reason: REASON });
      const row = h.auditStore.find((r) => (r as Record<string, unknown>).action === 'subscription.terminate');
      expect(row).toBeDefined();
      expect(row).toMatchObject({ outcome: 'ok', detail: { reason: REASON, refunded: false } });
    });

    it('a subscription that changed since the screen was drawn is refused — the wrong org is never cut off', async () => {
      const h = cancelHarness();
      await expect(term(h, { reason: REASON, expectedSubscriptionId: 'sub_someone_else' })).rejects.toMatchObject({ status: 409 });
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled();
    });

    it('REFUSES while an ordinary cancel\'s refund is still in flight — money owed is never stranded', async () => {
      const inFlight = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 500, currency: 'usd', allocations: [] }, status: 'planned', executed: [], lease: null, error: null };
      const h = cancelHarness(inFlight);
      await expect(term(h, { reason: REASON })).rejects.toMatchObject({ status: 409 });
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled();
      const row = h.auditStore.find((r) => (r as Record<string, unknown>).outcome === 'refused-refund-in-flight');
      expect(row).toBeDefined();
    });

    it('a settled refund record does NOT block it — that subscription owes nothing', async () => {
      const settled = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 0, currency: 'usd', allocations: [] }, status: 'succeeded', executed: [], lease: null, error: null };
      const h = cancelHarness(settled);
      await expect(term(h, { reason: REASON })).resolves.toMatchObject({ terminated: true });
    });

    it('a Stripe failure is audited and surfaced — never a silent half-termination', async () => {
      const h = cancelHarness();
      h.stripe.platformCancelSubscription.mockRejectedValue(new Error('stripe down'));
      await expect(term(h, { reason: REASON })).rejects.toThrow('stripe down');
      expect(h.auditStore.some((r) => (r as Record<string, unknown>).action === 'subscription.terminate' && (r as Record<string, unknown>).outcome === 'failed')).toBe(true);
    });
  });

  describe('the refund rule (D17 — never used, inside the window)', () => {
    const cancel = (h: { ctrl: { cancel: (a: string, b: never, c: never) => Promise<unknown> } }) =>
      h.ctrl.cancel('oRoot', { immediate: true } as never, { session: { userId: 'admin' } } as never);

    it('a workspace that HAS used the service is refused (409) — nothing is planned, nothing is canceled', async () => {
      const h = cancelHarness(undefined, { everUsed: true });
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      expect(h.stripe.computeRefundPlan).not.toHaveBeenCalled();
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled();
      expect(h.refundStore.size).toBe(0); // no plan record was even written
    });

    it('the refusal is AUDITED with its outcome and the fact that decided it', async () => {
      const h = cancelHarness(undefined, { everUsed: true });
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      const row = h.auditStore.find((r) => (r as Record<string, unknown>).outcome === 'refused-refund-policy');
      expect(row).toBeDefined();
      expect((row as { detail: { everUsed: boolean } }).detail.everUsed).toBe(true);
    });

    it('never used but PAST the window (the eleven-month case) is refused too', async () => {
      // a period that began 40 days ago: end is 10 days out on a monthly plan
      const h = cancelHarness(undefined, { sub: { currentPeriodEnd: new Date(Date.now() - 10 * 86_400_000) } });
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled();
    });

    it('FAILS CLOSED when the period is unknowable — no interval recorded', async () => {
      const h = cancelHarness(undefined, { sub: { billingInterval: null } });
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      expect(h.stripe.computeRefundPlan).not.toHaveBeenCalled();
    });

    it('never used and inside the window proceeds exactly as before', async () => {
      const h = cancelHarness();
      await expect(cancel(h)).resolves.toMatchObject({ canceled: true, immediate: true });
      expect(h.stripe.platformCancelSubscription).toHaveBeenCalled();
      expect(h.entitlement.claimUnusedCancellation).toHaveBeenCalledWith('oRoot', 'sub_1', expect.any(String));
    });

    it('a managed admission AFTER the final usage read still prevents the Stripe cancel', async () => {
      const h = cancelHarness();
      h.entitlement.claimUnusedCancellation.mockRejectedValue(new ConflictException('usage-pending'));
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      expect(h.entitlement.hasEverUsedService).toHaveBeenCalledTimes(2);
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled();
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });

    it('a cancel timeout preserves the fence even when a subsequent read currently reports active', async () => {
      const h = cancelHarness();
      h.stripe.platformCancelSubscription.mockRejectedValue(new Error('timeout'));
      h.stripe.retrieveSubscription.mockResolvedValue({ status: 'active' });
      await expect(cancel(h)).rejects.toThrow();
      expect(h.entitlement.cancellationOutcome).toHaveBeenCalledWith('oRoot', 'sub_1', 'indeterminate', expect.any(String));
      expect(h.entitlement.cancellationOutcome).not.toHaveBeenCalledWith('oRoot', 'sub_1', 'definitely-active', expect.anything());
    });

    /**
     * WHAT CHANGED HERE, and why the old assertion was half right (cross-model review, findings 3 and 5).
     *
     * There used to be one test saying a retry over a live plan is NEVER re-judged, and its reasoning — that
     * re-judging would strand a half-executed refund — was sound for the state it was imagining. It just did not
     * distinguish that state from the one where nothing has happened at all. A `planned` record with nothing
     * executed and the subscription still ACTIVE is a cancel that has not occurred: refusing there costs nothing,
     * and not refusing there is how a workspace that has since used the product, or run past day 14, still got
     * its money back. So the rule is now conditional, and the three tests below pin all three branches.
     */
    it('a retry is RE-JUDGED while the subscription is still active and nothing has executed', async () => {
      const prior = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 4200, currency: 'usd', allocations: [] }, status: 'planned', executed: [], lease: null, error: null };
      const h = cancelHarness(prior, { everUsed: true });
      h.stripe.retrieveSubscription.mockResolvedValue({ status: 'active' });
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled(); // a refusal that is genuinely free
      expect(h.auditStore.some((r) => (r as Record<string, unknown>).outcome === 'refused-refund-policy')).toBe(true);
      expect((h.refundStore.get('sub_1') as Record<string, unknown>).status).toBe('aborted');
    });

    it('a retry is NOT re-judged once Stripe says the subscription is already canceled — refusing is not free then', async () => {
      // The indeterminate-cancel case: the first attempt may have landed. If it did, the customer has already
      // lost the service and the refund for that instant is owed (B01). Re-judging here would take both.
      const prior = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 4200, currency: 'usd', allocations: [] }, status: 'planned', executed: [], lease: null, error: null };
      const h = cancelHarness(prior, { everUsed: true });
      h.stripe.retrieveSubscription.mockResolvedValue({ status: 'canceled' });
      await expect(cancel(h)).resolves.toMatchObject({ canceled: true });
      expect(h.auditStore.some((r) => (r as Record<string, unknown>).outcome === 'refused-refund-policy')).toBe(false);
    });

    it('an UNREACHABLE Stripe does NEITHER — it does not refuse on a guess, and it does not cancel on one either', async () => {
      /**
       * THIS ASSERTION REPLACES ONE I WROTE MYSELF AN HOUR EARLIER, and the round-2 review is why.
       *
       * The version it replaces expected `{ canceled: true }`: "do not refuse on a guess". But continuing here did
       * not merely decline to refuse — it issued a BRAND NEW cancellation with the eligibility question
       * unanswered, and then refunded. "Do not refuse on a guess" had quietly become "cancel on a guess". The
       * third outcome is to do nothing at all: the plan is preserved, no cancellation is sent, the operator
       * retries when Stripe answers.
       */
      const prior = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 4200, currency: 'usd', allocations: [] }, status: 'planned', executed: [], lease: null, error: null };
      const h = cancelHarness(prior, { everUsed: true });
      h.stripe.retrieveSubscription.mockRejectedValue(new Error('stripe unreachable'));
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled(); // the defect was that this DID fire
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
      expect((h.refundStore.get('sub_1') as Record<string, unknown>).status).toBe('planned'); // preserved, not aborted
      expect(h.auditStore.some((r) => (r as Record<string, unknown>).outcome === 'indeterminate-retry')).toBe(true);
    });

    it('a KNOWINGLY STALE record refuses with "could not be established", never with a derived day count', async () => {
      /**
       * WHY THIS TEST EXISTS: a mutation survived without it. The guard that withholds a stale period end from the
       * refund window was already correct and already covered as a pure function — but nothing exercised the
       * CONTROLLER through it, so removing the guard changed no test. The state it guards is real and short-lived:
       * an upgrade has moved the interval to `year` while `currentPeriodEnd` is still the monthly one, and deriving
       * a start from that pair puts it a year back. "340 days elapsed" then refuses a customer five days in, with a
       * number that looks authoritative. Withholding the end makes the refusal honest instead.
       */
      const h = cancelHarness(undefined, {
        everUsed: false,
        sub: { billingInterval: 'year', needsReconcile: true, currentPeriodStart: null },
      });
      await expect(cancel(h)).rejects.toThrow(/could not be established/);
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled();
      expect(h.refundStore.size).toBe(0); // nothing planned off a number we do not trust
    });

    it('the same record with the marker CLEAR proceeds — the guard keys on stated staleness, not on the interval', async () => {
      const h = cancelHarness(undefined, { everUsed: false, sub: { needsReconcile: false } });
      await expect(cancel(h)).resolves.toMatchObject({ canceled: true });
    });

    it('a first box created WHILE the plan is being computed refuses the refund — nothing is canceled', async () => {
      // Finding 5: the fresh path read usage, then made a network call for the plan, then cancelled. A box created
      // in that gap made a used workspace eligible. The re-read after planning closes the wide part of that window.
      const h = cancelHarness(undefined, { everUsed: false });
      let reads = 0;
      h.entitlement.hasEverUsedService.mockImplementation(async () => { reads += 1; return reads > 1; });
      await expect(cancel(h)).rejects.toMatchObject({ status: 409 });
      expect(reads).toBe(2); // asked again AFTER planning, which is the whole point
      expect(h.stripe.platformCancelSubscription).not.toHaveBeenCalled();
      expect(h.auditStore.some((r) => (r as Record<string, unknown>).detail && (r as { detail: Record<string, unknown> }).detail.refusedBy === 'refund-policy-after-plan')).toBe(true);
    });

    it('a plan with money ALREADY IN MOTION is never re-judged, whatever Stripe says', async () => {
      const moving = { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 4200, currency: 'usd', allocations: [] }, status: 'planned', executed: [{ refundId: 're_1', status: 'pending' }], lease: null, error: null };
      const h = cancelHarness(moving, { everUsed: true });
      h.stripe.retrieveSubscription.mockResolvedValue({ status: 'active' });
      await expect(cancel(h)).resolves.toMatchObject({ canceled: true });
      expect(h.auditStore.some((r) => (r as Record<string, unknown>).outcome === 'refused-refund-policy')).toBe(false);
      expect(h.entitlement.claimUnusedCancellation).not.toHaveBeenCalled();
    });
  });

  describe('held refunds (D1 = BYTYPE-HOLD)', () => {
    // The planner always names the reason; a hold without one is malformed and is refused, not answered.
    const HOLD = { reason: 'unlabelled-prior-refund' as const, unlabelledAmount: 2000, unlabelledCount: 1, ifService: 3000, ifGoodwill: 5000 };
    const heldPlan = { total: 0, currency: 'usd', allocations: [], reason: 'held — an earlier refund has no service/goodwill label; a person decides whether it is subtracted', hold: HOLD };

    it('an immediate cancel whose plan is held records `held`, pays nothing and reports it as held — not settled, not "nothing refundable"', async () => {
      const h = cancelHarness();
      h.stripe.computeRefundPlan.mockResolvedValue(heldPlan);
      const res = await h.ctrl.cancel('oRoot', { immediate: true } as never, { session: { userId: 'admin' } } as never);
      expect(res.refund).toMatchObject({ amount: 0, settled: false, error: null, held: HOLD });
      expect(res.refund?.reason).toMatch(/^held/);
      expect(h.refundStore.get('sub_1')?.status).toBe('held');
      expect((h.refundStore.get('sub_1')?.heldSince as Date).getTime()).toBeGreaterThanOrEqual(Date.now() - 10_000);
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });

    const source = { refundId: 're_prior', paymentIntentId: 'pi_1', invoiceIds: ['in_1'], amount: 2000, currency: 'usd', createdAt: '2026-07-01T00:00:00.000Z', status: 'succeeded', observedKind: 'unlabelled', mode: 'test' };
    const inputs = { version: 2, refundSourcesDigest: 'a'.repeat(64), foreignRefunded: 2000, creditNotes: 0, paidInvoices: ['in_1'], fundingPaymentIntents: ['pi_1'] };
    const heldV2 = { ...heldPlan, inputs, refundSources: [source], sourcesObservedAt: '2026-07-10T00:00:00.000Z' };
    const decided = { ...heldV2, hold: undefined, total: 3000, allocations: [{ paymentIntent: 'pi_1', amount: 3000, invoiceId: 'in_1' }] };
    const makeHeld = () => {
      const h = cancelHarness({ _id: 'sub_1', rootOrgId: 'oRoot', status: 'held', plan: heldV2, basisAt: new Date('2026-07-10T00:00:00Z'), executed: [], lease: null, error: null });
      h.stripe.previewRefundDecision.mockResolvedValue({ current: heldV2, decided });
      h.stripe.refreshHeldRefundPlan.mockResolvedValue(heldV2);
      h.stripe.executeRefundPlan.mockResolvedValue([]);
      const request = () => ({ subscriptionId: 'sub_1', ...refundHoldReview(h.refundStore.get('sub_1') as never), decisions: [{ refundId: 're_prior', treatAs: 'service' }] });
      return { ...h, request };
    };
    it('requires a current explicit preview before paying and stores the exact local decisions with the actor', async () => {
      const h = makeHeld(), request = h.request();
      await expect(h.ctrl.decideRefundHold('oRoot', request as never, {} as never)).rejects.toThrow(/review.*amount/);
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
      const { preview } = await h.ctrl.previewRefundHold('oRoot', request as never);
      expect(preview.amount).toBe(3000);
      await h.ctrl.decideRefundHold('oRoot', { ...request, previewDigest: preview.previewDigest } as never, { session: { userId: 'ops-1' } } as never);
      expect(h.stripe.executeRefundPlan).toHaveBeenCalledTimes(1);
      expect(h.refundStore.get('sub_1')).toMatchObject({ holdDecision: { decisions: request.decisions, by: 'ops-1', snapshotDigest: request.snapshotDigest } });
    });
    it.each([[], [{ refundId: 're_other', treatAs: 'service' }], [{ refundId: 're_prior', treatAs: 'service' }, { refundId: 're_prior', treatAs: 'goodwill' }]].map(decisions => ({ decisions })))('rejects missing/foreign/duplicate choices before reading Stripe: %j', async ({ decisions }) => {
      const h = makeHeld();
      await expect(h.ctrl.previewRefundHold('oRoot', { ...h.request(), decisions } as never)).rejects.toMatchObject({ status: 400 });
      expect(h.stripe.previewRefundDecision).not.toHaveBeenCalled();
    });
    it('refuses same-total changed source evidence and never pays', async () => {
      const h = makeHeld();
      h.stripe.previewRefundDecision.mockResolvedValue({ current: { ...heldV2, inputs: { ...inputs, refundSourcesDigest: 'b'.repeat(64) } }, decided });
      await expect(h.ctrl.previewRefundHold('oRoot', h.request() as never)).rejects.toThrow(/changed since/);
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });
    it('another held refresh wins while a decision is being checked; the old CAS cannot overwrite it', async () => {
      const h = makeHeld(), request = h.request();
      const { preview } = await h.ctrl.previewRefundHold('oRoot', request as never);
      h.stripe.previewRefundDecision.mockImplementation(async () => {
        h.refundStore.set('sub_1', { ...h.refundStore.get('sub_1')!, reviewRevision: 1 });
        return { current: heldV2, decided };
      });
      await expect(h.ctrl.decideRefundHold('oRoot', { ...request, previewDigest: preview.previewDigest } as never, {} as never)).rejects.toThrow(/landed first/);
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });
    it('legacy held history can be refreshed without paying or inventing its held-since date', async () => {
      const h = makeHeld(); h.refundStore.set('sub_1', { ...h.refundStore.get('sub_1')!, plan: heldPlan });
      await expect(h.ctrl.previewRefundHold('oRoot', h.request() as never)).rejects.toThrow(/unavailable/);
      const result = await h.ctrl.refreshRefundHold('oRoot', { subscriptionId: 'sub_1' });
      expect(result.review).toMatchObject({ revision: 1, heldSince: null, detailsComplete: true });
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });
    it('a complete refresh that now needs no labels still requires preview and confirmation', async () => {
      const h = makeHeld();
      h.stripe.refreshHeldRefundPlan.mockResolvedValue({ ...decided, refundSources: [{ ...source, observedKind: 'service' }] });
      await h.ctrl.refreshRefundHold('oRoot', { subscriptionId: 'sub_1' });
      expect(h.refundStore.get('sub_1')).toMatchObject({ status: 'held', plan: { hold: { unlabelledCount: 0 } } });
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });
    it('a hold with already-submitted money cannot be silently rebased by refresh', async () => {
      const h = makeHeld(); h.refundStore.get('sub_1')!.executed = [{ status: 'pending', amount: 100, refundId: 're_own' }];
      await expect(h.ctrl.refreshRefundHold('oRoot', { subscriptionId: 'sub_1' })).rejects.toThrow(/already moved money/);
      expect(h.stripe.refreshHeldRefundPlan).not.toHaveBeenCalled();
    });
    it('Stripe errors keep the record held and never expose their raw message', async () => {
      const h = makeHeld(); h.stripe.previewRefundDecision.mockRejectedValue(new Error('secret-like-provider-message'));
      await expect(h.ctrl.previewRefundHold('oRoot', h.request() as never)).rejects.toThrow('Stripe refund facts or choices could not be verified');
      expect(h.refundStore.get('sub_1')?.status).toBe('held');
    });
  });

  /**
   * Refund review 2026-09-22, M7 (§2 core 2 + §5.5). A hold with no in-system answer — an unreadable invoice, or a
   * history that changed after part of the refund was paid — is closed by a person stating they settled it in Stripe.
   * It lands in a TERMINAL status of its own, never `none`, so "nothing was owed" and "settled elsewhere" stay apart.
   */
  describe('holds settled outside this system', () => {
    const oddLine = { total: 0, currency: 'usd', allocations: [], reason: 'held',
      hold: { reason: 'unclassified-invoice-line', lines: [{ invoiceId: 'in_9', amount: 2500, description: 'Onboarding fee' }] } };
    const heldRow = (plan: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({ _id: 'sub_1', rootOrgId: 'oRoot', status: 'held', plan, basisAt: new Date('2026-07-10T00:00:00Z'), executed: [], lease: null, error: null, ...extra });

    it('closes an unreadable-invoice hold as resolved_outside, with who and which hold in the SAME record, and audits it', async () => {
      const h = cancelHarness(heldRow(oddLine));
      const out = await h.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(h.refundStore.get('sub_1') as never) } as never, { session: { userId: 'ops-1' } } as never);
      const row = h.refundStore.get('sub_1')!;
      expect(row.status).toBe('resolved_outside');
      expect(row.status).not.toBe('none');
      expect(row.resolvedOutside).toMatchObject({ by: 'ops-1', hold: { reason: 'unclassified-invoice-line' } });
      expect(out.refund).toMatchObject({ amount: 0, settled: true, error: null });
      expect(h.auditStore.some((a) => a.action === 'refund.resolved-outside')).toBe(true);
      expect(h.stripe.computeRefundPlan).not.toHaveBeenCalled();
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });

    it('a gateway principal is recorded by the GATEWAY identity, never a co-present session', async () => {
      const h = cancelHarness(heldRow(oddLine));
      await h.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(h.refundStore.get('sub_1') as never) } as never,
        { gatewayPrincipal: true, gatewayContext: { userId: 'gw-admin' }, session: { userId: 'stale' } } as never);
      expect(h.refundStore.get('sub_1')?.resolvedOutside).toMatchObject({ by: 'gw-admin' });
    });

    it('a D1 hold is REFUSED — it has a real question, and answering it decides the amount', async () => {
      const d1 = { total: 0, currency: 'usd', allocations: [], hold: { reason: 'unlabelled-prior-refund', unlabelledAmount: 1, unlabelledCount: 1, ifService: 0, ifGoodwill: 1 } };
      const h = cancelHarness(heldRow(d1));
      await expect(h.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(h.refundStore.get('sub_1') as never) } as never, {} as never)).rejects.toThrow(/answer it instead/);
      expect(h.refundStore.get('sub_1')?.status).toBe('held');
      expect(h.auditStore).toHaveLength(0);
    });

    it('a record that is not held, another org\'s record, or an unknown one changes nothing', async () => {
      const h = cancelHarness(heldRow(oddLine, { status: 'pending' }));
      await expect(h.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(h.refundStore.get('sub_1') as never) } as never, {} as never)).rejects.toThrow(/not held/);
      await expect(h.ctrl.resolveRefundOutside('oOther', { subscriptionId: 'sub_1' } as never, {} as never)).rejects.toThrow(/no refund record/);
      await expect(h.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'nope' } as never, {} as never)).rejects.toThrow(/no refund record/);
      expect(h.refundStore.get('sub_1')?.status).toBe('pending');
      expect(h.auditStore).toHaveLength(0);
    });

    it('once closed, executing the record reports it settled outside — and pays nothing', async () => {
      const h = cancelHarness(heldRow(oddLine));
      await h.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(h.refundStore.get('sub_1') as never) } as never, {} as never);
      const retried = await h.ctrl.refundRetry('oRoot', {} as never);
      expect(retried.refund).toMatchObject({ settled: true, error: null });
      expect(retried.refund.reason).toMatch(/settled outside/);
      expect(h.stripe.executeRefundPlan).not.toHaveBeenCalled();
    });
  });

  it('R1-03: the instant RECORDED is the very instant the planner was given', async () => {
    // The assertion that catches the defect and any regression to a defaulted clock: not "a date is present",
    // but "the date in the row IS the argument `computeRefundPlan` was called with".
    const h = cancelHarness();
    await h.ctrl.cancel('oRoot', { immediate: true } as never, { session: { userId: 'admin' } } as never);
    /**
     * The LAST call, not the first — and that is the contract getting STRONGER, not looser.
     *
     * A plan is now re-computed onto the instant the subscription actually ended once the cancel lands, because
     * "the subscription is canceled" cannot say WHICH cancellation and a reused frozen plan answered for the
     * wrong one. So the row holds the basis of the plan it actually stores, which is the final call's. The rule
     * this test protects is unchanged: the date in the row IS the argument the planner was given.
     */
    const calls = (h.stripe.computeRefundPlan as jest.Mock).mock.calls;
    const passed = calls[calls.length - 1][1] as Date;
    // …and that instant is the one Stripe reports the subscription ended at, not a clock we chose.
    expect(passed.getTime()).toBe(ENDED_AT_UNIX * 1000); // the instant it ENDED, not the instant it was asked to
    expect(passed).toBeInstanceOf(Date);
    const row = h.refundStore.get(SUB.stripeSubscriptionId as string)!;
    expect((row.basisAt as Date).getTime()).toBe(passed.getTime());
    // …and it is NOT conflated with the write instant, which is a different fact about the same row.
    //
    // `types.isDate`, not `instanceof Date`: the fake collection snapshots with `structuredClone`, so a stored
    // date comes back from a different realm and `toBeInstanceOf(Date)` fails while the value is a perfectly good
    // Date — which is exactly why the harness beside it uses `types.isDate` too. (The argument passed to the
    // planner is asserted with `instanceof` above and passes: it never crossed the clone boundary.)
    expect(types.isDate(row.createdAt)).toBe(true);
    expect((row.createdAt as Date).getTime()).toBeGreaterThanOrEqual((row.basisAt as Date).getTime());
    expect(row.mode).toBe('immediate');
  });

  it('R1-02: the row names the attempt that produced it, and the AUDIT row carries the same id', async () => {
    // Joinable, which is the whole point: two cancels in the audit log and one refund record used to be
    // impossible to relate. The id is the request id where one exists, so the server log joins too (§3.7).
    const h = cancelHarness();
    await h.ctrl.cancel('oRoot', { immediate: true } as never, { session: { userId: 'admin' } } as never);
    const row = h.refundStore.get(SUB.stripeSubscriptionId as string)!;
    expect(typeof row.attemptId).toBe('string');
    expect((row.attemptId as string).length).toBeGreaterThan(0);
    expect(row.attemptIdSource).toBe('minted'); // no ALS scope in a unit test — and it says so rather than pretending
    const audited = h.auditStore.find((a) => (a.detail as Record<string, unknown>)?.attemptId !== undefined)!;
    expect((audited.detail as Record<string, unknown>).attemptId).toBe(row.attemptId);
  });

  it('R1-02: a REPLAN over an aborted record carries the NEW attempt, never the old one', async () => {
    // Fresh amounts beside a previous attempt's stamps would be worse than no stamps: a plausible answer that is
    // wrong. This is the CAS branch, which used to $set the plan and nothing about its cause.
    const stale = new Date('2020-01-01T00:00:00.000Z');
    const h = cancelHarness({
      _id: SUB.stripeSubscriptionId, rootOrgId: 'oRoot', plan: { total: 5, currency: 'usd', allocations: [] },
      status: 'aborted', executed: [], lease: null, error: 'earlier failure',
      attemptId: 'attempt-from-2020', attemptIdSource: 'minted', basisAt: stale, mode: 'immediate',
      createdAt: stale, updatedAt: stale,
    });
    await h.ctrl.cancel('oRoot', { immediate: true } as never, { session: { userId: 'admin' } } as never);
    const row = h.refundStore.get(SUB.stripeSubscriptionId as string)!;
    expect(row.attemptId).not.toBe('attempt-from-2020');
    expect((row.basisAt as Date).getTime()).toBeGreaterThan(stale.getTime());
    // The LAST call, for the same reason as R1-03: a landed cancel re-bases the stored plan onto the instant the
    // subscription actually ended, so the row holds the basis of the plan it actually stores.
    const planCalls = (h.stripe.computeRefundPlan as jest.Mock).mock.calls;
    expect((row.basisAt as Date).getTime()).toBe((planCalls[planCalls.length - 1][1] as Date).getTime());
  });

  it('cancel 400 when the org has no Stripe subscription', async () => {
    const billing = { getSubscription: jest.fn().mockResolvedValue(null) };
    const mongo = { registryCollection: () => ({ insertOne: async () => ({}), find: () => ({ toArray: async () => [] }) }) } as never;
    const ctrl = new PlatformBillingController(mongo, billing as never, {} as never, { start: jest.fn(), status: jest.fn(), reconcileOne: jest.fn().mockResolvedValue('applied') } as never, ENT());
    await expect(ctrl.cancel('oRoot', {} as never, { session: { userId: 'admin' } } as never)).rejects.toMatchObject({ status: 400 });
  });

  it('reconcile is ASYNC: the route starts the single-flight job and status exposes its progress', async () => {
    const job = { _id: 'billing-reconcile', status: 'running', total: 5, processed: 2, synced: 2, failed: [] };
    const jobs = { start: jest.fn().mockResolvedValue({ started: true, job }), status: jest.fn().mockResolvedValue(job), reconcileOne: jest.fn() };
    const ctrl = new PlatformBillingController({} as never, {} as never, {} as never, jobs as never, ENT());
    expect(await ctrl.reconcile()).toEqual({ started: true, job });
    expect(await ctrl.reconcileStatus()).toEqual({ job });
  });
});

import { PlatformOrgsController } from './platform-billing.controller';

/**
 * A real canceled Stripe subscription ALWAYS reports WHEN it was canceled, and these fakes did not — which is
 * precisely the thinness the 2026-09-10 review named: a stub narrower than the object it stands for hides the
 * defect that lives in the missing field. `canceled_at` is what tells the refund path WHICH cancellation it is
 * looking at (B01); without it the path can only ask "is it canceled?", which is the question that let an old
 * plan answer for a later cancellation.
 */
const CANCELED_AT_UNIX = Math.floor(Date.UTC(2026, 8, 1, 9, 0, 0) / 1000);
/**
 * DELIBERATELY A DIFFERENT INSTANT from `CANCELED_AT_UNIX`, and that is the whole point of having both.
 *
 * `canceled_at` is when the cancellation was REQUESTED; `ended_at` is when the subscription actually stopped.
 * For a period-end cancel they are weeks apart. A fake carrying only one of them cannot tell a refund computed
 * at the right instant from one computed at the wrong one — which is exactly how a fix that read the wrong field
 * passed its own tests.
 */
const ENDED_AT_UNIX = Math.floor(Date.UTC(2026, 8, 5, 11, 0, 0) / 1000);

describe('PlatformOrgsController — cross-org overview (global admin)', () => {
  it('lists ROOT orgs with box counts and suspension state; spend is null (disclosed), never $0', async () => {
    const mongo = {
      registryCollection: (name: string) => ({
        find: () => ({ toArray: async () => [
          { _id: 'oA', parentId: null, name: 'Acme', suspendedAt: null },
          { _id: 'oB', parentId: null, name: 'Globex', suspendedAt: new Date() },
        ] }),
        countDocuments: async () => (name === 'o_oA_vms' ? 3 : 0),
      }),
    } as never;
    const orgStore = { for: (id: string) => ({ collection: () => ({ countDocuments: async () => (id === 'oA' ? 3 : 0) }) }) } as never;
    const ctrl = new PlatformOrgsController(mongo, orgStore);
    const rows = await ctrl.orgs();
    expect(rows).toEqual([
      { id: 'oA', name: 'Acme', boxes: 3, spend: null, currency: 'USD', state: 'active' },
      { id: 'oB', name: 'Globex', boxes: 0, spend: null, currency: 'USD', state: 'suspended' },
    ]);
  });
});

describe('PlatformBillingController — immediate cancel starts the refund RIGHT AWAY (owner rule + codex money model)', () => {
  const PLAN = { total: 12345, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 12345, invoiceId: 'in_1' }], reason: null };
  const mkR = (over: { stripe?: Record<string, jest.Mock> } = {}) => {
    const billing = {
      getSubscription: jest.fn().mockResolvedValue({ ...INSIDE_PERIOD, planTier: 'enterprise', status: 'active', stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' }),
      applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
    };
    const auditRows: Array<Record<string, unknown>> = [];
    const refundStore = new Map<string, Record<string, unknown>>();
    const refundsCol = refundCollection(refundStore);
    const mongo = {
      registryCollection: (name: string) => name === 'platform_refunds'
        ? refundsCol
        : { insertOne: async (d: Record<string, unknown>) => { auditRows.push(d); return {}; }, find: () => ({ toArray: async () => [] }) },
    } as never;
    const calls: string[] = [];
    const stripe = {
      computeRefundPlan: jest.fn().mockImplementation(async () => { calls.push('plan'); return PLAN; }),
      executeRefundPlan: jest.fn().mockImplementation(async (_s: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
        calls.push('execute');
        const r = { paymentIntent: 'pi_1', amount: 12345, refundId: 're_1', status: 'pending' };
        await cb?.(r);
        return [r];
      }),
      platformCancelSubscription: jest.fn().mockImplementation(async () => { calls.push('cancel'); }),
      retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX, items: { data: [{ price: { id: 'p' } }] } }),
      priceMap: {},
      intervalMap: {},
      ...over.stripe,
    };
    const jobSvc = { reconcileOne: jest.fn().mockResolvedValue('applied') };
    return { ctrl: new PlatformBillingController(mongo, billing as never, stripe as never, jobSvc as never, ENT()), stripe, auditRows, refundStore, calls };
  };
  const req = { session: { userId: 'admin' } } as never;

  it('immediate → the plan is computed BEFORE the cancel, persisted, executed, and reported (amount + refund ids) + audited', async () => {
    const { ctrl, stripe, auditRows, refundStore, calls } = mkR();
    const res = await ctrl.cancel('oRoot', { immediate: true } as never, req);
    /**
     * `['plan', 'cancel', 'plan', 'execute']` — the second `plan` is the re-base, and its position is the point.
     *
     * The FIRST plan still happens before the cancel and still does what it always did: it freezes amounts and
     * makes the attempt abortable if Stripe refuses. The SECOND happens only once the cancel has LANDED, and puts
     * the stored plan on the instant the subscription actually ended — without it, a record reused from an
     * earlier ambiguous attempt refunds a figure computed for a cancellation that never happened.
     */
    expect(calls).toEqual(['plan', 'cancel', 'plan', 'execute']);
    expect(stripe.executeRefundPlan).toHaveBeenCalledWith('sub_1', PLAN, [], expect.any(Function));
    expect(res.refund).toMatchObject({ amount: 12345, currency: 'usd', error: null, settled: false }); // pending ≠ settled
    expect(res.refund?.refunds[0]).toMatchObject({ refundId: 're_1', status: 'pending' });
    expect(refundStore.get('sub_1')).toMatchObject({ rootOrgId: 'oRoot', status: 'submitted' }); // the webhook settles it
    expect(auditRows.at(-1)?.outcome).toBe('ok');
  });

  /**
   * Refund review 2026-09-22, M1 (§2 core 2). The customer's history can change between planning a refund and paying
   * it — a refund made by hand, a credit note. Paying the frozen plan anyway paid for the same unused time twice.
   */
  describe('the customer history changed after the plan was made', () => {
    const drift = (moneyMoved: boolean) => new RefundPlanDriftError('refunds made outside this cancellation went from 0 to 3000 (minor units)', moneyMoved, { refundsOutside: { from: 0, to: 3000 } });

    it('BEFORE any refund landed: the plan is re-based from Stripe and the NEW figure is paid — not the frozen one', async () => {
      const PLAN2 = { total: 9345, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 9345, invoiceId: 'in_1' }], deductedServiceRefunds: 3000 };
      let planned = 0;
      const { ctrl, stripe, refundStore } = mkR({ stripe: {
        computeRefundPlan: jest.fn().mockImplementation(async () => (++planned <= 2 ? PLAN : PLAN2)),
        executeRefundPlan: jest.fn()
          .mockImplementationOnce(async () => { throw drift(false); })
          .mockImplementationOnce(async (_s: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
            const r = { paymentIntent: 'pi_1', amount: 9345, refundId: 're_2', status: 'pending' };
            await cb?.(r);
            return [r];
          }),
      } });
      const res = await ctrl.cancel('oRoot', { immediate: true } as never, req);
      expect(stripe.executeRefundPlan).toHaveBeenCalledTimes(2);
      expect((stripe.executeRefundPlan as jest.Mock).mock.calls[1][1]).toEqual(PLAN2);
      expect(res.refund).toMatchObject({ amount: 9345, error: null });
      expect(refundStore.get('sub_1')).toMatchObject({ status: 'submitted', plan: PLAN2 });
    });

    it('AFTER a refund landed: nothing more is paid, and the record is HELD for a person with what was paid and what changed', async () => {
      const { ctrl, stripe, refundStore } = mkR({ stripe: {
        executeRefundPlan: jest.fn().mockImplementation(async (_s: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
          await cb?.({ paymentIntent: 'pi_1', amount: 7000, refundId: 're_1', status: 'pending' });
          throw drift(true);
        }),
      } });
      const res = await ctrl.cancel('oRoot', { immediate: true } as never, req);
      const row = refundStore.get('sub_1')!;
      expect(row.status).toBe('held');
      expect(row.plan).toMatchObject({ hold: { reason: 'changed-during-refund', refundedSoFar: 7000, plannedTotal: PLAN.total } });
      expect((row.plan as { hold: { what: string } }).hold.what).toMatch(/0 to 3000/);
      // …and as numbers, so the screen can show them as money rather than as a sentence in minor units.
      expect(row.plan).toMatchObject({ hold: { refundsOutside: { from: 0, to: 3000 } } });
      expect(res.refund).toMatchObject({ settled: false, error: null, held: { reason: 'changed-during-refund' } });
      // Retry cannot move it — only a person can — and it does not pay again.
      (stripe.executeRefundPlan as jest.Mock).mockClear();
      await ctrl.refundRetry('oRoot', req).catch(() => undefined);
      expect(stripe.executeRefundPlan).not.toHaveBeenCalled();
      // It cannot be closed while the refund it already made is still settling (R4) …
      await expect(ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(refundStore.get('sub_1') as never) } as never, req)).rejects.toThrow(/still settling/);
      // … once Stripe has answered for it (the settlement webhook updates the checkpoint), a person can close it.
      const row0 = refundStore.get('sub_1')!;
      refundStore.set('sub_1', { ...row0, executed: (row0.executed as Array<Record<string, unknown>>).map((e) => ({ ...e, status: 'succeeded' })) });
      await ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(refundStore.get('sub_1') as never) } as never, req);
      expect(refundStore.get('sub_1')).toMatchObject({ status: 'resolved_outside', resolvedOutside: { hold: { reason: 'changed-during-refund' } } });
    });
  });

  it('a plan-compute failure ABORTS the cancel (still wholly retryable — the subscription is untouched)', async () => {
    const { ctrl, stripe, auditRows } = mkR({ stripe: { computeRefundPlan: jest.fn().mockRejectedValue(new Error('stripe down')) } });
    await expect(ctrl.cancel('oRoot', { immediate: true } as never, req)).rejects.toMatchObject({ status: 409 });
    expect(stripe.platformCancelSubscription).not.toHaveBeenCalled();
    expect(auditRows.at(-1)?.outcome).toBe('aborted-refund-plan-failed');
  });

  /**
   * R7-02 — the stale-screen refund. The request used to name only the ORGANISATION, so the server cancelled
   * whatever that org's current subscription happened to be. If the displayed subscription ended and the org
   * took out a new one, the press cancelled AND REFUNDED a subscription the operator never saw; a screen that
   * failed to refresh makes that window arbitrarily wide. The press now carries what the row was showing.
   */
  it('R7-02: a cancel naming a DIFFERENT subscription than the org now has is refused, not resolved', async () => {
    const { ctrl, stripe } = mkR();
    await expect(ctrl.cancel('oRoot', { immediate: true, expectedSubscriptionId: 'sub_OLD' } as never, req))
      .rejects.toMatchObject({ status: 409 });
    // Nothing was cancelled and nothing was refunded — refusing is the only safe answer, since no server-side
    // guess can recover what the operator actually intended.
    expect(stripe.platformCancelSubscription).not.toHaveBeenCalled();
    expect(stripe.computeRefundPlan).not.toHaveBeenCalled();
  });

  it('R7-02: a cancel naming the subscription the org actually has proceeds normally', async () => {
    const { ctrl } = mkR();
    const res = await ctrl.cancel('oRoot', { immediate: true, expectedSubscriptionId: 'sub_1' } as never, req);
    expect(res.canceled).toBe(true);
  });

  it('period-end cancel does NOT refund (the customer keeps what they paid for)', async () => {
    const { ctrl, stripe } = mkR();
    const res = await ctrl.cancel('oRoot', { immediate: false } as never, req);
    expect(stripe.computeRefundPlan).not.toHaveBeenCalled();
    expect(res.refund).toBeNull();
  });

  it('an EXECUTE failure is loud and durable: failed record + canceled-refund-failed audit — and refund-retry replays the FROZEN plan to success', async () => {
    const failing = jest.fn().mockRejectedValueOnce(new Error('stripe down'))
      .mockImplementation(async (_s: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
        const r = { paymentIntent: 'pi_1', amount: 12345, refundId: 're_2', status: 'succeeded' };
        await cb?.(r);
        return [r];
      });
    const { ctrl, stripe, auditRows, refundStore } = mkR({ stripe: { executeRefundPlan: failing } });
    const res = await ctrl.cancel('oRoot', { immediate: true } as never, req);
    expect(res.canceled).toBe(true); // the cancel itself landed
    expect(res.refund?.error).toBe('stripe down');
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'failed', error: 'stripe down' });
    expect(auditRows.at(-1)?.outcome).toBe('canceled-refund-failed');
    const retry = await ctrl.refundRetry('oRoot', req);
    expect(retry.refund).toMatchObject({ amount: 12345, error: null, settled: true });
    expect(stripe.executeRefundPlan).toHaveBeenLastCalledWith('sub_1', PLAN, [], expect.any(Function)); // the persisted plan, never recomputed
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'succeeded' });
  });

  it('refund-retry on an already-succeeded record is a safe no-op report; with no record it 404s', async () => {
    const settled = jest.fn().mockImplementation(async (_s: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
      const r = { paymentIntent: 'pi_1', amount: 12345, refundId: 're_1', status: 'succeeded' };
      await cb?.(r);
      return [r];
    });
    const { ctrl, stripe } = mkR({ stripe: { executeRefundPlan: settled } });
    await ctrl.cancel('oRoot', { immediate: true } as never, req);
    (stripe.executeRefundPlan as jest.Mock).mockClear();
    const again = await ctrl.refundRetry('oRoot', req);
    expect(again.refund).toMatchObject({ amount: 12345, reason: 'already refunded', error: null });
    expect(stripe.executeRefundPlan).not.toHaveBeenCalled(); // no duplicate Stripe call
    const { ctrl: empty } = mkR();
    await expect(empty.refundRetry('oNothing', req)).rejects.toMatchObject({ status: 404 });
  });

  it('a nothing-refundable plan is recorded as none and reported with its reason (never a silent $0)', async () => {
    const zero = { total: 0, currency: 'usd', allocations: [], reason: 'period fully used' };
    const { ctrl, stripe, refundStore } = mkR({ stripe: { computeRefundPlan: jest.fn().mockResolvedValue(zero) } });
    const res = await ctrl.cancel('oRoot', { immediate: true } as never, req);
    expect(stripe.executeRefundPlan).not.toHaveBeenCalled();
    expect(res.refund).toMatchObject({ amount: 0, reason: 'period fully used', error: null });
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'none' });
  });
});

describe('PlatformBillingController — refund record survival across repeated cancels + webhook races (codex R3)', () => {
  const PLAN2 = { total: 12345, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 12345, invoiceId: 'in_1' }], reason: null };
  const req = { session: { userId: 'admin' } } as never;
  const mk = (over: { stripe?: Record<string, jest.Mock> } = {}) => {
    const billing = {
      getSubscription: jest.fn().mockResolvedValue({ ...INSIDE_PERIOD, planTier: 'enterprise', status: 'active', stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' }),
      applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
    };
    const auditRows: Array<Record<string, unknown>> = [];
    const refundStore = new Map<string, Record<string, unknown>>();
    const refundsCol = refundCollection(refundStore);
    const mongo = {
      registryCollection: (name: string) => name === 'platform_refunds'
        ? refundsCol
        : { insertOne: async (d: Record<string, unknown>) => { auditRows.push(d); return {}; }, find: () => ({ toArray: async () => [] }) },
    } as never;
    const stripe = {
      computeRefundPlan: jest.fn().mockResolvedValue(PLAN2),
      executeRefundPlan: jest.fn().mockImplementation(async (_s: string, _p: unknown, already: unknown[], cb: (r: unknown) => Promise<void>) => {
        const r = { paymentIntent: 'pi_1', amount: 12345, refundId: 're_1', status: 'pending' };
        if ((already as Array<{ paymentIntent: string }>).every((e) => e.paymentIntent !== 'pi_1')) await cb(r);
        return [r];
      }),
      platformCancelSubscription: jest.fn().mockResolvedValue(undefined),
      retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX, items: { data: [{ price: { id: 'p' } }] } }),
      priceMap: {},
      intervalMap: {},
      ...over.stripe,
    };
    const jobSvc = { reconcileOne: jest.fn().mockResolvedValue('applied') };
    return { ctrl: new PlatformBillingController(mongo, billing as never, stripe as never, jobSvc as never, ENT()), stripe, refundStore };
  };

  it('a REPEATED immediate cancel reuses the live record — never replans/overwrites it (no double-refund path)', async () => {
    const { ctrl, stripe, refundStore } = mk();
    await ctrl.cancel('oRoot', { immediate: true } as never, req);
    const planAfterFirst = (refundStore.get('sub_1') as { plan: unknown }).plan;
    const callsAfterFirst = (stripe.computeRefundPlan as jest.Mock).mock.calls.length;
    await ctrl.cancel('oRoot', { immediate: true } as never, req);
    /**
     * The invariant is "the SECOND cancel recomputes nothing", so it is measured as a DELTA rather than as a
     * total. The total used to be 1 and is now 2: a landed cancel re-bases the plan onto the instant the
     * subscription actually ended, because a record reused from an earlier attempt otherwise refunds a figure
     * computed for a cancellation that never happened. Asserting the total would have pinned that incidental
     * count instead of the claim this test's name makes.
     */
    expect((stripe.computeRefundPlan as jest.Mock).mock.calls.length).toBe(callsAfterFirst);
    expect((refundStore.get('sub_1') as { plan: unknown }).plan).toEqual(planAfterFirst);
  });

  it('the terminal write preserves a webhook-updated checkpoint (never clobbers `executed` with stale memory)', async () => {
    const { ctrl, refundStore } = mk({
      stripe: {
        executeRefundPlan: jest.fn().mockImplementation(async (_s: string, _p: unknown, _a: unknown[], cb: (r: unknown) => Promise<void>) => {
          const r = { paymentIntent: 'pi_1', amount: 12345, refundId: 're_1', status: 'pending' };
          await cb(r);
          // SIMULATED settlement webhook landing while the executor still runs: it settles the checkpoint
          const doc = refundStore.get('sub_1') as { executed: Array<{ refundId: string; status: string }> };
          doc.executed.find((e) => e.refundId === 're_1')!.status = 'succeeded';
          return [r]; // stale in-memory view still says pending
        }),
      },
    });
    const res = await ctrl.cancel('oRoot', { immediate: true } as never, req);
    const doc = refundStore.get('sub_1') as { status: string; executed: Array<{ status: string }> };
    expect(doc.executed[0].status).toBe('succeeded'); // the webhook's write survived
    expect(doc.status).toBe('succeeded'); // terminal state computed from the DB, not the stale array
    expect(res.refund?.settled).toBe(true);
  });
});

describe('PlatformBillingController — cancel-boundary durability (codex R4: Stripe truth heals stuck plans)', () => {
  const PLAN4 = { total: 12345, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 12345, invoiceId: 'in_1' }], reason: null };
  const req = { session: { userId: 'admin' } } as never;
  const mk4 = (over: { stripe?: Record<string, jest.Mock>; seed?: Record<string, unknown>; seeds?: Record<string, unknown>[]; failReadFor?: string; failStampFor?: string; failStampForAll?: Set<string> } = {}) => {
    const billing = {
      getSubscription: jest.fn().mockResolvedValue({ ...INSIDE_PERIOD, planTier: 'enterprise', status: 'active', stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' }),
      applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
    };
    const refundStore = new Map<string, Record<string, unknown>>();
    if (over.seed) refundStore.set('sub_1', structuredClone(over.seed));
    // SEVERAL records, because B05 is a defect about an org holding more than one (see the test below).
    for (const seed of over.seeds ?? []) refundStore.set(seed._id as string, structuredClone(seed));
    const base = refundCollection(refundStore);
    /**
     * A record whose READ throws. This is the shape the per-record catch defends and the reason the previous
     * version of the starvation test proved nothing: `executeRefundRecord` returns most Stripe failures as
     * VALUES, so injecting one exercised the aggregate rather than the isolation. `findOne` at the top of that
     * method is genuinely uncaught, so a transient database error on ONE record is a real path out of it.
     */
    let refundsCol = over.failReadFor
      ? { ...base, findOne: async (filter: Record<string, unknown>) => {
          if (filter._id === over.failReadFor) throw new Error('poison');
          return base.findOne(filter);
        } }
      : base;
    // A record whose STAMP write rejects — the sibling of the read failure above, and the one the first sweep missed.
    if (over.failStampForAll) {
      const inner = refundsCol;
      refundsCol = { ...inner, updateOne: async (filter: Record<string, unknown>, update: unknown) => {
        if (over.failStampForAll!.has(filter._id as string) && (update as Record<string, unknown>).$max) throw new Error('stamp write rejected');
        return inner.updateOne(filter as never, update as never);
      } };
    }
    if (over.failStampFor) {
      const inner = refundsCol;
      refundsCol = { ...inner, updateOne: async (filter: Record<string, unknown>, update: unknown) => {
        if (filter._id === over.failStampFor && (update as Record<string, unknown>).$max) throw new Error('stamp write rejected');
        return inner.updateOne(filter as never, update as never);
      } };
    }
    // The audit sink used to DISCARD every row, so an assertion about the audited outcome was impossible and
    // "always audit 'failed'" would have passed the tests below (independent review, 2026-09-10). It captures now.
    const auditRows4: Array<Record<string, unknown>> = [];
    const mongo = {
      registryCollection: (name: string) => name === 'platform_refunds'
        ? refundsCol
        : { insertOne: async (d: Record<string, unknown>) => { auditRows4.push(d); return {}; }, find: () => ({ toArray: async () => [] }) },
    } as never;
    const stripe = {
      computeRefundPlan: jest.fn().mockResolvedValue(PLAN4),
      executeRefundPlan: jest.fn().mockImplementation(async (_s: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
        const r = { paymentIntent: 'pi_1', amount: 12345, refundId: 're_1', status: 'succeeded' };
        await cb?.(r);
        return [r];
      }),
      platformCancelSubscription: jest.fn().mockResolvedValue(undefined),
      retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX, items: { data: [{ price: { id: 'p' } }] } }),
      priceMap: {},
      intervalMap: {},
      ...over.stripe,
    };
    const jobSvc = { reconcileOne: jest.fn().mockResolvedValue('applied') };
    return { ctrl: new PlatformBillingController(mongo, billing as never, stripe as never, jobSvc as never, ENT()), stripe, refundStore, auditRows4 };
  };

  it('an AMBIGUOUS cancel error where Stripe shows canceled proceeds with the refund — never a canceled customer without their money', async () => {
    const { ctrl, refundStore } = mk4({ stripe: { platformCancelSubscription: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')) } });
    const res = await ctrl.cancel('oRoot', { immediate: true } as never, req);
    expect(res.canceled).toBe(true);
    expect(res.refund).toMatchObject({ amount: 12345, error: null, settled: true });
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'succeeded' }); // NOT aborted
  });

  it('a cancel error where Stripe proves NOT-canceled aborts the plan and rethrows (no refund of an active subscription)', async () => {
    const { ctrl, stripe, refundStore } = mk4({ stripe: {
      platformCancelSubscription: jest.fn().mockRejectedValue(new Error('boom')),
      retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'active', items: { data: [] } }),
    } });
    await expect(ctrl.cancel('oRoot', { immediate: true } as never, req)).rejects.toThrow('boom');
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'aborted' });
    expect(stripe.executeRefundPlan).not.toHaveBeenCalled();
  });

  it('refund-retry SELF-HEALS a record stuck in planned (crash between cancel and promotion) when Stripe proves canceled', async () => {
    const { ctrl, refundStore } = mk4({ seed: { _id: 'sub_1', rootOrgId: 'oRoot', plan: PLAN4, status: 'planned', executed: null, lease: null, error: null, createdAt: new Date(), updatedAt: new Date() } });
    const res = await ctrl.refundRetry('oRoot', req);
    expect(res.refund).toMatchObject({ amount: 12345, error: null, settled: true });
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'succeeded' });
  });

  it('refund-retry SELF-HEALS an aborted record too when Stripe proves canceled (the losing-concurrent-cancel scenario)', async () => {
    const { ctrl, refundStore } = mk4({ seed: { _id: 'sub_1', rootOrgId: 'oRoot', plan: PLAN4, status: 'aborted', executed: null, lease: null, error: null, createdAt: new Date(), updatedAt: new Date() } });
    const res = await ctrl.refundRetry('oRoot', req);
    expect(res.refund).toMatchObject({ amount: 12345, error: null });
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'succeeded' });
  });

  /**
   * B05 — the shadowing this closes. The org holds TWO records that both still need action: an OLD `failed` one
   * owing 12345, and a NEWER `aborted` one whose plan heals to zero. The previous implementation selected the
   * NEWEST actionable record, so the healed-to-zero one answered the whole request: the caller was told
   * "nothing refundable", the UI clears its retry button on exactly that answer (SaasPlatform.tsx:141), and the
   * 12345 was never executed by anyone again.
   *
   * This test fails against a one-record selection in BOTH of its assertions, which is the point: the older
   * record must actually be paid, and the summary must report the money rather than the zero.
   */
  it('B05: an older FAILED refund is executed even when a newer ACTIONABLE record heals to zero', async () => {
    const ZERO = { total: 0, currency: 'usd', allocations: [], reason: 'period fully used' };
    const { ctrl, refundStore } = mk4({
      seeds: [
        { _id: 'sub_old', rootOrgId: 'oRoot', plan: PLAN4, status: 'failed', executed: [], lease: null,
          error: 'stripe down', createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z') },
        { _id: 'sub_new', rootOrgId: 'oRoot', plan: ZERO, status: 'aborted', executed: [], lease: null,
          error: null, createdAt: new Date('2026-06-01T00:00:00Z'), updatedAt: new Date('2026-06-01T00:00:00Z') },
      ],
      stripe: {
        computeRefundPlan: jest.fn().mockImplementation(async (id: string) => (id === 'sub_new' ? ZERO : PLAN4)),
        retrieveSubscription: jest.fn().mockImplementation(async (id: string) => ({
          id, status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX, items: { data: [{ price: { id: 'p' } }] },
        })),
      },
    });

    const res = await ctrl.refundRetry('oRoot', req);

    // The money that was actually owed moved.
    expect(refundStore.get('sub_old')).toMatchObject({ status: 'succeeded' });
    // And the newer record was settled too, rather than being skipped in the other direction.
    expect(refundStore.get('sub_new')).toMatchObject({ status: 'none' });
    // The one summary the operator sees reports the money, not the zero that used to shadow it.
    expect(res.refund).toMatchObject({ amount: 12345, currency: 'usd', error: null });
  });

  it('B05: a failure on the older record is never hidden behind a later success', async () => {
    const { ctrl, refundStore } = mk4({
      seeds: [
        { _id: 'sub_old', rootOrgId: 'oRoot', plan: PLAN4, status: 'failed', executed: [], lease: null,
          error: 'stripe down', createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z') },
        { _id: 'sub_new', rootOrgId: 'oRoot', plan: PLAN4, status: 'pending', executed: [], lease: null,
          error: null, createdAt: new Date('2026-06-01T00:00:00Z'), updatedAt: new Date('2026-06-01T00:00:00Z') },
      ],
      stripe: {
        executeRefundPlan: jest.fn().mockImplementation(async (id: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
          if (id === 'sub_old') throw new Error('stripe down again');
          const r = { paymentIntent: 'pi_2', amount: 12345, refundId: 're_2', status: 'succeeded' };
          await cb?.(r);
          return [r];
        }),
      },
    });

    const res = await ctrl.refundRetry('oRoot', req);

    // Both ran — the failure did not stop the queue — and the SURVIVING error is the one the operator must see,
    // so the retry affordance stays on screen instead of being cleared by the later success.
    expect(refundStore.get('sub_old')).toMatchObject({ status: 'failed' });
    expect(refundStore.get('sub_new')).toMatchObject({ status: 'succeeded' });
    expect(res.refund.error).toMatch(/stripe down again/);
    // The amount counts only what actually started: the errored record's PLAN total is money owed, not money sent.
    expect(res.refund.amount).toBe(12345);
  });

  /**
   * The bound must be VISIBLE. A cap that silently drops the tail would re-create B05's shadow in a quieter
   * form — "we handled your refunds" while records nobody ran are still sitting there.
   */
  it('B05: a batch larger than the cap executes the cap, and SAYS how many are still owed', async () => {
    const seeds = Array.from({ length: 13 }, (_, i) => ({
      _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: 'stripe down',
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    const { ctrl, stripe, refundStore } = mk4({ seeds });

    const res = await ctrl.refundRetry('oRoot', req);

    // Exactly the cap ran — not all 13, and not one.
    expect((stripe.executeRefundPlan as jest.Mock).mock.calls).toHaveLength(10);
    // And it ran the OLDEST ten: the three most recent are the ones left over.
    expect(refundStore.get('sub_00')).toMatchObject({ status: 'succeeded' });
    expect(refundStore.get('sub_09')).toMatchObject({ status: 'succeeded' });
    expect(refundStore.get('sub_10')).toMatchObject({ status: 'failed' });
    // The caller is TOLD, in a field of its own — an unfinished run is not a failed one.
    expect(res.refund.deferred).toBe(3);
    expect(res.refund.error).toBeNull();
  });

  /**
   * P1 — the starvation the cap introduced, and the reason ordering is by last ATTEMPT rather than by age.
   * Ten records that always fail are the ten OLDEST forever, so an executable eleventh was never reached however
   * many times Retry was pressed. The reviewer reproduced exactly this; it is B05's shadow rebuilt inside B05's fix.
   */
  it('B05/P1: a persistently failing batch cannot starve a healthy record behind it', async () => {
    const seeds = Array.from({ length: 11 }, (_, i) => ({
      _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: 'stripe down',
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    const { ctrl, refundStore } = mk4({
      seeds,
      stripe: {
        // The ten oldest fail every single time; only the eleventh can succeed.
        executeRefundPlan: jest.fn().mockImplementation(async (id: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
          if (id !== 'sub_10') throw new Error('stripe down');
          const r = { paymentIntent: 'pi_10', amount: 12345, refundId: 're_10', status: 'succeeded' };
          await cb?.(r);
          return [r];
        }),
      },
    });

    const first = await ctrl.refundRetry('oRoot', req);
    expect(first.refund.deferred).toBe(1);
    expect(refundStore.get('sub_10')).toMatchObject({ status: 'failed' }); // not reached yet, as expected

    // The SECOND press must reach it. Against oldest-first ordering it never does, however often it is pressed.
    await ctrl.refundRetry('oRoot', req);
    expect(refundStore.get('sub_10')).toMatchObject({ status: 'succeeded' });
  });

  /**
   * The same guarantee when the batch does NOT finish cleanly — which is the case pre-work stamping exists for
   * and the one the test above could not tell apart from post-work stamping (independent review, 2026-09-10).
   * A record whose execution THROWS must not abort the batch, and the batch must still rotate to the back.
   */
  it('B05/P1: a record that THROWS neither aborts the batch nor keeps winning the queue', async () => {
    const seeds = Array.from({ length: 11 }, (_, i) => ({
      _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null,
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    // The OLDEST record raises an UNCAUGHT error on every press — the case that used to abandon the whole batch
    // before the audit row was even written.
    const { ctrl, refundStore, auditRows4 } = mk4({ seeds, failReadFor: 'sub_00' });

    const first = await ctrl.refundRetry('oRoot', req);

    // The poison record failed; the nine healthy records in the SAME batch still ran.
    expect(first.refund.error).toMatch(/poison/);
    expect(refundStore.get('sub_09')).toMatchObject({ status: 'succeeded' });
    // The audit row exists at all — under the old behaviour the throw escaped before it was written.
    expect(auditRows4.at(-1)).toMatchObject({ action: 'refund.retry' });
    // And the batch rotated despite not finishing cleanly, so the eleventh is reached on the next press.
    await ctrl.refundRetry('oRoot', req);
    expect(refundStore.get('sub_10')).toMatchObject({ status: 'succeeded' });
  });

  /**
   * R4-01 — the same defect shape as the throwing EXECUTION, one line earlier, in the same loop. I fixed the
   * instance the reviewer named and left its sibling standing; a single record whose stamp write kept rejecting
   * produced zero executions and zero audit rows across five presses, so one unwritable row cancelled every
   * other refund in the org.
   */
  it('R4-01: a record whose STAMP write rejects does not cancel everybody else\'s refund', async () => {
    const seeds = Array.from({ length: 4 }, (_, i) => ({
      _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null,
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    const { ctrl, refundStore, auditRows4 } = mk4({ seeds, failStampFor: 'sub_00' });

    const res = await ctrl.refundRetry('oRoot', req);

    // The other three were refunded, and the audit row exists at all.
    for (const id of ['sub_01', 'sub_02', 'sub_03']) expect(refundStore.get(id)).toMatchObject({ status: 'succeeded' });
    expect(auditRows4.at(-1)).toMatchObject({ action: 'refund.retry' });
    // The un-stampable record was still ATTEMPTED — a failed stamp costs rotation, not execution.
    expect(refundStore.get('sub_00')).toMatchObject({ status: 'succeeded' });
    expect(res.refund.amount).toBe(12345 * 4);
  });

  /**
   * R5-02 — isolating the stamp failure was not enough. A record that can never be ROTATED sits at the head of
   * the queue permanently, so ten of them held the whole batch and an eleventh healthy record was never
   * attempted across any number of presses. The four-record test above cannot see this: it needs MORE
   * unrotatable records than the cap.
   */
  /**
   * THE SCHEDULING GUARANTEE, stated as the sweep now provides it: a record needing action is reached within
   * ceil(total / batch) presses NO MATTER WHAT THE DATABASE DOES.
   *
   * This replaced four versions that each starved whichever records could not be stamped — reserved shares,
   * leftover slots, and a capped skip-list that a long enough run of unstampable records defeats. All three made
   * progress depend on a write that, in the case they existed for, is failing. So these tests make every record
   * unstampable: nothing rotates durably, and the sweep alone has to deliver.
   */
  const failingSeeds = (n: number) => Array.from({ length: n }, (_, i) => ({
    _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
    executed: [], lease: null, error: null,
    createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
  }));

  it('the sweep reaches EVERY record even when nothing can be stamped at all', async () => {
    const seeds = failingSeeds(25);
    const allIds = new Set(seeds.map((x) => x._id as string));
    const { ctrl, stripe } = mk4({
      seeds,
      failStampForAll: allIds, // not one record can rotate durably
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });

    // 25 records, batch of 10 → three presses must cover all of them.
    for (let press = 0; press < 3; press += 1) await ctrl.refundRetry('oRoot', req);

    const attempted = new Set((stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0] as string));
    expect(attempted).toEqual(allIds);
  });

  it('each press takes a DIFFERENT window, so no record is repeated while others wait', async () => {
    const seeds = failingSeeds(25);
    const { ctrl, stripe } = mk4({
      seeds,
      failStampForAll: new Set(seeds.map((x) => x._id as string)),
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });

    const batches: string[][] = [];
    for (let press = 0; press < 2; press += 1) {
      (stripe.executeRefundPlan as jest.Mock).mockClear();
      await ctrl.refundRetry('oRoot', req);
      batches.push((stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0] as string));
    }
    expect(batches[0]).toHaveLength(10);
    expect(batches[1]).toHaveLength(10);
    // Disjoint: the second press moved on rather than re-running the first ten, which is the whole point.
    expect(batches[0].filter((id) => batches[1].includes(id))).toEqual([]);
  });

  /**
   * R10-01 — the counterexample that killed the POSITIONAL cursor. Records settle and arrive between presses, so
   * every index behind them shifts; an index-based cursor then walks over the same records forever and one is
   * never reached (the reviewer measured 400 presses, zero attempts). Resuming by IDENTITY survives the churn.
   */
  it('R10-01: a record is still reached when the backlog CHANGES between presses', async () => {
    const seeds = failingSeeds(15);
    const { ctrl, stripe, refundStore } = mk4({
      seeds,
      failStampForAll: new Set(seeds.map((x) => x._id as string)), // nothing rotates durably
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });

    /**
     * The churn is the counterexample's, not a milder one: after each press the record the cursor points AT
     * settles, and a NEWER record arrives at the head. Every index behind them shifts, so a positional cursor
     * keeps stepping over the same gap and one record is never attempted however long you press. Resuming by
     * identity survives it — a cursor whose record is gone falls back to the head rather than to a stale index.
     */
    const attempted = new Set<string>();
    for (let press = 0; press < 6; press += 1) {
      (stripe.executeRefundPlan as jest.Mock).mockClear();
      await ctrl.refundRetry('oRoot', req);
      const batch = (stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0] as string);
      batch.forEach((id) => attempted.add(id));
      const settled = batch[batch.length - 1];
      if (settled) refundStore.delete(settled);
      refundStore.set(`sub_new_${press}`, { _id: `sub_new_${press}`, rootOrgId: 'oRoot', plan: PLAN4,
        status: 'failed', executed: [], lease: null, error: null,
        createdAt: new Date(2025, 0, press + 1), updatedAt: new Date(2025, 0, press + 1) });
    }

    // Every record from the ORIGINAL backlog was reached despite the renumbering underneath it each press.
    for (const seed of seeds) expect(attempted.has(seed._id as string)).toBe(true);
  });

  /**
   * R11-01 — the sort and the cursor must describe ONE ordering. The sort left equal-timestamp records in
   * whatever order they arrived while the cursor demanded a strictly greater id, so with identical timestamps
   * the same ten were selected on every press and the eleventh was never attempted (400 presses, zero).
   */
  it('R11-01: records with IDENTICAL timestamps are all reached', async () => {
    const sameInstant = new Date(2026, 3, 3);
    // Descending ids on identical timestamps — the exact shape where two orderings disagree.
    const seeds = Array.from({ length: 11 }, (_, i) => ({
      _id: `sub_${String(20 - i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null, createdAt: sameInstant, updatedAt: sameInstant,
    }));
    const { ctrl, stripe } = mk4({
      seeds,
      failStampForAll: new Set(seeds.map((x) => x._id as string)), // nothing rotates, so only the cursor moves
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });

    for (let press = 0; press < 3; press += 1) await ctrl.refundRetry('oRoot', req);

    const attempted = new Set((stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0] as string));
    expect(attempted.size).toBe(11);
  });

  /**
   * R11-02 — a cursor kept past the press that needed it starves newcomers. The key is taken BEFORE stamping, so
   * records that DID rotate move beyond it while a newly arrived record — carrying no timestamp at all — sorts
   * before it and is stepped over on every press. Measured at 4,000 attempts with the newcomer never once tried.
   */
  it('R11-02: a record arriving after a successful press is not stepped over forever', async () => {
    const seeds = failingSeeds(11); // stampable: they rotate normally, which is what set the trap
    const { ctrl, stripe, refundStore } = mk4({
      seeds,
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });

    await ctrl.refundRetry('oRoot', req);
    await ctrl.refundRetry('oRoot', req);
    // A newcomer with no lastRetryAt — it belongs at the HEAD of the queue, having never been attempted.
    refundStore.set('sub_newcomer', { _id: 'sub_newcomer', rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null, createdAt: new Date(2026, 5, 5), updatedAt: new Date(2026, 5, 5) });

    (stripe.executeRefundPlan as jest.Mock).mockClear();
    await ctrl.refundRetry('oRoot', req);

    // Reached on the very next press, because nothing needed stepping over and the cursor was cleared.
    expect((stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0])).toContain('sub_newcomer');
  });

  /**
   * The MIXED window — some records in a press rotate, some do not — which is the case the cursor rule is most
   * likely to get wrong, because the two halves end up in different parts of the ordering afterwards. The
   * property that has to hold is the only one that matters: over enough presses, everything is reached.
   */
  it('a window where SOME records rotate and others cannot still reaches every record', async () => {
    const seeds = failingSeeds(25);
    // Every third record cannot be stamped, so each window is a mixture rather than all one kind.
    const unstampable = new Set(seeds.filter((_, i) => i % 3 === 0).map((x) => x._id as string));
    const { ctrl, stripe } = mk4({
      seeds,
      failStampForAll: unstampable,
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });

    const attempted = new Set<string>();
    for (let press = 0; press < 8; press += 1) {
      (stripe.executeRefundPlan as jest.Mock).mockClear();
      await ctrl.refundRetry('oRoot', req);
      (stripe.executeRefundPlan as jest.Mock).mock.calls.forEach((c) => attempted.add(c[0] as string));
    }
    expect(attempted.size).toBe(25);
  });

  /**
   * R10-02 — one controller-wide cursor let unrelated organisations advance each other's position, pinning each
   * to the same ten records forever. The cursor is per org.
   */
  it('R10-02: two orgs retrying alternately do not move each other\'s place in the queue', async () => {
    const forOrg = (org: string) => Array.from({ length: 15 }, (_, i) => ({
      _id: `${org}_${String(i).padStart(2, '0')}`, rootOrgId: org, plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null,
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    const seeds = [...forOrg('oA'), ...forOrg('oB')];
    const { ctrl, stripe } = mk4({
      seeds,
      failStampForAll: new Set(seeds.map((x) => x._id as string)),
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });

    // Alternating presses. With a shared cursor each org keeps re-reading one end of its own list.
    for (const org of ['oA', 'oB', 'oA', 'oB']) await ctrl.refundRetry(org, req);

    const attempted = (stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0] as string);
    // Each org covered its whole backlog in its own two presses, unaffected by the other's.
    for (const org of ['oA', 'oB']) {
      const mine = new Set(attempted.filter((id) => id.startsWith(org)));
      expect(mine.size).toBe(15);
    }
  });

  /**
   * The DURABLE half, asserted on its own: with writes working, a record that was attempted sorts behind one
   * that was not, so priority follows how long each has waited. Without this an implementation that ignored
   * `lastRetryAt` entirely still passed every scheduling test here.
   */
  it('orders by least-recently-attempted, not merely by age', async () => {
    const seeds = failingSeeds(3);
    // The OLDEST was attempted recently; the others never have been, so they must come first despite being newer.
    seeds[0] = { ...seeds[0], lastRetryAt: new Date(2026, 6, 1) } as never;
    const { ctrl, stripe } = mk4({
      seeds,
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });
    await ctrl.refundRetry('oRoot', req);
    expect((stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0]))
      .toEqual(['sub_01', 'sub_02', 'sub_00']);
  });

  it('a backlog that FITS in one batch is taken whole, in priority order — no sweeping needed', async () => {
    const seeds = failingSeeds(4);
    const { ctrl, stripe } = mk4({
      seeds,
      failStampForAll: new Set(seeds.map((x) => x._id as string)),
      stripe: { executeRefundPlan: jest.fn().mockImplementation(async () => { throw new Error('stripe down'); }) },
    });
    await ctrl.refundRetry('oRoot', req);
    // Every one of them, oldest first — a small backlog must never be rationed by a cursor.
    expect((stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0]))
      .toEqual(['sub_00', 'sub_01', 'sub_02', 'sub_03']);
  });

  /**
   * R6-01 — the same starvation pointing the other way. Demoting unrotatable records to leftover slots meant ten
   * ROTATABLE records that fail on execution filled every batch, so an executable but unrotatable eleventh was
   * never attempted at all. Half the batch is now reserved for each side, so neither can exclude the other.
   */
  it('R6-01: rotatable-but-failing records cannot crowd out an unrotatable one either', async () => {
    const seeds = Array.from({ length: 11 }, (_, i) => ({
      _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null,
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    const { ctrl, stripe } = mk4({
      seeds,
      failStampForAll: new Set(['sub_10']), // the youngest cannot be rotated...
      stripe: {
        // ...and the ten ahead of it rotate fine but always fail to execute, so they return to the queue head.
        executeRefundPlan: jest.fn().mockImplementation(async (id: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
          if (id !== 'sub_10') throw new Error('stripe down');
          const r = { paymentIntent: 'pi_10', amount: 12345, refundId: 're_10', status: 'succeeded' };
          await cb?.(r);
          return [r];
        }),
      },
    });

    // Press one fills with the ten ahead of it — that is the cap doing its job, not the defect.
    await ctrl.refundRetry('oRoot', req);
    /**
     * Press two is where the guarantee lives. Those ten rotated (they carry a fresh stamp), while the record
     * that could NOT be stamped kept none — so it now sorts to the FRONT of the queue rather than waiting for a
     * leftover slot that never came. Against the leftover-only scheduling this replaced, it is never reached at
     * all, however many times Retry is pressed.
     */
    await ctrl.refundRetry('oRoot', req);
    expect((stripe.executeRefundPlan as jest.Mock).mock.calls.map((c) => c[0])).toContain('sub_10');
  });

  it('B05/P2: a capped-but-successful run is audited as incomplete, never as failed', async () => {
    const seeds = Array.from({ length: 12 }, (_, i) => ({
      _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null,
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    const { ctrl, auditRows4 } = mk4({ seeds });
    const res = await ctrl.refundRetry('oRoot', req);
    // Ten refunds really started. Calling that "failed" cries wolf at the operator and poisons the audit trail.
    expect(res.refund.error).toBeNull();
    expect(res.refund.deferred).toBe(2);
    expect(res.refund.amount).toBe(12345 * 10);
    // ASSERTED, not assumed: the audit row must say `incomplete`. Without this an implementation that always
    // wrote 'failed' passed every other assertion here.
    expect(auditRows4.at(-1)).toMatchObject({ action: 'refund.retry', outcome: 'incomplete' });
  });

  it('B05/P3: a genuine error does NOT suppress the deferred count', async () => {
    const seeds = Array.from({ length: 12 }, (_, i) => ({
      _id: `sub_${String(i).padStart(2, '0')}`, rootOrgId: 'oRoot', plan: PLAN4, status: 'failed',
      executed: [], lease: null, error: null,
      createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(2026, 0, i + 1),
    }));
    const { ctrl } = mk4({
      seeds,
      stripe: {
        executeRefundPlan: jest.fn().mockImplementation(async (id: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
          if (id === 'sub_00') throw new Error('issuer rejected');
          const r = { paymentIntent: `pi_${id}`, amount: 12345, refundId: `re_${id}`, status: 'succeeded' };
          await cb?.(r);
          return [r];
        }),
      },
    });
    const res = await ctrl.refundRetry('oRoot', req);
    // Both facts survive: something failed AND work remains. Reporting only the first is how the tail got lost.
    expect(res.refund.error).toMatch(/issuer rejected/);
    expect(res.refund.deferred).toBe(2);
  });

  it('a planned record whose subscription is genuinely NOT canceled keeps refusing execution', async () => {
    const { ctrl, stripe, refundStore } = mk4({
      seed: { _id: 'sub_1', rootOrgId: 'oRoot', plan: PLAN4, status: 'planned', executed: null, lease: null, error: null, createdAt: new Date(), updatedAt: new Date() },
      stripe: { retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'active', items: { data: [] } }) },
    });
    const res = await ctrl.refundRetry('oRoot', req);
    expect(res.refund?.error).toMatch(/cancel has not landed/);
    expect(stripe.executeRefundPlan).not.toHaveBeenCalled();
    expect(refundStore.get('sub_1')).toMatchObject({ status: 'planned' });
  });
});

describe('PlatformBillingController — R5 boundary refinements', () => {
  const PLAN5 = { total: 12345, currency: 'usd', allocations: [{ paymentIntent: 'pi_1', amount: 12345, invoiceId: 'in_1' }], reason: null };
  const req = { session: { userId: 'admin' } } as never;
  const build = (records: Array<Record<string, unknown>>, stripeOver: Record<string, jest.Mock> = {}) => {
    const store = new Map<string, Record<string, unknown>>(records.map((r) => [r._id as string, structuredClone(r)]));
    const col = refundCollection(store);
    const mongo = { registryCollection: (n: string) => n === 'platform_refunds' ? col : { insertOne: async () => ({}), find: () => ({ toArray: async () => [] }) } } as never;
    const billing = {
      getSubscription: jest.fn().mockResolvedValue({ ...INSIDE_PERIOD, planTier: 'enterprise', status: 'active', stripeSubscriptionId: 'sub_old', stripeCustomerId: 'cus_1' }),
      applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
    };
    const stripe = {
      computeRefundPlan: jest.fn().mockResolvedValue(PLAN5),
      executeRefundPlan: jest.fn().mockImplementation(async (_s: string, _p: unknown, _a: unknown[], cb?: (r: unknown) => Promise<void>) => {
        const r = { paymentIntent: 'pi_1', amount: 12345, refundId: 're_1', status: 'succeeded' };
        await cb?.(r);
        return [r];
      }),
      platformCancelSubscription: jest.fn().mockResolvedValue(undefined),
      retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_old', status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX, items: { data: [] } }),
      priceMap: {},
      intervalMap: {},
      ...stripeOver,
    };
    const jobSvc = { reconcileOne: jest.fn().mockResolvedValue('applied') };
    return { ctrl: new PlatformBillingController(mongo, billing as never, stripe as never, jobSvc as never, ENT()), store, stripe };
  };

  it('INDETERMINATE cancel outcome (Stripe retrieve also fails) keeps the plan PLANNED — never aborted on a guess — and surfaces a retryable 409', async () => {
    const { ctrl, store } = build([], {
      platformCancelSubscription: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')),
      retrieveSubscription: jest.fn().mockRejectedValue(new Error('also down')),
    });
    await expect(ctrl.cancel('oRoot', { immediate: true } as never, req)).rejects.toMatchObject({ status: 409 });
    expect(store.get('sub_old')).toMatchObject({ status: 'planned' }); // preserved for the self-heal retry
  });

  it('retry selects an OLDER stuck planned record even behind a newer terminal (succeeded) record, and self-heals it', async () => {
    const { ctrl, store } = build([
      { _id: 'sub_old', rootOrgId: 'oRoot', plan: PLAN5, status: 'planned', executed: null, lease: null, error: null, createdAt: new Date('2026-07-01'), updatedAt: new Date('2026-07-01') },
      { _id: 'sub_new', rootOrgId: 'oRoot', plan: { total: 1, currency: 'usd', allocations: [{ paymentIntent: 'pi_9', amount: 1, invoiceId: 'i9' }] }, status: 'succeeded', executed: [], lease: null, error: null, createdAt: new Date('2026-07-15'), updatedAt: new Date('2026-07-15') },
    ]);
    const res = await ctrl.refundRetry('oRoot', req);
    expect(res.refund).toMatchObject({ amount: 12345, error: null, settled: true }); // the OLD record's plan ran
    expect(store.get('sub_old')).toMatchObject({ status: 'succeeded' });
  });

  it('B03: the executor\'s TERMINAL write carries the checkpoint version it judged, not just its lease', () => {
    /**
     * The lease answers "am I still the executor?" and nothing more. A settlement webhook can change a checkpoint
     * without taking the lease, and the executor then wrote a verdict computed from checkpoints that no longer
     * existed — a failed refund recorded as complete. Asserted on the FILTER because the interleaving has no seam
     * to pause on; that the version MOVES when checkpoints move is pinned separately against real Mongo.
     */
    const writes: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
    const row: Record<string, unknown> = {
      _id: 'sub_x', rootOrgId: 'oRoot', status: 'pending', checkpointsRev: 4,
      plan: { total: 100, currency: 'usd', allocations: [{ paymentIntent: 'pi_x', amount: 100, invoiceId: 'in_x' }] },
      executed: [], lease: null, error: null, createdAt: new Date(), updatedAt: new Date(),
    };
    const col = {
      find: () => ({ sort: () => ({ toArray: async () => [structuredClone(row)] }) }),
      findOne: async () => structuredClone(row),
      findOneAndUpdate: async () => { row.status = 'executing'; row.lease = { runId: 'run-1', at: new Date() }; return structuredClone(row); },
      updateOne: async (f: Record<string, unknown>, u: Record<string, unknown>) => { writes.push({ filter: f, update: u }); return { matchedCount: 1 }; },
    };
    const stripe = {
      executeRefundPlan: async (_s: string, _p: unknown, _c: unknown[], cb?: (r: unknown) => Promise<void>) => {
        await cb?.({ paymentIntent: 'pi_x', amount: 100, refundId: 're_x', status: 'succeeded' });
        return [{ paymentIntent: 'pi_x', amount: 100, refundId: 're_x', status: 'succeeded' }];
      },
      retrieveSubscription: async () => ({ id: 'sub_x', status: 'canceled', canceled_at: CANCELED_AT_UNIX, ended_at: ENDED_AT_UNIX }),
    };
    const ctrl = new PlatformBillingController(
      { registryCollection: () => col } as never,
      { getSubscription: async () => ({ stripeSubscriptionId: 'sub_x' }) } as never,
      stripe as never,
      { reconcileOne: async () => {} } as never,
    ENT(),
    );
    return ctrl.refundRetry('oRoot', { session: { userId: 'admin' } } as never).then(() => {
      // The checkpoint PUSH is also lease-fenced, so the terminal write is identified by what it writes —
      // the final status — rather than by the fence it shares with the push.
      const terminal = writes.find((w) => 'status' in ((w.update.$set ?? {}) as Record<string, unknown>));
      expect(terminal).toBeDefined();
      //  reads a dot as a PATH, so the key is checked directly — the filter really does carry
      //  as a literal key, which is what Mongo needs.
      expect(Object.keys(terminal!.filter)).toContain('lease.runId');
      expect(terminal!.filter).toHaveProperty('checkpointsRev');
    });
  });
});
/**
 * Same-model falsification of the refund repairs, 2026-09-22 — the counterexamples made KEPT tests. These run the REAL
 * controller over the REAL StripeService; only the Stripe client is fake. §2 core 2: each fails on the code before it.
 */
describe('refund repairs, second pass — the real controller over the real Stripe service', () => {
  const paging = <T>(items: T[]) => ({ autoPagingToArray: async () => items });
  const JUL_1 = 1_782_864_000;
  const AUG_1 = 1_785_542_400;
  const ENDED = Math.floor((JUL_1 + AUG_1) / 2); // halfway through the month: 5000 of 10000 unused
  const INV = {
    id: 'in_1', created: JUL_1, status: 'paid', currency: 'usd', amount_paid: 10000, total: 10000, total_excluding_tax: 10000,
    starting_balance: 0, ending_balance: 0, pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
    lines: { data: [{ amount: 10000, period: { start: JUL_1, end: AUG_1 }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } }], has_more: false },
    payments: { data: [{ status: 'paid', amount_paid: 10000, payment: { payment_intent: 'pi_1' } }], has_more: false },
  };
  type Refund = { id: string; amount: number; status: string; metadata: Record<string, string> };
  const ours = (id: string, amount: number, status = 'succeeded'): Refund =>
    ({ id, amount, status, metadata: { spotctlSubscription: 'sub_1', kind: 'immediate-cancel-unused', spotctlRefundType: 'service' } });
  function world(refunds: Refund[]) {
    const created: Array<{ amount: number }> = [];
    const client = {
      invoices: { list: () => paging([INV]) },
      creditNotes: { list: () => paging([]) },
      refunds: {
        list: () => paging(refunds.map(r => ({ created: JUL_1, currency: 'usd', payment_intent: 'pi_1', ...r }))),
        create: jest.fn(async (p: { amount: number; metadata: Record<string, string> }) => {
          const r = { id: `re_new${created.length}`, amount: p.amount, status: 'pending', metadata: p.metadata };
          created.push(r); refunds.push(r); return r;
        }),
      },
      subscriptions: { retrieve: async () => ({ id: 'sub_1', status: 'canceled', ended_at: ENDED, canceled_at: ENDED }) },
    };
    process.env.STRIPE_SECRET_KEY = 'sk_test_x';
    const svc = new StripeService();
    (svc as unknown as { stripe: unknown }).stripe = client;
    delete process.env.STRIPE_SECRET_KEY;
    const store = new Map<string, RefundRow>();
    const audits: RefundRow[] = [];
    const mongo = { registryCollection: (n: string) => (n === 'platform_refunds' ? refundCollection(store)
      : { insertOne: async (d: RefundRow) => { audits.push(d); return {}; }, find: () => ({ toArray: async () => [] }) }) } as never;
    const ctrl = new PlatformBillingController(mongo, {} as never, svc, { reconcileOne: async () => 'x' } as never, ENT());
    return { svc, client, created, store, ctrl, audits };
  }
  const req = { session: { userId: 'admin' } } as never;
  const stale = new Date(Date.now() - 10 * 60_000);

  it('R1 — a refund of THIS cancellation that exists at Stripe with no checkpoint counts as money moved: held, never paid again', async () => {
    const refunds: Refund[] = [];
    const w = world(refunds);
    const frozen = await w.svc.computeRefundPlan('sub_1', new Date(ENDED * 1000)); // planned before anything existed
    refunds.push(ours('re_orphan', 5000), { id: 're_hand', amount: 1000, status: 'succeeded', metadata: { spotctlRefundType: 'service' } });
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', plan: frozen, status: 'executing', executed: [], lease: { runId: 'dead', at: stale }, error: null, basisAt: new Date(ENDED * 1000), createdAt: stale, updatedAt: stale });
    await w.ctrl.refundRetry('oRoot', req);
    expect(w.created).toEqual([]); // the 5000 already paid is not followed by another 4000 (measured 9000 before)
    expect(w.store.get('sub_1')).toMatchObject({ status: 'held', plan: { hold: { reason: 'changed-during-refund' } } });
  });

  it('R3 — a re-plan archives the dead checkpoints instead of carrying them: the new figure is paid, the record is not wedged', async () => {
    const refunds: Refund[] = [ours('re_f', 5000, 'failed')];
    const w = world(refunds);
    const frozen = await w.svc.computeRefundPlan('sub_1', new Date(ENDED * 1000));
    refunds.push({ id: 're_hand', amount: 1000, status: 'succeeded', metadata: { spotctlRefundType: 'service' } });
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', plan: frozen, status: 'executing', executed: [{ paymentIntent: 'pi_1', amount: 5000, refundId: 're_f', status: 'failed' }], lease: { runId: 'dead', at: stale }, error: null, basisAt: new Date(ENDED * 1000), createdAt: stale, updatedAt: stale });
    const out = await w.ctrl.refundRetry('oRoot', req);
    expect(out.refund.error).toBeNull(); // "invalid refund checkpoints" on every press before
    expect(w.created.map((c) => c.amount)).toEqual([4000]); // 5000 unused − the 1000 service refund
    expect(w.store.get('sub_1')).toMatchObject({ plan: { total: 4000 }, supersededCheckpoints: [{ refundId: 're_f', status: 'failed' }] });
  });

  it('R4 — a held record shows its refunds by LIVE state, and cannot be closed while one is still settling', async () => {
    expect(liveRefundState([
      { paymentIntent: 'a', amount: 7000, refundId: 'r1', status: 'failed' },
      { paymentIntent: 'b', amount: 300, refundId: 'r2', status: 'succeeded' },
      { paymentIntent: 'c', amount: 20, refundId: 'r3', status: 'pending' },
    ] as never)).toEqual({ settled: 300, pending: 20, failed: 7000 });
    const w = world([]);
    const hold = { reason: 'changed-during-refund', refundedSoFar: 7000, plannedTotal: 9000, what: 'x' };
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', plan: { total: 9000, currency: 'usd', allocations: [], hold }, status: 'held', executed: [{ paymentIntent: 'pi_1', amount: 7000, refundId: 're_1', status: 'pending' }], lease: null, error: null, createdAt: stale, updatedAt: stale });
    await expect(w.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(w.store.get('sub_1') as never) } as never, req)).rejects.toThrow(/still settling/);
    expect(w.store.get('sub_1')?.status).toBe('held');
    // Retry reports the refunds this hold already made, not "0 and no refunds" (R8)
    const out = await w.ctrl.refundRetry('oRoot', req);
    expect(out.refund).toMatchObject({ amount: 7000, held: { reason: 'changed-during-refund' }, refunds: [{ refundId: 're_1' }] });
  });

  it('R5: source drift AFTER granular confirmation re-holds without paying a newly computed amount', async () => {
    const refunds: Refund[] = [{ id: 're_prior', amount: 2000, status: 'succeeded', metadata: {} }];
    const w = world(refunds); const basisAt = new Date(ENDED * 1000);
    const plan = await w.svc.computeRefundPlan('sub_1', basisAt);
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', plan, basisAt, status: 'held', executed: [], lease: null, error: null, createdAt: stale, updatedAt: stale });
    const request = { subscriptionId: 'sub_1', ...refundHoldReview(w.store.get('sub_1') as never), decisions: [{ refundId: 're_prior', treatAs: 'service' }] };
    const { preview } = await w.ctrl.previewRefundHold('oRoot', request as never); expect(preview.amount).toBe(3000);
    const execute = w.svc.executeRefundPlan.bind(w.svc);
    jest.spyOn(w.svc, 'executeRefundPlan').mockImplementationOnce(async (...args) => {
      refunds[0].metadata.spotctlRefundType = 'goodwill'; return execute(...args);
    });
    const out = await w.ctrl.decideRefundHold('oRoot', { ...request, previewDigest: preview.previewDigest } as never, req);
    expect(w.created).toEqual([]); expect(out.refund.held).toBeDefined(); expect(w.store.get('sub_1')?.status).toBe('held');
    const next = { subscriptionId: 'sub_1', ...refundHoldReview(w.store.get('sub_1') as never), decisions: [] };
    const fresh = await w.ctrl.previewRefundHold('oRoot', next as never); expect(fresh.preview.amount).toBe(5000);
    await w.ctrl.decideRefundHold('oRoot', { ...next, previewDigest: fresh.preview.previewDigest } as never, req);
    expect(w.created.map(c => c.amount)).toEqual([5000]);
    expect(w.store.get('sub_1')?.holdDecisionHistory).toEqual([expect.objectContaining({ decisions: request.decisions, amount: 3000, currency: 'usd', previewDigest: preview.previewDigest })]);
    expect(w.store.get('sub_1')?.holdDecision).toMatchObject({ amount: 5000, currency: 'usd', previewDigest: fresh.preview.previewDigest });
  });

  it('R5: a webhook checkpoint change invalidates the outside-close snapshot even at the same review revision', async () => {
    const w = world([]); const hold = { reason: 'changed-during-refund', refundedSoFar: 3000, plannedTotal: 5000, what: 'changed' };
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', status: 'held', plan: { total: 5000, currency: 'usd', allocations: [], hold }, executed: [{ refundId: 're_old', amount: 3000, status: 'succeeded', paymentIntent: 'pi_1' }], checkpointsRev: 0, lease: null });
    const shown = refundHoldReview(w.store.get('sub_1') as never);
    w.store.set('sub_1', { ...w.store.get('sub_1')!, executed: [{ refundId: 're_old', amount: 3000, status: 'failed', paymentIntent: 'pi_1' }], checkpointsRev: 1 });
    await expect(w.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...shown } as never, req)).rejects.toThrow(/changed/);
    expect(w.store.get('sub_1')?.status).toBe('held'); expect(w.created).toEqual([]);
  });

  it.each([0, 1234])('R5: an outside amount %i is durable attestation only, never automatic money', async amountMinor => {
    const w = world([]); const hold = { reason: 'unclassified-invoice-line', lines: [{ invoiceId: 'in_1', amount: 99, description: 'unknown' }] };
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', status: 'held', plan: { total: 0, currency: 'usd', allocations: [], hold }, executed: [], lease: null });
    const out = await w.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(w.store.get('sub_1') as never), amountMinor, currency: 'usd' } as never, req);
    expect(w.store.get('sub_1')).toMatchObject({ resolvedOutside: { attestation: { amountMinor, currency: 'usd' } } });
    expect(out.refund.amount).toBe(0); expect(w.created).toEqual([]);
  });
  it.each([{ amountMinor: '10', currency: 'usd' }, { amountMinor: -1, currency: 'usd' }, { amountMinor: 1.5, currency: 'usd' }, { amountMinor: Number.NaN, currency: 'usd' }, { amountMinor: Number.MAX_SAFE_INTEGER + 1, currency: 'usd' }, { amountMinor: 1, currency: 'eur' }, { amountMinor: 1 }, { currency: 'usd' }])('R5: invalid outside statement is rejected unchanged: %j', async amount => {
    const w = world([]); const hold = { reason: 'unclassified-invoice-line', lines: [] };
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', status: 'held', plan: { total: 0, currency: 'usd', allocations: [], hold }, executed: [], lease: null });
    await expect(w.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...refundHoldReview(w.store.get('sub_1') as never), ...amount } as never, req)).rejects.toMatchObject({ status: 400 });
    expect(w.store.get('sub_1')?.status).toBe('held');
  });
  it.each(['xyz', 'kwd'])('R5: a matching but unsupported %s cannot attest an amount', async currency => {
    const w = world([]); const hold = { reason: 'unclassified-invoice-line', lines: [] };
    w.store.set('sub_1', { _id: 'sub_1', rootOrgId: 'oRoot', status: 'held', plan: { total: 0, currency, allocations: [], hold }, executed: [], lease: null });
    const shown = refundHoldReview(w.store.get('sub_1') as never);
    await expect(w.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...shown, amountMinor: 1, currency } as never, req)).rejects.toMatchObject({ status: 400 });
    await expect(w.ctrl.resolveRefundOutside('oRoot', { subscriptionId: 'sub_1', ...shown } as never, req)).resolves.toMatchObject({ refund: { amount: 0 } });
  });

  it('R6 — with nothing actionable, Retry reports a HELD record before a settled one — never "nothing refundable" over money waiting', async () => {
    const w = world([]);
    const d1 = { reason: 'unlabelled-prior-refund', unlabelledAmount: 1, unlabelledCount: 1, ifService: 0, ifGoodwill: 1 };
    w.store.set('sub_old', { _id: 'sub_old', rootOrgId: 'oRoot', plan: { total: 0, currency: 'usd', allocations: [], hold: d1 }, status: 'held', executed: [], lease: null, error: null, createdAt: new Date(Date.now() - 86_400_000), updatedAt: stale });
    w.store.set('sub_new', { _id: 'sub_new', rootOrgId: 'oRoot', plan: { total: 0, currency: 'usd', allocations: [], reason: 'period fully used' }, status: 'none', executed: [], lease: null, error: null, createdAt: new Date(), updatedAt: new Date() });
    const out = await w.ctrl.refundRetry('oRoot', req);
    expect(out.refund).toMatchObject({ held: { reason: 'unlabelled-prior-refund' }, settled: false });
    expect(out.refund.reason).not.toMatch(/fully used|nothing refundable/);
  });
});

/**
 * The mandatory reason is enforced by the validation pipe, which a direct controller call bypasses — so it is
 * asserted where it actually lives (§5.1 whitelist shape, same as SetAccessModeDto).
 */
describe('PlatformTerminateDto — the reason is not optional', () => {
  const errs = (body: unknown) => validate(plainToInstance(PlatformTerminateDto, body));

  it('accepts a real reason', async () => {
    expect(await errs({ reason: 'chargeback fraud — card issuer confirmed three disputes' })).toHaveLength(0);
  });

  it('rejects a missing, empty, or throwaway reason — the audit row must be answerable later', async () => {
    for (const bad of [{}, { reason: '' }, { reason: 'abuse' }, { reason: '   ' }, { reason: ' '.repeat(40) }, { reason: 123 }, { reason: null }]) {
      expect((await errs(bad)).length).toBeGreaterThan(0);
    }
  });

  it('rejects a reason longer than the field is meant to hold', async () => {
    expect((await errs({ reason: 'x'.repeat(501) })).length).toBeGreaterThan(0);
  });
});
