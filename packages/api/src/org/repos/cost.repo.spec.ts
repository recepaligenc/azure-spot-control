/**
 * THE SETTLEMENT VERDICT AND ITS REASON ARE ONE STATE — proved on the two writes that can break that.
 *
 * A reviewer showed the first version was racy in a way the enum alone could not fix. The verdict is written
 * atomically with the finalized row, but `markMonthIncomplete` updated EVERY rollup of the month — so when one
 * replica inserted a settled finalized row while another was stamping a failure, the failure landed on top of the
 * success. And because a later pass sees `finalized: true` and returns "already", nothing ever healed it: the
 * month stayed permanently marked unsettled although it had settled.
 *
 * The mirror defect was in the clear: it removed only the reason, leaving `settlement: 'unsettled'` standing alone
 * — an orphaned verdict, which is the exact state pairing them was supposed to make impossible.
 */
import { MongoCostRepo } from './cost.repo';
import type { OrgContext } from '../org.service';

/**
 * A store that APPLIES the updates, not just records them.
 *
 * The filter-only fake below caught the two single-operation defects and was blind to the one that mattered most:
 * `finalizeMonth` inserts a settled row and then calls `clearMonthIncomplete`, and asserting each operation ALONE
 * left their composition untested — so a clear that erased the verdict it had just written passed both suites.
 */
function applyingStore(docs: Array<Record<string, unknown>>) {
  const matches = (d: Record<string, unknown>, f: Record<string, unknown>) =>
    Object.entries(f).every(([k, v]) => {
      if (v && typeof v === 'object' && '$ne' in (v as Record<string, unknown>)) return d[k] !== (v as { $ne: unknown }).$ne;
      return d[k] === v;
    });
  const orgStore = { for: () => ({ collection: () => ({
    createIndex: async () => undefined,
    findOne: async (q: Record<string, unknown>) => docs.find((d) => matches(d, q)) ?? null,
    updateOne: async () => ({ modifiedCount: 1 }), // the month verdict — asserted in its own suite, not here
    insertOne: async (doc: Record<string, unknown>) => { docs.push(doc); return { insertedId: doc._id }; },
    updateMany: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      for (const d of docs.filter((x) => matches(x, filter))) {
        for (const [k, v] of Object.entries((update.$set ?? {}) as Record<string, unknown>)) d[k] = v;
        for (const k of Object.keys((update.$unset ?? {}) as Record<string, unknown>)) delete d[k];
      }
      return { modifiedCount: 1 };
    },
  }) }) };
  return orgStore;
}

/** Records the FILTER and the UPDATE of each `updateMany`, which is where both defects lived. */
function fakeStore() {
  const calls: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
  // The repo reaches its collection through `orgStore.for(orgId).collection(name)`, so the fake mirrors THAT —
  // and the writes are wrapped in a best-effort try/catch, which would swallow a harness mismatch and leave this
  // suite silently proving nothing.
  const orgStore = { for: () => ({ collection: () => ({
    createIndex: async () => undefined,
    findOne: async () => null, // no settled row for the month → the stamp proceeds and its filter is recorded
    // `markMonthIncomplete` writes the MONTH verdict first (2026-08-30); this fake records only the row update.
    updateOne: async () => ({ modifiedCount: 1 }),
    updateMany: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      calls.push({ filter, update });
      return { modifiedCount: 1 };
    },
  }) }) };
  return { calls, orgStore };
}

const ctx = { orgId: 'o1' } as OrgContext;

describe('markMonthIncomplete — a settled row is never overwritten with a failure', () => {
  it('EXCLUDES rows that already settled, and finalized rows', async () => {
    const { calls, orgStore } = fakeStore();
    await new MongoCostRepo(orgStore as never).markMonthIncomplete(ctx, '2026-07', 'currency-mismatch');
    expect(calls).toHaveLength(1);
    // The two exclusions ARE the fix: without them a concurrent success is clobbered and never healed.
    expect(calls[0].filter).toMatchObject({ settlement: { $ne: 'settled' }, finalized: { $ne: true } });
  });

  it('sets the verdict and the reason in ONE update, so neither can exist without the other', async () => {
    const { calls, orgStore } = fakeStore();
    await new MongoCostRepo(orgStore as never).markMonthIncomplete(ctx, '2026-07', 'forbidden');
    const set = calls[0].update.$set as Record<string, unknown>;
    expect(set).toMatchObject({ settlement: 'unsettled', incompleteReason: 'forbidden' });
  });
});

describe('clearMonthIncomplete — the verdict leaves with its reason', () => {
  it('unsets the settlement TOO, never just the reason', async () => {
    // Clearing only the reason left an orphaned `unsettled` verdict — a row asserting a failure it could no longer
    // name. With neither present the row reads `unknown`, which is the honest answer for a withdrawn failure that
    // was never re-settled.
    const { calls, orgStore } = fakeStore();
    await new MongoCostRepo(orgStore as never).clearMonthIncomplete(ctx, '2026-07');
    const unset = calls[0].update.$unset as Record<string, unknown>;
    expect(Object.keys(unset).sort()).toEqual(['incompleteAt', 'incompleteReason', 'settlement']);
  });
});

describe('the two operations COMPOSED — the case each one alone could not show', () => {
  /**
   * THE REGRESSION THIS LOCKS OUT, which I introduced in the same change that added the verdict. `finalizeMonth`
   * inserts the finalized row as `settled` and `finalizeOrg` then calls `clearMonthIncomplete`; that cleared every
   * account row of the month, INCLUDING the one just written, so every SUCCESSFUL month read back as `unknown`.
   *
   * Both single-operation suites stayed green through it: one asserted the `$unset` shape, the other used a mocked
   * repo that never applied it. Only running them in sequence over one store shows it.
   */
  it('a clear after a successful finalize leaves the settled verdict intact', async () => {
    const docs: Array<Record<string, unknown>> = [
      { _id: 'stale', monthKey: '2026-07', scope: 'account', azureId: null, settlement: 'unsettled', incompleteReason: 'forbidden' },
      { _id: 'final', monthKey: '2026-07', scope: 'account', azureId: null, settlement: 'settled', finalized: true },
    ];
    await new MongoCostRepo(applyingStore(docs) as never).clearMonthIncomplete(ctx, '2026-07');
    expect(docs.find((d) => d._id === 'final')).toMatchObject({ settlement: 'settled' });
    // …and the stale failure on the OTHER rollup is what the clear is actually for.
    expect(docs.find((d) => d._id === 'stale')).not.toHaveProperty('settlement');
    expect(docs.find((d) => d._id === 'stale')).not.toHaveProperty('incompleteReason');
  });

  it('a late failure stamp cannot overwrite the settled row either', async () => {
    const docs: Array<Record<string, unknown>> = [
      { _id: 'final', monthKey: '2026-07', scope: 'account', azureId: null, settlement: 'settled', finalized: true },
    ];
    await new MongoCostRepo(applyingStore(docs) as never).markMonthIncomplete(ctx, '2026-07', 'currency-mismatch');
    expect(docs[0]).toMatchObject({ settlement: 'settled' });
    expect(docs[0]).not.toHaveProperty('incompleteReason');
  });
});

describe('a month that already settled takes no failure stamp at all (review SETTLE-01, 2026-08-30)', () => {
  /**
   * The per-row exclusion protects the settled ROW; a delayed stamp from another replica could still mark the
   * month's OTHER rollups unsettled after a success, leaving storage holding both verdicts. No consumer reads
   * them — finalized rows win selection — so this is residue rather than a wrong answer, and the month-level check
   * narrows the window that creates it. Read-then-write is not atomic, and the header says so.
   */
  it('skips entirely when the month has a finalized row', async () => {
    const docs: Array<Record<string, unknown>> = [
      { _id: 'final', monthKey: '2026-07', scope: 'account', azureId: null, finalized: true, settlement: 'settled' },
      { _id: 'other', monthKey: '2026-07', scope: 'account', azureId: null },
    ];
    await new MongoCostRepo(applyingStore(docs) as never).markMonthIncomplete(ctx, '2026-07', 'forbidden');
    // Neither row is touched — not just the finalized one.
    expect(docs.find((d) => d._id === 'other')).not.toHaveProperty('settlement');
  });

  it('still stamps a month with NO finalized row — the guard must not disable the feature', async () => {
    const docs: Array<Record<string, unknown>> = [
      { _id: 'other', monthKey: '2026-07', scope: 'account', azureId: null },
    ];
    await new MongoCostRepo(applyingStore(docs) as never).markMonthIncomplete(ctx, '2026-07', 'forbidden');
    expect(docs[0]).toMatchObject({ settlement: 'unsettled', incompleteReason: 'forbidden' });
  });
});

describe('the MONTH settles once, and `settled` is terminal IN THE DATABASE (2026-08-30)', () => {
  /**
   * The per-row verdict was correct per row and still lost the month. `markMonthIncomplete` had to READ whether the
   * month had finalized and then WRITE, so a stamp that began before the settled row landed could still mark the
   * month's other rollups — a residue no consumer read, because finalized rows win selection, which is exactly why
   * it was worth closing properly rather than patching the read.
   *
   * One document per month removes the read: BOTH transitions are a single conditional update, so the database
   * decides the race rather than the interval between our two calls.
   */
  const ops = () => {
    const calls: Array<{ filter: Record<string, unknown>; update: Record<string, unknown>; opts?: unknown }> = [];
    const orgStore = { for: () => ({ collection: () => ({
      createIndex: async () => undefined,
      updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>, opts?: unknown) => {
        calls.push({ filter, update, opts });
        return { modifiedCount: 1 };
      },
      updateMany: async () => ({ modifiedCount: 0 }),
      findOne: async () => null,
    }) }) };
    return { calls, orgStore };
  };

  it('settling writes ONE document for the month and clears any reason', async () => {
    const { calls, orgStore } = ops();
    await new MongoCostRepo(orgStore as never).settleMonth(ctx, '2026-07');
    expect(calls[0].filter).toEqual({ _id: 'settlement:2026-07' });
    expect(calls[0].update.$set).toMatchObject({ state: 'settled', monthKey: '2026-07' });
    expect(calls[0].update.$unset).toHaveProperty('reason'); // a stale reason must not outlive the failure
  });

  it('the unsettled write EXCLUDES a settled month IN ITS FILTER — no read, so no window to race', async () => {
    const { calls, orgStore } = ops();
    await new MongoCostRepo(orgStore as never).markMonthUnsettled(ctx, '2026-07', 'forbidden');
    // The `$ne` in the FILTER is the whole fix: with `upsert`, an already-settled month misses and collides on
    // `_id`, and that collision IS the refusal.
    expect(calls[0].filter).toEqual({ _id: 'settlement:2026-07', state: { $ne: 'settled' } });
    expect(calls[0].opts).toMatchObject({ upsert: true });
    expect(calls[0].update.$set).toMatchObject({ state: 'unsettled', reason: 'forbidden' });
  });

  it('a duplicate-key collision is the intended refusal, not a fault — it must not throw', async () => {
    const orgStore = { for: () => ({ collection: () => ({
      createIndex: async () => undefined,
      updateOne: async () => { throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); },
      updateMany: async () => ({ modifiedCount: 0 }),
      findOne: async () => null,
    }) }) };
    await expect(new MongoCostRepo(orgStore as never).markMonthUnsettled(ctx, '2026-07', 'forbidden')).resolves.toBeUndefined();
  });

  it('reading settlements returns only months that HAVE one — absence is not a verdict', async () => {
    const orgStore = { for: () => ({ collection: () => ({
      createIndex: async () => undefined,
      find: () => ({ toArray: async () => [{ monthKey: '2026-07', state: 'unsettled', reason: 'currency-mismatch' }] }),
    }) }) };
    const got = await new MongoCostRepo(orgStore as never).settlementsFor(ctx, ['2026-06', '2026-07']);
    expect(got.status).toBe('read');
    if (got.status !== 'read') throw new Error('unreachable');
    expect(got.months.get('2026-07')).toEqual({ state: 'unsettled', reason: 'currency-mismatch' });
    expect(got.months.has('2026-06')).toBe(false); // a CONFIRMED absence — the caller may use the legacy row
  });

  it('an unreadable store is UNAVAILABLE — distinguishable from a confirmed absence, which is the point', async () => {
    const orgStore = { for: () => ({ collection: () => ({
      createIndex: async () => undefined,
      find: () => { throw new Error('down'); },
    }) }) };
    // Returning an empty map for BOTH let the caller fall back to a stale row when it should have said "unknown".
    await expect(new MongoCostRepo(orgStore as never).settlementsFor(ctx, ['2026-07']))
      .resolves.toEqual({ status: 'unavailable' });
  });
});

describe('the three ways a settlement could still go silently wrong (review 2026-08-30)', () => {
  const failing = (err: unknown) => ({ for: () => ({ collection: () => ({
    createIndex: async () => undefined,
    updateOne: async () => { throw err; },
    updateMany: async () => ({ modifiedCount: 0 }),
    findOne: async () => null,
  }) }) });

  it('settleMonth THROWS rather than swallowing — a lost verdict is not a small loss', async () => {
    /**
     * If this write is dropped, an earlier `unsettled` document keeps standing, history lets it override the
     * settled row, and the next pass SKIPS the month because a finalized row now exists. The month would then read
     * `incomplete` permanently, from one silently discarded write.
     */
    await expect(new MongoCostRepo(failing(new Error('network')) as never).settleMonth(ctx, '2026-07'))
      .rejects.toThrow(/network/);
  });

  it('markMonthUnsettled swallows ONLY the duplicate-key collision — that is the guard, not a blanket catch', async () => {
    const collision = Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    await expect(new MongoCostRepo(failing(collision) as never).markMonthUnsettled(ctx, '2026-07', 'forbidden'))
      .resolves.toBeUndefined();
  });

  it.each([
    ['a network failure', new Error('ECONNRESET')],
    ['an authorization failure', Object.assign(new Error('not authorized'), { code: 13 })],
    ['a validation failure', Object.assign(new Error('document failed validation'), { code: 121 })],
  ])('…and RETHROWS %s — the first version hid all of these behind a guard meant for one benign race', async (_l, err) => {
    await expect(new MongoCostRepo(failing(err) as never).markMonthUnsettled(ctx, '2026-07', 'forbidden'))
      .rejects.toThrow();
  });
});
