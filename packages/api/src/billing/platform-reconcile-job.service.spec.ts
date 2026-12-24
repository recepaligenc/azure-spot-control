import { PlatformReconcileJobService } from './platform-reconcile-job.service';

const NOW = new Date('2026-07-19T18:00:00Z');

function fakeInfra(subs: Array<Record<string, unknown>>) {
  const store: { jobs: Record<string, unknown>[]; } = { jobs: [] };
  const mongo = {
    registryCollection: (name: string) => name === 'platform_jobs'
      ? {
          findOne: async () => store.jobs[0] ?? null,
          insertOne: async (d: Record<string, unknown>) => {
            if (store.jobs.length > 0) throw Object.assign(new Error('dup'), { code: 11000 });
            store.jobs[0] = d;
            return {};
          },
          findOneAndReplace: async (q: { $or: Array<Record<string, unknown>> }, d: Record<string, unknown>) => {
            const cur = store.jobs[0] as { status: string; heartbeatAt: Date } | undefined;
            if (!cur) return null;
            const stale = cur.status !== 'running' || cur.heartbeatAt < (q.$or[1] as { heartbeatAt: { $lt: Date } }).heartbeatAt.$lt;
            if (!stale) return null;
            const before = store.jobs[0];
            store.jobs[0] = { _id: 'billing-reconcile', ...d };
            return before;
          },
          updateOne: async (_q: unknown, u: { $inc?: Record<string, number>; $set?: Record<string, unknown>; $push?: { failed: unknown } }) => {
            const cur = store.jobs[0] as Record<string, number> & { failed: unknown[] };
            if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) cur[k] = (cur[k] ?? 0) + v;
            if (u.$set) Object.assign(cur, u.$set);
            if (u.$push) cur.failed.push(u.$push.failed);
            return {};
          },
        }
      : { find: () => ({ toArray: async () => subs }) },
  } as never;
  return { mongo, store };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

describe('PlatformReconcileJobService — async single-flight sweep with live progress', () => {
  const billingFor = (docs: Array<Record<string, unknown>>) => ({
    getSubscription: async (id: string) => docs.find((d) => d._id === id) ?? null,
    applyReconciled: jest.fn().mockResolvedValue({ applied: true }),
  });
  const stripeOk = {
    retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'active', customer: 'cus_1', items: { data: [{ price: { id: 'price_pro' } }] } }),
    priceMap: { price_pro: 'professional' },
    intervalMap: { price_pro: 'month' },
  };
  const SUBS = [
    { _id: 'oA', stripeSubscriptionId: 'sub_1', lastStripeEventTs: null },
    { _id: 'oB', stripeSubscriptionId: 'sub_2', lastStripeEventTs: null },
  ];

  it('start() returns immediately and the job converges to completed with per-org progress', async () => {
    const { mongo, store } = fakeInfra(SUBS);
    const svc = new PlatformReconcileJobService(mongo, billingFor(SUBS) as never, stripeOk as never, { cancellationOutcome: jest.fn() } as never);
    const res = await svc.start(NOW);
    expect(res.started).toBe(true);
    expect(res.job.total).toBe(2);
    await flush();
    const job = store.jobs[0] as { status: string; processed: number; synced: number; failed: unknown[] };
    expect(job.status).toBe('completed');
    expect(job.processed).toBe(2);
    expect(job.synced).toBe(2);
    expect(job.failed).toEqual([]);
  });

  it('SINGLE-FLIGHT: a second start while one runs does NOT spawn another job', async () => {
    const { mongo, store } = fakeInfra(SUBS);
    const svc = new PlatformReconcileJobService(mongo, billingFor(SUBS) as never, stripeOk as never, { cancellationOutcome: jest.fn() } as never);
    await svc.start(NOW);
    (store.jobs[0] as { status: string }).status = 'running';
    (store.jobs[0] as { heartbeatAt: Date }).heartbeatAt = new Date(NOW.getTime() + 5_000); // fresh heartbeat
    const second = await svc.start(new Date(NOW.getTime() + 10_000));
    expect(second.started).toBe(false); // the live job keeps the slot
  });

  it('a STALE running job (dead process — old heartbeat) is taken over by a new start', async () => {
    const { mongo, store } = fakeInfra(SUBS);
    const svc = new PlatformReconcileJobService(mongo, billingFor(SUBS) as never, stripeOk as never, { cancellationOutcome: jest.fn() } as never);
    await svc.start(NOW);
    await flush();
    (store.jobs[0] as { status: string }).status = 'running';
    (store.jobs[0] as { heartbeatAt: Date }).heartbeatAt = new Date(NOW.getTime() - 120_000); // dead for 2m
    const second = await svc.start(new Date(NOW.getTime() + 180_000));
    expect(second.started).toBe(true); // takeover, not a deadlock
  });

  it('failures are COLLECTED per org (unknown price, stripe error) without aborting the sweep', async () => {
    const { mongo, store } = fakeInfra(SUBS);
    const stripe = {
      ...stripeOk,
      retrieveSubscription: jest.fn()
        .mockResolvedValueOnce({ id: 'sub_1', status: 'active', items: { data: [{ price: { id: 'price_unknown' } }] } })
        .mockRejectedValueOnce(new Error('stripe hiccup')),
    };
    const svc = new PlatformReconcileJobService(mongo, billingFor(SUBS) as never, stripe as never, { cancellationOutcome: jest.fn() } as never);
    await svc.start(NOW);
    await flush();
    const job = store.jobs[0] as { status: string; synced: number; failed: Array<{ reason: string }> };
    expect(job.status).toBe('completed');
    expect(job.synced).toBe(0);
    expect(job.failed.map((f) => f.reason).sort()).toEqual(['stripe hiccup', 'unknown-price']);
  });

  it('confirmed cancellation opens admissions only after its mirror update has committed', async () => {
    const { mongo } = fakeInfra(SUBS); const events: string[] = [];
    const billing = billingFor(SUBS);
    billing.applyReconciled.mockImplementation(async () => { events.push('mirror'); return { applied: true }; });
    const admissions = { cancellationOutcome: jest.fn(async () => { events.push('release'); }) };
    const stripe = { ...stripeOk, retrieveSubscription: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'canceled', items: { data: [{ price: { id: 'price_pro' } }] } }) };
    const svc = new PlatformReconcileJobService(mongo, billing as never, stripe as never, admissions as never);
    expect(await svc.reconcileOne('oA')).toBe('applied');
    expect(events).toEqual(['mirror', 'release']);
    expect(admissions.cancellationOutcome).toHaveBeenCalledWith('oA', 'sub_1', 'canceled');
    billing.applyReconciled.mockResolvedValue({ applied: false });
    admissions.cancellationOutcome.mockClear();
    expect(await svc.reconcileOne('oA')).toBe('cas-exhausted');
    expect(admissions.cancellationOutcome).not.toHaveBeenCalled();
  });

  it('currently active Stripe truth never releases an ambiguous cancellation fence', async () => {
    const { mongo } = fakeInfra(SUBS);
    const admissions = { cancellationOutcome: jest.fn() };
    const svc = new PlatformReconcileJobService(mongo, billingFor(SUBS) as never, stripeOk as never, admissions as never);
    expect(await svc.reconcileOne('oA')).toBe('applied');
    expect(admissions.cancellationOutcome).not.toHaveBeenCalled();
  });
});
