import { BillingService, type SubscriptionDoc } from './billing.service';

// Fake MongoService backing the two registry collections the resolver touches (orgs + subscriptions).
function fakeMongo(orgs: Array<{ _id: string; parentId: string | null }>, subs: SubscriptionDoc[]) {
  const store: Record<string, Record<string, unknown>[]> = { orgs, subscriptions: subs };
  store.stripe_events ??= [];
  store.checkout_reservations ??= [];
  // models the pieces of Mongo semantics the service RELIES on: unique-_id inserts, the $or freshness filter
  // on replaceOne (atomic conditional write), upsert-conflict → E11000, deleteOne, findOneAndReplace
  const matchesFreshness = (d: Record<string, unknown> | undefined, q: Record<string, unknown>): boolean => {
    const ts = (d?.lastStripeEventTs ?? null) as Date | null;
    // direct-equality CAS filter: { lastStripeEventTs: <Date|null> }
    if ('lastStripeEventTs' in q) {
      const want = q.lastStripeEventTs as Date | null;
      if (want === null) return ts === null;
      return ts !== null && ts.getTime() === want.getTime();
    }
    const or = q.$or as Array<Record<string, unknown>> | undefined;
    if (!or) return true;
    return or.some((cond) => {
      const c = cond.lastStripeEventTs as null | { $exists?: boolean; $lte?: Date; $lt?: Date };
      if (c === null) return ts === null;
      if (c && c.$exists === false) return ts === undefined;
      if (c && c.$lte !== undefined) return ts !== null && ts <= c.$lte;
      if (c && c.$lt !== undefined) return ts !== null && ts < c.$lt;
      return false;
    });
  };
  return {
    registryCollection: (name: string) => ({
      findOne: async (q: { _id: string }) => store[name].find((d) => (d as { _id: string })._id === q._id) ?? null,
      insertOne: async (doc: { _id: string }) => {
        if (store[name].some((d) => (d as { _id: string })._id === doc._id)) {
          throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); // mimic the unique-_id index
        }
        store[name].push(doc);
        return { insertedId: doc._id };
      },
      replaceOne: async (q: { _id: string } & Record<string, unknown>, doc: Record<string, unknown>, opts?: { upsert?: boolean }) => {
        const idx = store[name].findIndex((d) => (d as { _id: string })._id === q._id);
        if (idx >= 0) {
          if (!matchesFreshness(store[name][idx], q)) {
            if (opts?.upsert) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); // filter miss + upsert on an existing _id
            return { matchedCount: 0, upsertedCount: 0 };
          }
          store[name][idx] = doc;
          return { matchedCount: 1, upsertedCount: 0 };
        }
        if (!opts?.upsert) return { matchedCount: 0, upsertedCount: 0 };
        store[name].push(doc);
        return { matchedCount: 0, upsertedCount: 1 };
      },
      updateOne: async (q: { _id: string; token?: string }, u: { $set?: Record<string, unknown> }) => {
        const idx = store[name].findIndex((d) => {
          const rec = d as { _id: string; token?: string };
          return rec._id === q._id && (q.token === undefined || rec.token === q.token); // holder-only semantics (codex)
        });
        if (idx >= 0 && u.$set) Object.assign(store[name][idx], u.$set);
        return { matchedCount: idx >= 0 ? 1 : 0 };
      },
      deleteOne: async (q: { _id: string; token?: string }) => {
        const idx = store[name].findIndex((d) => {
          const rec = d as { _id: string; token?: string };
          return rec._id === q._id && (q.token === undefined || rec.token === q.token);
        });
        if (idx >= 0) store[name].splice(idx, 1);
        return { deletedCount: idx >= 0 ? 1 : 0 };
      },
      findOneAndUpdate: async (q: { _id: string }, u: { $set?: Record<string, unknown> }) => {
        const idx = store[name].findIndex((d) => (d as { _id: string })._id === q._id);
        if (idx < 0) return null;
        const before = { ...store[name][idx] };
        if (u.$set) Object.assign(store[name][idx], u.$set);
        return before; // Mongo default returnDocument: 'before'
      },
      findOneAndReplace: async (q: { _id: string; reservedAt?: { $lt: Date } }, doc: Record<string, unknown>) => {
        const idx = store[name].findIndex((d) => {
          const rec = d as { _id: string; reservedAt?: Date };
          if (rec._id !== q._id) return false;
          if (q.reservedAt?.$lt && !(rec.reservedAt && rec.reservedAt < q.reservedAt.$lt)) return false;
          return true;
        });
        if (idx < 0) return null;
        const before = store[name][idx];
        store[name][idx] = { _id: q._id, ...doc };
        return before; // Mongo's default returnDocument: 'before'
      },
    }),
    _store: store,
  } as never;
}
const NOW = new Date('2026-06-25T12:00:00Z');
const sub = (over: Partial<SubscriptionDoc>): SubscriptionDoc => ({ _id: 'root', planTier: 'professional', status: 'active', updatedAt: NOW, ...over });

describe('BillingService — root-resolved effective access', () => {
  it('resolves a CHILD org\'s access from the ROOT\'s subscription (subtree-aggregated)', async () => {
    const mongo = fakeMongo([{ _id: 'root', parentId: null }, { _id: 'child', parentId: 'root' }, { _id: 'gc', parentId: 'child' }], [sub({ _id: 'root', planTier: 'professional' })]);
    const svc = new BillingService(mongo);
    expect(await svc.billingRootId('gc')).toBe('root'); // walks gc → child → root
    expect(await svc.resolveAccess('gc', NOW)).toMatchObject({ entitlement: { maxServers: 10 }, canGrow: true });
  });

  it('a root org with NO subscription → Free', async () => {
    const svc = new BillingService(fakeMongo([{ _id: 'solo', parentId: null }], []));
    expect(await svc.resolveAccess('solo', NOW)).toMatchObject({ entitlement: { maxServers: 1, maxUsers: 2 }, reason: 'free-no-subscription' });
  });

  it('applies a past_due root subscription to the whole subtree (read-only past grace)', async () => {
    const mongo = fakeMongo([{ _id: 'root', parentId: null }, { _id: 'child', parentId: 'root' }], [sub({ status: 'past_due', currentPeriodEnd: new Date('2026-06-01T12:00:00Z') })]);
    const svc = new BillingService(mongo);
    expect(await svc.resolveAccess('child', NOW)).toMatchObject({ canGrow: false, reason: 'past_due-readonly' });
  });

  it('throws on a missing org (never silently grants/denies)', async () => {
    const svc = new BillingService(fakeMongo([], []));
    await expect(svc.resolveAccess('ghost', NOW)).rejects.toThrow(/org not found/);
  });

  it('applyStripeSubscription upserts by rootOrgId (the webhook writer)', async () => {
    const mongo = fakeMongo([{ _id: 'root', parentId: null }], []);
    const svc = new BillingService(mongo);
    const r = await svc.applyStripeSubscription('root', { planTier: 'standard', status: 'active', stripeCustomerId: 'cus_x' }, 'evt_1', new Date('2026-06-25T10:00:00Z'), NOW);
    expect(r.applied).toBe(true);
    expect(await svc.resolveAccess('root', NOW)).toMatchObject({ entitlement: { maxServers: 5 } });
  });

  it('SKIPS an out-of-order (stale) Stripe event — a late past_due never overwrites a newer active (codex)', async () => {
    const mongo = fakeMongo([{ _id: 'root', parentId: null }], []);
    const svc = new BillingService(mongo);
    await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'active' }, 'evt_new', new Date('2026-06-25T10:00:00Z'), NOW);
    const stale = await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'canceled', currentPeriodEnd: new Date('2026-06-01') }, 'evt_old', new Date('2026-06-25T09:00:00Z'), NOW);
    expect(stale).toMatchObject({ applied: false, reason: 'stale-event' });
    expect(await svc.resolveAccess('root', NOW)).toMatchObject({ entitlement: { maxServers: 10 }, reason: 'active' });
  });

  it('DEDUPES on event id — the SAME event applied twice is a no-op the second time (codex)', async () => {
    const mongo = fakeMongo([{ _id: 'root', parentId: null }], []);
    const svc = new BillingService(mongo);
    expect(await svc.applyStripeSubscription('root', { planTier: 'standard', status: 'active' }, 'evt_dup', new Date('2026-06-25T10:00:00Z'), NOW)).toMatchObject({ applied: true });
    expect(await svc.applyStripeSubscription('root', { planTier: 'enterprise', status: 'active' }, 'evt_dup', new Date('2026-06-25T10:00:01Z'), NOW)).toMatchObject({ applied: false, reason: 'duplicate-event' });
    expect(await svc.resolveAccess('root', NOW)).toMatchObject({ entitlement: { maxServers: 5 } }); // still standard
  });

  it('REJECTS an event for an unknown or non-root org (no orphan subscription — codex)', async () => {
    const svc = new BillingService(fakeMongo([{ _id: 'root', parentId: null }, { _id: 'child', parentId: 'root' }], []));
    expect(await svc.applyStripeSubscription('ghost', { planTier: 'standard', status: 'active' }, 'e1', NOW, NOW)).toMatchObject({ applied: false, reason: 'unknown-org' });
    expect(await svc.applyStripeSubscription('child', { planTier: 'standard', status: 'active' }, 'e2', NOW, NOW)).toMatchObject({ applied: false, reason: 'not-a-root-org' });
  });

  it('replaceOne fully normalizes — a later event clears a previously-set field (no stale retention)', async () => {
    const mongo = fakeMongo([{ _id: 'root', parentId: null }], []);
    const svc = new BillingService(mongo);
    await svc.applyStripeSubscription('root', { planTier: 'standard', status: 'past_due', currentPeriodEnd: new Date('2026-06-01') }, 'evt_a', new Date('2026-06-25T10:00:00Z'), NOW);
    await svc.applyStripeSubscription('root', { planTier: 'standard', status: 'active' }, 'evt_b', new Date('2026-06-25T11:00:00Z'), NOW);
    expect(await svc.getSubscription('root')).toMatchObject({ status: 'active', currentPeriodEnd: null });
  });
});

import { resolvePendingDowngrade } from './billing.service';

describe('resolvePendingDowngrade — the §4b scheduled-downgrade marker stays truthful across events', () => {
  const upd = (over: Record<string, unknown>) => ({ planTier: 'professional', status: 'active', ...over }) as never;

  it('cancel_at_period_end=true marks a pending FREE downgrade (overrides a paid marker)', () => {
    expect(resolvePendingDowngrade(null, upd({ cancelAtPeriodEnd: true }))).toBe('free');
    expect(resolvePendingDowngrade('standard', upd({ cancelAtPeriodEnd: true }))).toBe('free');
  });

  it('cancel_at_period_end=false clears a FREE marker (un-cancel) but preserves a PAID schedule marker', () => {
    expect(resolvePendingDowngrade('free', upd({ cancelAtPeriodEnd: false }))).toBeNull();
    expect(resolvePendingDowngrade('standard', upd({ cancelAtPeriodEnd: false }))).toBe('standard');
  });

  it('an event with no cancel signal preserves whatever marker exists', () => {
    expect(resolvePendingDowngrade('standard', upd({ cancelAtPeriodEnd: null }))).toBe('standard');
    expect(resolvePendingDowngrade(null, upd({ cancelAtPeriodEnd: null }))).toBeNull();
  });

  it('clears the marker when the scheduled phase APPLIES (planTier lands on the pending tier)', () => {
    expect(resolvePendingDowngrade('standard', upd({ planTier: 'standard', cancelAtPeriodEnd: false }))).toBeNull();
  });

  it('clears the marker on terminal statuses (canceled/incomplete — nothing left to downgrade)', () => {
    expect(resolvePendingDowngrade('standard', upd({ status: 'canceled' }))).toBeNull();
    expect(resolvePendingDowngrade('free', upd({ status: 'incomplete' }))).toBeNull();
  });

  it('an explicit update value wins over the stored marker', () => {
    expect(resolvePendingDowngrade('standard', upd({ pendingDowngradeTier: null }))).toBeNull();
    expect(resolvePendingDowngrade(null, upd({ pendingDowngradeTier: 'standard' }))).toBe('standard');
  });
});

describe('BillingService — codex R1 hardening (same-second events + checkout reservation)', () => {
  const org = [{ _id: 'root', parentId: null }];

  it('an EQUAL-second DISTINCT event APPLIES (arrival order wins) — `<=` used to drop the real upgrade event', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    const ts = new Date('2026-07-19T14:42:34.000Z');
    await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'active' }, 'evt_a', ts, NOW);
    const r = await svc.applyStripeSubscription('root', { planTier: 'enterprise', status: 'active' }, 'evt_b', ts, NOW);
    expect(r).toEqual({ applied: true, equalTs: true }); // the ambiguity is flagged atomically in the write
    expect((mongo as never as { _store: { subscriptions: Array<{ needsReconcile?: boolean }> } })._store.subscriptions[0].needsReconcile).toBe(true);
    expect((mongo as never as { _store: { subscriptions: Array<{ planTier: string }> } })._store.subscriptions[0].planTier).toBe('enterprise');
  });

  it('a STRICTLY older event is still skipped', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'active' }, 'evt_a', new Date('2026-07-19T14:42:34Z'), NOW);
    const r = await svc.applyStripeSubscription('root', { planTier: 'standard', status: 'active' }, 'evt_b', new Date('2026-07-19T14:42:33Z'), NOW);
    expect(r).toEqual({ applied: false, reason: 'stale-event', equalTs: false });
  });

  it('reserveCheckout: a retry ALWAYS takes over and reports the superseded session for neutralization (abandoned checkouts never lock the org)', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    const t0 = new Date('2026-07-19T15:00:00Z');
    const first = await svc.reserveCheckout('root', t0);
    await svc.attachCheckoutSession('root', first.token, 'cs_abandoned');
    const second = await svc.reserveCheckout('root', new Date(t0.getTime() + 5_000)); // seconds later, not 10 minutes
    expect(second.token).not.toBe(first.token);
    expect(second.supersededSessionId).toBe('cs_abandoned'); // the caller must neutralize this at Stripe
  });

  it('a successfully applied subscription event clears the checkout reservation', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    await svc.reserveCheckout('root', NOW);
    await svc.applyStripeSubscription('root', { planTier: 'standard', status: 'active' }, 'evt_1', new Date('2026-07-19T14:00:00Z'), NOW);
    await new Promise((r) => setImmediate(r)); // the clear is fire-and-forget
    expect((mongo as never as { _store: { checkout_reservations: unknown[] } })._store.checkout_reservations).toHaveLength(0);
  });
});

describe('endedAt hygiene — a NEW subscription never inherits the old one\'s end instant (codex)', () => {
  const org = [{ _id: 'root', parentId: null }];

  it('re-subscribing (new stripeSubscriptionId) clears the stale endedAt', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'canceled', stripeSubscriptionId: 'sub_old', endedAt: new Date('2026-07-01') }, 'e1', new Date('2026-07-01'), NOW);
    await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'active', stripeSubscriptionId: 'sub_new' }, 'e2', new Date('2026-07-02'), NOW);
    const doc = (mongo as never as { _store: { subscriptions: Array<{ endedAt: Date | null }> } })._store.subscriptions[0];
    expect(doc.endedAt).toBeNull(); // the new subscription starts clean
  });

  it('the SAME subscription keeps its endedAt across events that lack the field', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'canceled', stripeSubscriptionId: 'sub_1', endedAt: new Date('2026-07-01') }, 'e1', new Date('2026-07-01'), NOW);
    await svc.applyStripeSubscription('root', { planTier: 'professional', status: 'canceled', stripeSubscriptionId: 'sub_1' }, 'e2', new Date('2026-07-02'), NOW);
    const doc = (mongo as never as { _store: { subscriptions: Array<{ endedAt: Date | null }> } })._store.subscriptions[0];
    expect(doc.endedAt).toEqual(new Date('2026-07-01'));
  });
});


describe('checkout intent — the durable pointer for the created-but-unattached crash window (codex R4)', () => {
  const org = [{ _id: 'root', parentId: null }];

  it('a takeover after intent-recorded-but-no-attach hands back the INTENT for idempotent replay', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    const a = await svc.reserveCheckout('root', new Date('2026-07-19T15:00:00Z'));
    await svc.recordCheckoutIntent('root', a.token, { tier: 'professional', interval: 'month', key: `cs-${a.token}` });
    // CRASH here (no attach) → the next attempt must be able to recover the orphan session
    const b = await svc.reserveCheckout('root', new Date('2026-07-19T15:00:05Z'));
    expect(b.supersededSessionId).toBeNull();
    expect(b.supersededIntent).toEqual({ tier: 'professional', interval: 'month', key: `cs-${a.token}` });
  });

  it('an ATTACHED session beats the intent (the strongest pointer wins)', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    const a = await svc.reserveCheckout('root', new Date('2026-07-19T15:00:00Z'));
    await svc.recordCheckoutIntent('root', a.token, { tier: 'standard', interval: 'month', key: `cs-${a.token}` });
    await svc.attachCheckoutSession('root', a.token, 'cs_live');
    const b = await svc.reserveCheckout('root', new Date('2026-07-19T15:00:05Z'));
    expect(b.supersededSessionId).toBe('cs_live');
    expect(b.supersededIntent).toBeNull();
  });

  it('holder-only: a NON-holder token cannot attach or record intent', async () => {
    const mongo = fakeMongo(org, []);
    const svc = new BillingService(mongo as never);
    await svc.reserveCheckout('root', new Date('2026-07-19T15:00:00Z'));
    expect(await svc.attachCheckoutSession('root', 'not-the-holder', 'cs_x')).toBe(false);
    expect(await svc.recordCheckoutIntent('root', 'not-the-holder', { tier: 'standard', interval: 'month', key: 'k' })).toBe(false);
  });
});

describe('recordBillingInterval — writes the period as ONE fact, never half of it', () => {
  /**
   * ROUND-2 REGRESSION, reproduced by the reviewer and fixed here. The first version set `billingInterval` alone,
   * leaving `year` beside a MONTHLY `currentPeriodEnd`. The refund window is measured as end-minus-one-interval
   * where Stripe gave us no start, so that pair derived a start a YEAR before an end a month away: 340 days
   * "elapsed", and a customer well inside their window was refused. Writing half a coupled fact produced a state
   * that cannot exist at Stripe — worse than the staleness it was fixing.
   */
  it('sets the interval, marks the record incomplete, and LEAVES the period dates alone', async () => {
    /**
     * THE SECOND VERSION OF THIS TEST, and the first one is why it is worth writing down. That version asserted the
     * dates were CLEARED, which was my repair for the mixed-interval regression — and a §1.4 consumer sweep showed
     * it was worse than the bug. `subscription-state.ts` reads a missing period end as "no grace window" for a
     * `past_due` subscription; the likeliest trigger is the upgrade's own proration invoice failing, so a customer
     * would have been put read-only instead of given their grace days. The staleness belongs to ONE reader and is
     * handled there.
     */
    const end = new Date('2026-10-20T00:00:00Z');
    const start = new Date('2026-09-20T00:00:00Z');
    const mongo = fakeMongo(
      [{ _id: 'root', parentId: null }],
      [sub({ _id: 'root', billingInterval: 'month', currentPeriodEnd: end, currentPeriodStart: start, needsReconcile: false } as Partial<SubscriptionDoc>)],
    );
    await new BillingService(mongo).recordBillingInterval('root', 'year', NOW);
    const row = (mongo as unknown as { _store: Record<string, Array<Record<string, unknown>>> })._store.subscriptions[0];
    expect(row.billingInterval).toBe('year');
    expect(row.needsReconcile).toBe(true);       // the marker is what the refund window reads
    expect(row.currentPeriodEnd).toEqual(end);   // entitlement, grace and the renewal date still need these
    expect(row.currentPeriodStart).toEqual(start);
  });

  it('does NOT advance lastStripeEventTs — that stamp belongs to real Stripe events', async () => {
    const stamp = new Date('2026-06-01T00:00:00Z');
    const mongo = fakeMongo(
      [{ _id: 'root', parentId: null }],
      [sub({ _id: 'root', billingInterval: 'month', lastStripeEventTs: stamp } as Partial<SubscriptionDoc>)],
    );
    await new BillingService(mongo).recordBillingInterval('root', 'year', NOW);
    const row = (mongo as unknown as { _store: Record<string, Array<Record<string, unknown>>> })._store.subscriptions[0];
    expect(row.lastStripeEventTs).toEqual(stamp); // moving it would suppress the event we are waiting for
  });
});
