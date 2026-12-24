import { OwnershipRepo, REGISTRY_RETENTION_MS } from './ownership.repo';
import { FENCE_TRANSACTION_OPTIONS } from './ownership-fence';
import { azureRefFromId, normalizeClaim } from './ownership-record';
import type { MongoService } from '../../mongo/mongo.service';

const ID = '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/v';
const AZURE = azureRefFromId(ID)!;
const SESSION = { id: 'fake-session' };
const readAt = new Date('2026-10-27T10:00:00Z');

function claim(over: Record<string, unknown> = {}) {
  return normalizeClaim({ _id: ID, orgId: 'orgA', accountId: 'acc', azure: AZURE, state: 'confirmed', gen: 5, nonce: 'none', claimedAt: new Date(), receipts: [], ...over });
}

/** A fake registry that records every call; `result` scripts the registry write's outcome or error. */
function fake(result: { matched?: number; upserted?: number; error?: unknown; deleted?: number } = {}) {
  const calls: Array<{ method: string; coll: string; filter: unknown; update?: unknown; opts?: unknown }> = [];
  const txOpts: unknown[] = [];
  const mongo = {
    registryCollection: (coll: string) => ({
      updateOne: async (filter: unknown, update: unknown, opts: unknown) => {
        calls.push({ method: 'updateOne', coll, filter, update, opts });
        if (result.error) throw result.error;
        return { matchedCount: result.matched ?? 1, upsertedCount: result.upserted ?? 0 };
      },
      deleteMany: async (filter: unknown) => { calls.push({ method: 'deleteMany', coll, filter }); return { deletedCount: result.deleted ?? 0 }; },
    }),
    withTransaction: jest.fn(async (fn: (s: unknown) => Promise<unknown>, o?: unknown) => { txOpts.push(o); return fn(SESSION); }),
  };
  return { repo: new OwnershipRepo(mongo as unknown as MongoService), calls, txOpts };
}

describe('OwnershipRepo.fenceObservation — the worker\'s generation fence (design §13.7)', () => {
  const base = { orgId: 'orgA', accountId: 'acc', azure: AZURE, readAt };

  it('observed present: writes {_id, gen: G, orgId exists, state not op} → $set lastObservedAt on server time, then runs the protected write in the SAME session', async () => {
    const { repo, calls, txOpts } = fake({ matched: 1 });
    const order: string[] = [];
    const out = await repo.fenceObservation({ ...base, observed: claim() }, async (s) => { order.push(`protected:${(s as unknown as typeof SESSION).id}`); });
    expect(out).toBe('written');
    expect(order).toEqual(['protected:fake-session']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'updateOne', coll: 'vm_claims', opts: { session: SESSION } });
    expect(calls[0].filter).toMatchObject({ _id: ID, orgId: { $exists: true }, gen: 5, state: { $in: ['unclaimed', 'confirmed', 'released'] } });
    expect(calls[0].filter).toMatchObject({ $or: [{ state: { $ne: 'released' } }, { releasedAt: { $lte: readAt } }] });
    expect(calls[0].update).toEqual([{ $set: { lastObservedAt: '$$NOW' } }]);
    expect(txOpts).toEqual([FENCE_TRANSACTION_OPTIONS]);
  });

  it('the state list EXCLUDES op (and the legacy pending/adopting, which normalise to op)', async () => {
    const { repo, calls } = fake();
    await repo.fenceObservation({ ...base, observed: claim() }, async () => undefined);
    const states = (calls[0].filter as { state: { $in: string[] } }).state.$in;
    expect(states).not.toContain('op');
    expect(states).not.toContain('pending');
    expect(states).not.toContain('adopting');
  });

  it('a legacy confirmed document (no gen field) is matched on gen: {$exists: false}, not on gen: 0', async () => {
    const { repo, calls } = fake();
    const legacy = normalizeClaim({ _id: ID, orgId: 'orgA', accountId: 'acc', state: 'confirmed', nonce: 'n', claimedAt: new Date() });
    expect(legacy.legacy).toBe(true);
    await repo.fenceObservation({ ...base, observed: legacy }, async () => undefined);
    expect(calls[0].filter).toMatchObject({ gen: { $exists: false } });
  });

  it('matched nothing (generation moved, operation running, released after the read) → refused, and the protected write NEVER runs', async () => {
    const { repo } = fake({ matched: 0 });
    const protectedWrite = jest.fn();
    expect(await repo.fenceObservation({ ...base, observed: claim() }, protectedWrite)).toBe('refused');
    expect(protectedWrite).not.toHaveBeenCalled();
  });

  it('observed absent: an upsert pinned to "no orgId yet" that inserts an unclaimed generation-0 document on server time', async () => {
    const { repo, calls } = fake({ upserted: 1 });
    const protectedWrite = jest.fn(async () => undefined);
    expect(await repo.fenceObservation({ ...base, observed: null }, protectedWrite)).toBe('written');
    expect(protectedWrite).toHaveBeenCalledTimes(1);
    expect(calls[0].filter).toEqual({ _id: ID, orgId: { $exists: false } });
    expect(calls[0].opts).toEqual({ upsert: true, session: SESSION });
    const set = ((calls[0].update as Array<{ $set: Record<string, unknown> }>)[0]).$set;
    expect(set).toMatchObject({ orgId: { $literal: 'orgA' }, state: { $literal: 'unclaimed' }, gen: { $literal: 0 }, nonce: { $literal: 'none' }, claimedAt: '$$NOW', lastObservedAt: '$$NOW' });
    expect(normalizeClaim({ _id: ID, orgId: 'orgA', accountId: 'acc', azure: AZURE, state: 'unclaimed', gen: 0, nonce: 'none', claimedAt: new Date(), receipts: [] }).state).toBe('unclaimed'); // the shape we write reads back
  });

  it('observed absent but the upsert inserted nothing (a document with an orgId exists) → refused', async () => {
    const { repo } = fake({ upserted: 0, matched: 0 });
    expect(await repo.fenceObservation({ ...base, observed: null }, jest.fn())).toBe('refused');
  });

  it('a duplicate key (from the registry insert or the protected write) → raced, not an error', async () => {
    const { repo } = fake({ error: Object.assign(new Error('E11000 duplicate key'), { code: 11000 }) });
    expect(await repo.fenceObservation({ ...base, observed: null }, jest.fn())).toBe('raced');
  });

  it('any other error propagates', async () => {
    const { repo } = fake({ error: new Error('connection lost') });
    await expect(repo.fenceObservation({ ...base, observed: null }, jest.fn())).rejects.toThrow('connection lost');
  });

  it('a failing protected write propagates (the transaction aborts)', async () => {
    const { repo } = fake({ matched: 1 });
    await expect(repo.fenceObservation({ ...base, observed: claim() }, async () => { throw new Error('mirror insert failed'); })).rejects.toThrow('mirror insert failed');
  });
});

describe('OwnershipRepo.sweepStale — registry retention (design §13.3)', () => {
  it('deletes only this organization\'s released/unclaimed documents, never a listed id, older than 7 days on the server clock', async () => {
    const { repo, calls } = fake({ deleted: 3 });
    expect(await repo.sweepStale('orgA', [ID.toUpperCase(), ID])).toBe(3);
    expect(calls).toHaveLength(1);
    const f = calls[0].filter as { orgId: string; state: unknown; _id: { $nin: string[] }; $expr: { $lt: [unknown, unknown] } };
    expect(calls[0]).toMatchObject({ method: 'deleteMany', coll: 'vm_claims' });
    expect(f.orgId).toBe('orgA');
    expect(f.state).toEqual({ $in: ['released', 'unclaimed'] });
    expect(f._id.$nin).toEqual([ID]); // lower-cased and de-duplicated
    expect(f.$expr.$lt[1]).toEqual({ $subtract: ['$$NOW', REGISTRY_RETENTION_MS] });
    expect(REGISTRY_RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('a timestamp-less document is aged as "now" (never removed)', async () => {
    const { repo, calls } = fake();
    await repo.sweepStale('orgA', []);
    const age = JSON.stringify((calls[0].filter as { $expr: { $lt: unknown[] } }).$expr.$lt[0]);
    expect(age).toContain('"$$NOW"');
    expect(age).toContain('$releasedAt');
    expect(age).toContain('$lastObservedAt');
  });
});
