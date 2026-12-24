import {
  FENCE_TRANSACTION_OPTIONS, NO_UNRESOLVED_WRITE, OperationLostError, UnresolvedWriteError, fencedStep, renewLease, withStepBump,
  type FenceKey, type FenceMongo,
} from './ownership-fence';

const KEY: FenceKey = { id: '/subscriptions/s/resourcegroups/r/providers/microsoft.compute/virtualmachines/v', orgId: 'orgA', opId: 'op-1', attempt: 'att-1', step: 4 };
const SESSION = { id: 'fake-session' };

/** A fake registry: records every call in order; `matched`/`deleted` script the outcome of the registry write. */
function fake(script: { matched?: number; deleted?: number; intact?: boolean } = {}) {
  const calls: Array<{ method: string; coll: string; filter?: unknown; update?: unknown; opts?: unknown }> = [];
  const txOpts: unknown[] = [];
  const mongo = {
    registryCollection: (coll: string) => ({
      updateOne: async (filter: unknown, update: unknown, opts: unknown) => { calls.push({ method: 'updateOne', coll, filter, update, opts }); return { matchedCount: script.matched ?? 1 }; },
      deleteOne: async (filter: unknown, opts: unknown) => { calls.push({ method: 'deleteOne', coll, filter, opts }); return { deletedCount: script.deleted ?? 1 }; },
      findOne: async (filter: unknown, opts: unknown) => { calls.push({ method: 'findOne', coll, filter, opts }); return script.intact ? { _id: KEY.id } : null; },
    }),
    // the real withTransaction retries a callback on a transient error; here it just runs once and propagates
    withTransaction: jest.fn(async (fn: (s: unknown) => Promise<unknown>, o?: unknown) => { txOpts.push(o); return fn(SESSION); }),
  };
  return { mongo: mongo as unknown as FenceMongo & { withTransaction: jest.Mock }, calls, txOpts };
}

describe('fencedStep — a step', () => {
  it('writes the registry document under the five-key fence and bumps op.step to S+1, with the protected write in the SAME session, registry first', async () => {
    const { mongo, calls, txOpts } = fake();
    const order: string[] = [];
    const out = await fencedStep(mongo, KEY, { kind: 'step', update: { $set: { 'op.phase': 'claim-issued' } } }, async (s) => {
      order.push(`protected:${(s as unknown as typeof SESSION).id}`);
      return 'ok';
    });
    expect(out).toEqual({ result: 'ok', step: 5 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'updateOne', coll: 'vm_claims' });
    expect(calls[0].filter).toEqual({ _id: KEY.id, orgId: 'orgA', 'op.id': 'op-1', 'op.attempt': 'att-1', 'op.step': 4 });
    expect(calls[0].update).toEqual({ $set: { 'op.phase': 'claim-issued', 'op.step': 5 } });
    expect(calls[0].opts).toEqual({ session: SESSION });
    expect(order).toEqual(['protected:fake-session']);
    expect(txOpts).toEqual([FENCE_TRANSACTION_OPTIONS]);
  });
  it('uses snapshot read concern and majority write concern (OP-25)', () => {
    expect(FENCE_TRANSACTION_OPTIONS).toEqual({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  });
  it('the filter carries orgId literally and never the unresolved-write guard on a plain step', async () => {
    const { mongo, calls } = fake();
    await fencedStep(mongo, KEY, { kind: 'step', update: { $set: { 'op.phase': 'verified' } } });
    expect(Object.keys(calls[0].filter as object)).toContain('orgId');
    expect(calls[0].filter).not.toHaveProperty('op.writes');
  });
  it('matched nothing → OperationLostError, and the protected write NEVER runs', async () => {
    const { mongo, calls } = fake({ matched: 0 });
    const protectedWrite = jest.fn();
    await expect(fencedStep(mongo, KEY, { kind: 'step', update: { $set: { 'op.phase': 'verified' } } }, protectedWrite)).rejects.toBeInstanceOf(OperationLostError);
    expect(protectedWrite).not.toHaveBeenCalled();
    expect(calls.map((c) => c.method)).toEqual(['updateOne']); // a plain step does not even look again
  });
  it('a failing protected write propagates (the transaction aborts); the lost error is not retried by the fence', async () => {
    const { mongo } = fake();
    await expect(fencedStep(mongo, KEY, { kind: 'step', update: { $set: { a: 1 } } }, async () => { throw new Error('audit insert failed'); })).rejects.toThrow('audit insert failed');
    const lost = fake({ matched: 0 });
    await expect(fencedStep(lost.mongo, KEY, { kind: 'step', update: { $set: { a: 1 } } })).rejects.toThrow(/operation lost/);
    expect(lost.mongo.withTransaction).toHaveBeenCalledTimes(1);
  });
  it('an aggregation-pipeline update gets the step bump appended as its last stage', async () => {
    const { mongo, calls } = fake();
    await fencedStep(mongo, KEY, { kind: 'step', update: [{ $set: { 'op.phase': 'x', issueBy: '$$NOW' } }] });
    expect(calls[0].update).toEqual([{ $set: { 'op.phase': 'x', issueBy: '$$NOW' } }, { $set: { 'op.step': 5 } }]);
  });
  it.each([
    ['operator $set of op.step', { $set: { 'op.step': 99 } }],
    ['operator $set replacing op', { $set: { op: {} } }],
    ['operator $inc of op.step', { $inc: { 'op.step': 1 } }],
    ['pipeline $set of op.step', [{ $set: { 'op.step': 99 } }]],
    ['pipeline $addFields of op.step', [{ $addFields: { 'op.step': 99 } }]],
    ['pipeline $unset of op', [{ $unset: 'op' }]],
    ['pipeline $unset of op.step', [{ $unset: ['op.step'] }]],
    ['pipeline $replaceRoot', [{ $replaceRoot: { newRoot: {} } }]],
    ['replacement document', { state: 'confirmed' }],
  ])('refuses an update that touches the fence counter itself or replaces the document: %s — before any transaction opens', async (_n, update) => {
    const { mongo } = fake();
    await expect(fencedStep(mongo, KEY, { kind: 'step', update: update as never })).rejects.toThrow(/fencedStep/);
    expect(mongo.withTransaction).not.toHaveBeenCalled();
  });
  it.each([-1, 1.5, NaN, Infinity, 2 ** 60])('refuses a step counter that is not a usable integer: %s', async (step) => {
    const { mongo } = fake();
    await expect(fencedStep(mongo, { ...KEY, step }, { kind: 'step', update: { $set: { a: 1 } } })).rejects.toThrow(/step must be/);
    expect(mongo.withTransaction).not.toHaveBeenCalled();
  });
  it('step 0 is a valid counter (a fresh operation)', async () => {
    const { mongo, calls } = fake();
    await fencedStep(mongo, { ...KEY, step: 0 }, { kind: 'step', update: { $set: { a: 1 } } });
    expect((calls[0].filter as Record<string, unknown>)['op.step']).toBe(0);
  });
  it('withStepBump does not mutate its input', () => {
    const u = { $set: { a: 1 } };
    withStepBump(u, 3);
    expect(u).toEqual({ $set: { a: 1 } });
  });
});

describe('fencedStep — an end (terminal / failed)', () => {
  const end = { kind: 'end', update: [{ $set: { state: 'confirmed' } }, { $unset: 'op' }] } as const;
  it('adds the unresolved-write guard to the filter, does not bump the step, and passes the update through unchanged', async () => {
    const { mongo, calls } = fake();
    const out = await fencedStep(mongo, KEY, end);
    expect(out.step).toBe(4);
    expect(calls[0].filter).toEqual({ _id: KEY.id, orgId: 'orgA', 'op.id': 'op-1', 'op.attempt': 'att-1', 'op.step': 4, ...NO_UNRESOLVED_WRITE, $expr: { $lt: ['$$NOW', '$op.maxAgeAt'] } });
    expect(calls[0].update).toEqual(end.update);
  });
  it('the guard forbids an element in issuing | accepted | unknown', () => {
    expect(NO_UNRESOLVED_WRITE).toEqual({ 'op.writes': { $not: { $elemMatch: { state: { $in: ['issuing', 'accepted', 'unknown'] } } } } });
  });
  it('matched nothing but the fence key still matches → UnresolvedWriteError (the ledger refused it, not another attempt)', async () => {
    const { mongo, calls } = fake({ matched: 0, intact: true });
    await expect(fencedStep(mongo, KEY, end)).rejects.toBeInstanceOf(UnresolvedWriteError);
    expect(calls.map((c) => c.method)).toEqual(['updateOne', 'findOne']);
    expect(calls[1].filter).toEqual({ _id: KEY.id, orgId: 'orgA', 'op.id': 'op-1', 'op.attempt': 'att-1', 'op.step': 4, $expr: { $lt: ['$$NOW', '$op.maxAgeAt'] } });
  });
  it('matched nothing and the key no longer matches → OperationLostError', async () => {
    const { mongo } = fake({ matched: 0, intact: false });
    await expect(fencedStep(mongo, KEY, end)).rejects.toBeInstanceOf(OperationLostError);
  });
  it('the protected write does not run when the terminal step is refused', async () => {
    const { mongo } = fake({ matched: 0, intact: true });
    const protectedWrite = jest.fn();
    await expect(fencedStep(mongo, KEY, end, protectedWrite)).rejects.toBeInstanceOf(UnresolvedWriteError);
    expect(protectedWrite).not.toHaveBeenCalled();
  });
  it('remove deletes under the same fence and guard; zero deleted is a lost operation or an unresolved write', async () => {
    const ok = fake();
    await fencedStep(ok.mongo, KEY, { kind: 'remove' });
    expect(ok.calls[0]).toMatchObject({ method: 'deleteOne', coll: 'vm_claims' });
    expect(ok.calls[0].filter).toEqual({ _id: KEY.id, orgId: 'orgA', 'op.id': 'op-1', 'op.attempt': 'att-1', 'op.step': 4, ...NO_UNRESOLVED_WRITE, $expr: { $lt: ['$$NOW', '$op.maxAgeAt'] } });
    await expect(fencedStep(fake({ deleted: 0, intact: true }).mongo, KEY, { kind: 'remove' })).rejects.toBeInstanceOf(UnresolvedWriteError);
    await expect(fencedStep(fake({ deleted: 0, intact: false }).mongo, KEY, { kind: 'remove' })).rejects.toBeInstanceOf(OperationLostError);
  });
});

describe('override eligibility in the registry write', () => {
  it('pins the original renewal and server-time stale predicate, before protected work', async () => {
    const { mongo, calls } = fake({ matched: 0 });
    const write = jest.fn(); const renewedAt = new Date('2026-01-01T00:00:00Z');
    await expect(fencedStep(mongo, KEY, { kind: 'step', requireStaleLeaseAt: renewedAt, update: { $set: { 'op.phase': 'children' } } }, write)).rejects.toBeInstanceOf(OperationLostError);
    expect(calls[0].filter).toMatchObject({ 'op.renewedAt': renewedAt, $expr: { $or: [
      { $eq: ['$op.attempt', 'none'] }, { $lt: ['$op.renewedAt', { $subtract: ['$$NOW', 300_000] }] }, { $gte: ['$$NOW', '$op.maxAgeAt'] },
    ] } });
    expect(write).not.toHaveBeenCalled(); expect(calls).toHaveLength(1);
  });
  it('refuses an invalid original renewal before opening a transaction', async () => {
    const { mongo } = fake();
    await expect(fencedStep(mongo, KEY, { kind: 'step', requireStaleLeaseAt: new Date(NaN), update: { $set: {} } })).rejects.toThrow('invalid original renewal');
    expect(mongo.withTransaction).not.toHaveBeenCalled();
  });
});

describe('new-write eligibility', () => {
  it('rejects contradictory new-write and stale-override rights before a transaction', async () => {
    const { mongo } = fake();
    await expect(fencedStep(mongo, KEY, { kind: 'step', requireUnexpiredAttempt: true,
      requireStaleLeaseAt: new Date(), update: { $set: {} } })).rejects.toThrow('mutually exclusive');
    expect(mongo.withTransaction).not.toHaveBeenCalled();
  });
});

describe('renewLease', () => {
  const LEASE = { id: KEY.id, orgId: 'orgA', opId: 'op-1', attempt: 'att-1' };
  it('addresses {_id, orgId, op.id, op.attempt}, never names op.step, never writes it, and matches only before maxAgeAt', async () => {
    const { mongo, calls } = fake();
    expect(await renewLease(mongo, LEASE)).toBe(true);
    const c = calls[0];
    expect(c).toMatchObject({ method: 'updateOne', coll: 'vm_claims' });
    expect(c.filter).toEqual({ _id: KEY.id, orgId: 'orgA', 'op.id': 'op-1', 'op.attempt': 'att-1', $expr: { $lt: ['$$NOW', '$op.maxAgeAt'] } });
    expect(JSON.stringify(c.filter)).not.toContain('op.step');
    expect(JSON.stringify(c.update)).not.toContain('op.step');
    expect(c.update).toEqual([{ $set: { 'op.renewedAt': '$$NOW', claimedAt: '$$NOW' } }]);
    expect(c.opts).toEqual({ writeConcern: { w: 'majority' } });
  });
  it('returns false when it matched nothing (taken over, ended or past maxAgeAt)', async () => {
    expect(await renewLease(fake({ matched: 0 }).mongo, LEASE)).toBe(false);
  });
  it('inside a transaction it passes the session and no write concern (a transaction carries its own)', async () => {
    const { mongo, calls } = fake();
    await renewLease(mongo, LEASE, SESSION as never);
    expect(calls[0].opts).toEqual({ session: SESSION });
  });
});
