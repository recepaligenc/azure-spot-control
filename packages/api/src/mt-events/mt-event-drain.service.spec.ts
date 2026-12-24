/**
 * The event drain worker (F03) — held to the parking defect it closes and to the concurrency argument that lets it
 * run beside the inline path.
 *
 * THE DEFECT, measured before this worker existed (five deliveries of one genuine eviction): 1 accepted +
 * 4 deduped, ARM reads 1, applied 0, record `{state: pending, attempts: 1}`, backlog 1 — permanently. The delivery
 * that carried the eviction is gone, so the record is the only remaining copy of the fact.
 *
 * §2 core 3 (durable-data integrity): duplicate, replayed, concurrent and partially-applied delivery each get a
 * case here, because that is exactly the class this queue's idempotency claims cover.
 *
 * THE FAKE STORE BELOW EVALUATES THE REAL CAS FILTER, condition by condition, rather than approximating it — a
 * fake that always says "you won" would make every concurrency test below vacuous. The Mongo implementation of the
 * same filter is proved separately against a real database in test/event-drain-cas.e2e-spec.ts; a fake cannot
 * establish Mongo's own atomicity and is not claimed to.
 */
import { MtEventDrainService } from './mt-event-drain.service';
import { MAX_DRAIN_ATTEMPTS } from './event-drain-claim';
import type { EventRecordDoc } from './event-store';

const IDLE = 120_000; // matches the service default

function makeRecord(over: Partial<EventRecordDoc> = {}): EventRecordDoc {
  return {
    _id: 'es1:evt-1', orgId: 'oeng', endpointId: 'es1', accountId: 'aeng', providerEventId: 'evt-1',
    normalized: { providerEventId: 'evt-1', vmAzureId: '/vm/1' },
    receivedAt: new Date(Date.now() - 10 * 60_000), attempts: 1, state: 'pending',
    confirmedByApi: false, correlationId: 'evt-corr',
    ...over,
  } as EventRecordDoc;
}

/** An in-memory records repo whose `claimForDrain` evaluates the SAME conditions the Mongo filter does. */
function fakeRecords(docs: EventRecordDoc[]) {
  const byOrg = new Map<string, EventRecordDoc[]>();
  for (const d of docs) byOrg.set(d.orgId, [...(byOrg.get(d.orgId) ?? []), d]);
  const calls = { listPending: [] as Array<[string, number]>, released: [] as string[] };
  return {
    calls,
    all: () => [...byOrg.values()].flat(),
    listPending: jest.fn(async (orgId: string, limit: number) => {
      calls.listPending.push([orgId, limit]);
      // SNAPSHOTS, exactly as a Mongo cursor yields. Returning live references made the concurrency test pass for
      // the WRONG reason: the second worker saw the first worker's lease in its own candidate row and was filtered
      // out by the pre-check, so `claimForDrain` — the thing under test — was never reached by two callers at once.
      return (byOrg.get(orgId) ?? [])
        .filter((d) => d.state === 'pending' || d.state === 'processing')
        // The real query EXCLUDES records held by an unbuilt capability, so they cannot fill the bounded batch
        // and hide the drainable records behind them. A fake that still returned them would keep passing after
        // that filter was removed, which is the defect it exists to catch.
        .filter((d) => !d.awaitingCapability)
        .slice(0, limit)
        .map((d) => ({ ...d }));
    }),
    countAwaitingCapability: jest.fn(async (orgId: string) => (byOrg.get(orgId) ?? [])
      .filter((d) => (d.state === 'pending' || d.state === 'processing') && d.awaitingCapability).length),
    claimForDrain: jest.fn(async (
      orgId: string, recordId: string, owner: string, now: Date, leaseExpiresAt: Date, countsAsAttempt: boolean,
    ) => {
      const doc = (byOrg.get(orgId) ?? []).find((d) => d._id === recordId);
      if (!doc) return null;
      // `state: { $in: ['pending','processing'] }`
      if (doc.state !== 'pending' && doc.state !== 'processing') return null;
      // `$or: [{ leaseOwner: null }, { leaseExpiresAt: { $lte: now } }]` — Mongo's `null` also matches missing.
      const unheld = doc.leaseOwner === null || doc.leaseOwner === undefined;
      const expired = doc.leaseExpiresAt != null && new Date(doc.leaseExpiresAt).getTime() <= now.getTime();
      if (!unheld && !expired) return null;
      doc.leaseOwner = owner;
      doc.leaseExpiresAt = leaseExpiresAt;
      doc.state = 'processing';
      if (countsAsAttempt) doc.attempts += 1;
      return { ...doc };
    }),
    releaseDrainLease: jest.fn(async (orgId: string, recordId: string, owner: string, releasedAt: Date) => {
      const doc = (byOrg.get(orgId) ?? []).find((d) => d._id === recordId);
      if (!doc || doc.leaseOwner !== owner) return; // `{ _id, leaseOwner: owner }` — never clear a new owner's lease
      calls.released.push(recordId);
      doc.leaseOwner = null;
      doc.leaseExpiresAt = releasedAt;
    }),
    // The fence contract (L04): a fenced setState reports whether it APPLIED. That single boolean is the whole
    // ownership answer now — the side effects run inside the winning claim, so there is nothing to ask
    // beforehand. A fake that returned void here could not express a losing worker, which is the state the
    // defect lived in.
    insert: jest.fn(), get: jest.fn(), setState: jest.fn().mockResolvedValue(true),
  };
}

function harness(opts: { docs?: EventRecordDoc[]; orgIds?: string[]; drain?: jest.Mock } = {}) {
  const records = fakeRecords(opts.docs ?? [makeRecord()]);
  const drainStoredRecord = opts.drain ?? jest.fn(async () => 'drained' as const);
  const events = { drainStoredRecord, parkRecord: jest.fn(async () => undefined) };
  const orgs = { listActiveOrgIds: jest.fn(async () => opts.orgIds ?? ['oeng']) };
  const svc = new MtEventDrainService(
    { isConnected: () => true } as never, orgs as never, records as never, events as never,
    { addInterval: jest.fn(), deleteInterval: jest.fn(), doesExist: () => false } as never,
  );
  return { svc, records, events, orgs, drainStoredRecord };
}

describe('MtEventDrainService — the work-queue backstop', () => {
  it('THE FIX: the parked record from the F03 reproduction is picked up and re-drained', async () => {
    // Held once inline, left `pending` with attempts=1, and never looked at again because every redelivery
    // answered `deduped`. This is the whole point of the worker.
    const h = harness({ docs: [makeRecord({ attempts: 1, state: 'pending' })] });
    const pass = await h.svc.runOnce();
    expect(h.drainStoredRecord).toHaveBeenCalledTimes(1);
    expect(pass.drained).toBe(1);
    expect(pass.lastRunOk).toBe(true);
  });

  it('THE CAS: two workers over the SAME record drain it exactly once', async () => {
    // The whole safety argument for running beside the inline path. Both decide to claim; the filter lets one win.
    const doc = makeRecord();
    const shared = fakeRecords([doc]);
    const mk = () => {
      const drain = jest.fn(async () => 'drained' as const);
      const events = { drainStoredRecord: drain, parkRecord: jest.fn() };
      const svc = new MtEventDrainService(
        { isConnected: () => true } as never,
        { listActiveOrgIds: async () => ['oeng'] } as never,
        shared as never, events as never,
        { addInterval: jest.fn(), deleteInterval: jest.fn(), doesExist: () => false } as never,
      );
      return { svc, drain };
    };
    const a = mk(); const b = mk();
    const [pa, pb] = await Promise.all([a.svc.runOnce(), b.svc.runOnce()]);
    expect(a.drain.mock.calls.length + b.drain.mock.calls.length).toBe(1);
    expect(pa.drained + pb.drained).toBe(1);
    expect(pa.lostRace + pb.lostRace).toBe(1); // the loser records it rather than silently doing nothing
  });

  it('a LIVE lease held by another worker is never disturbed', async () => {
    const h = harness({ docs: [makeRecord({ leaseOwner: 'w-other', leaseExpiresAt: new Date(Date.now() + 60_000) })] });
    const pass = await h.svc.runOnce();
    expect(h.drainStoredRecord).not.toHaveBeenCalled();
    expect(pass.skipped).toBe(1);
  });

  it("THE INLINE OWNER: a freshly-arrived record is left to the ingest call that is draining it", async () => {
    const h = harness({ docs: [makeRecord({ receivedAt: new Date(Date.now() - 1_000), attempts: 0 })] });
    const pass = await h.svc.runOnce();
    expect(h.drainStoredRecord).not.toHaveBeenCalled();
    expect(pass.skipped).toBe(1);
  });

  it('A DEAD DRAIN: an expired lease is reclaimed and CHARGED an attempt', async () => {
    const doc = makeRecord({ attempts: 2, leaseOwner: 'w-dead', leaseExpiresAt: new Date(Date.now() - IDLE - 1) });
    const h = harness({ docs: [doc] });
    await h.svc.runOnce();
    expect(h.drainStoredRecord).toHaveBeenCalledTimes(1);
    expect(h.records.all()[0].attempts).toBe(3); // the crash cost one — this is what bounds a poison record
  });

  it('POISON BOUND: a drain that THROWS does NOT release its lease', async () => {
    // Releasing would look tidier and would restore the infinite loop: a released record costs no attempt, so a
    // record that kills whatever picks it up would be retried forever.
    const drain = jest.fn(async () => { throw new Error('boom'); });
    const h = harness({ docs: [makeRecord()], drain: drain as never });
    const pass = await h.svc.runOnce();
    expect(pass.lastRunOk).toBe(false);
    expect(h.records.calls.released).toEqual([]);
    const after = h.records.all()[0];
    expect(after.leaseOwner).toEqual(expect.stringContaining('drain-'));
    expect(new Date(after.leaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now());
  });

  it('POISON BOUND, end to end: a record that always throws is parked after its budget, not retried forever', async () => {
    const drain = jest.fn(async () => { throw new Error('boom'); });
    const doc = makeRecord({ attempts: 0 });
    const h = harness({ docs: [doc], drain: drain as never });
    // Each pass: reclaim the previous pass's expired lease (+1 attempt), throw, leave the lease. Simulated by
    // ageing the lease past the idle window between passes — which is exactly what real time does.
    for (let i = 0; i < MAX_DRAIN_ATTEMPTS + 2; i++) {
      const d = h.records.all()[0];
      if (d.leaseExpiresAt) d.leaseExpiresAt = new Date(Date.now() - IDLE - 1);
      await h.svc.runOnce();
    }
    expect(h.events.parkRecord).toHaveBeenCalledWith(expect.objectContaining({ _id: doc._id }), 'retry-exhausted');
    // The bound is MAX+1 attempts, and the extra one is not slack: the charge is levied when a LATER pass discovers
    // nobody gave the record back, so the very first throw is necessarily free. What matters is that it terminates.
    expect(drain.mock.calls.length).toBe(MAX_DRAIN_ATTEMPTS + 1);
  });

  it('a record at the attempts cap is parked terminal, and never drained', async () => {
    const h = harness({ docs: [makeRecord({ attempts: MAX_DRAIN_ATTEMPTS })] });
    const pass = await h.svc.runOnce();
    expect(h.events.parkRecord).toHaveBeenCalledWith(expect.objectContaining({ attempts: MAX_DRAIN_ATTEMPTS }), 'retry-exhausted');
    expect(h.drainStoredRecord).not.toHaveBeenCalled();
    expect(pass.parked).toBe(1);
  });

  it('PARKING IS CLAIMED FIRST: a record another worker holds is never parked underneath it', async () => {
    // The candidate row is a snapshot, so between "its budget is spent" and the terminal write another worker can
    // claim it and start draining. Parking then destroys work in flight — the F04 defect in a second place.
    const doc = makeRecord({ attempts: MAX_DRAIN_ATTEMPTS });
    const h = harness({ docs: [doc] });
    h.records.listPending.mockImplementationOnce(async () => {
      const snapshot = { ...doc };                 // what this worker sees
      doc.leaseOwner = 'w-other';                  // …and what another worker does immediately afterwards
      doc.leaseExpiresAt = new Date(Date.now() + 60_000);
      return [snapshot] as never;
    });
    const pass = await h.svc.runOnce();
    expect(h.records.claimForDrain).toHaveBeenCalledTimes(1);
    expect(h.events.parkRecord).not.toHaveBeenCalled();
    expect(pass.lostRace).toBe(1);
    expect(pass.parked).toBe(0);
  });

  it('a record whose routing source is gone is counted as parked, not as drained', async () => {
    const drain = jest.fn(async () => 'parked-source-gone' as const);
    const h = harness({ docs: [makeRecord()], drain: drain as never });
    const pass = await h.svc.runOnce();
    expect(pass.parked).toBe(1);
    expect(pass.drained).toBe(0);
  });

  it('PER-RECORD ISOLATION: a record whose CLAIM throws does not stop the records behind it', async () => {
    // This worker exists because a queue stopped draining. A failing claim, park or release that aborted the rest
    // of the pass would reproduce that defect one level up — and with the batch ordered oldest-first, the same
    // record would block the same queue on every tick, forever.
    const h = harness({ docs: [makeRecord({ _id: 'es1:bad' }), makeRecord({ _id: 'es1:good' })] });
    h.records.claimForDrain.mockImplementationOnce(async () => { throw new Error('claim write failed'); });
    const pass = await h.svc.runOnce();
    expect(h.drainStoredRecord).toHaveBeenCalledTimes(1);
    expect(h.drainStoredRecord.mock.calls[0][0]).toMatchObject({ _id: 'es1:good' });
    expect(pass.drained).toBe(1);
    expect(pass.lastRunOk).toBe(false);         // the failure is reported, never swallowed (§1.1)
    expect(pass.errors[0]).toContain('es1:bad');
  });

  it('a record whose PARK throws does not stop the records behind it either', async () => {
    const h = harness({ docs: [makeRecord({ _id: 'es1:bad', attempts: MAX_DRAIN_ATTEMPTS }), makeRecord({ _id: 'es1:good' })] });
    h.events.parkRecord.mockImplementationOnce(async () => { throw new Error('park write failed'); });
    const pass = await h.svc.runOnce();
    expect(h.drainStoredRecord).toHaveBeenCalledTimes(1);
    expect(pass.drained).toBe(1);
    expect(pass.errors[0]).toContain('es1:bad');
  });

  it('PER-ORG ISOLATION: one tenant whose queue cannot be read does not stop the tenants after it', async () => {
    const h = harness({ docs: [makeRecord({ orgId: 'obad' }), makeRecord({ orgId: 'ogood' })], orgIds: ['obad', 'ogood'] });
    h.records.listPending.mockImplementationOnce(async () => { throw new Error('collection unreadable'); });
    const pass = await h.svc.runOnce();
    expect(h.drainStoredRecord).toHaveBeenCalledTimes(1); // ogood still drained
    expect(pass.lastRunOk).toBe(false);
    expect(pass.errors[0]).toContain('obad');
  });

  it('a failure to LIST the orgs fails the pass without touching any queue', async () => {
    const h = harness();
    h.orgs.listActiveOrgIds.mockRejectedValueOnce(new Error('mongo down'));
    const pass = await h.svc.runOnce();
    expect(pass.lastRunOk).toBe(false);
    expect(pass.errors[0]).toContain('org-list');
    expect(h.records.listPending).not.toHaveBeenCalled();
  });

  it('a slow pass is never re-entered by the next tick', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const drain = jest.fn(async () => { await gate; return 'drained' as const; });
    const h = harness({ docs: [makeRecord()], drain: drain as never });
    const first = h.svc.runOnce();
    await new Promise((r) => setImmediate(r)); // let the first pass get past listPending/claim and INTO the drain
    const second = await h.svc.runOnce(); // fires while the first is still inside the drain
    expect(second.running).toBe(true);
    expect(drain).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(drain).toHaveBeenCalledTimes(1);
  });

  /**
   * HEAD-OF-LINE BLOCKING (independent review, 2026-09-10). The batch is bounded and taken oldest-first, so a run
   * of records waiting on a capability that is not built used to fill every batch — they are skipped, one by one,
   * for ever — and the drainable records behind them were never even looked at. The pass reported itself healthy
   * while that org's queue stood still, which is the exact failure this worker was built to end.
   */
  it('records awaiting an unbuilt capability do not hide the drainable records behind them', async () => {
    // Sixty of them, more than the batch of 50, all older than the one that CAN be drained.
    const blocked = Array.from({ length: 60 }, (_, i) => makeRecord({
      _id: `es1:blocked-${i}`, providerEventId: `blocked-${i}`,
      awaitingCapability: 'aws-confirmer-gate-d',
      receivedAt: new Date(Date.now() - 60 * 60_000 + i),
    }));
    const drainable = makeRecord({ _id: 'es1:evt-live', providerEventId: 'evt-live' });
    const h = harness({ docs: [...blocked, drainable] });

    const pass = await h.svc.runOnce();

    // Reached on the FIRST tick, despite sixty older records ahead of it.
    expect(h.drainStoredRecord).toHaveBeenCalledTimes(1);
    expect(pass.drained).toBe(1);
  });

  it('...and the held-back backlog is REPORTED, so it cannot be an invisible queue', async () => {
    // Excluding them from the batch must not make them disappear from view — an unseen backlog is how the first
    // one went unnoticed.
    const blocked = Array.from({ length: 3 }, (_, i) => makeRecord({
      _id: `es1:blocked-${i}`, providerEventId: `blocked-${i}`, awaitingCapability: 'aws-confirmer-gate-d',
    }));
    const h = harness({ docs: [...blocked, makeRecord()] });

    const pass = await h.svc.runOnce();

    expect(pass.awaitingCapability).toBe(3);
  });

  it('the batch limit bounds one org’s share of a tick', async () => {
    const h = harness();
    await h.svc.runOnce();
    expect(h.records.calls.listPending).toEqual([['oeng', 50]]);
  });

  it('the lease is released on a normal return, stamping the release time as the back-off origin', async () => {
    const h = harness();
    await h.svc.runOnce();
    const after = h.records.all()[0];
    expect(h.records.calls.released).toEqual(['es1:evt-1']);
    expect(after.leaseOwner).toBeNull();
    expect(new Date(after.leaseExpiresAt as Date).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('a released record is NOT re-drained on the very next tick — the window is the back-off', async () => {
    const h = harness();
    await h.svc.runOnce();
    const second = await h.svc.runOnce();
    expect(h.drainStoredRecord).toHaveBeenCalledTimes(1);
    expect(second.skipped).toBe(1);
  });

  it('two lease owners never collide: a release only clears the lease this worker still holds', async () => {
    // The record was reclaimed by a second worker while the first was still inside its drain. The first must not
    // clear the new owner's lease on its way out.
    const doc = makeRecord();
    const h = harness({ docs: [doc] });
    h.drainStoredRecord.mockImplementationOnce(async () => {
      doc.leaseOwner = 'w-newer';
      doc.leaseExpiresAt = new Date(Date.now() + 60_000);
      return 'drained' as const;
    });
    await h.svc.runOnce();
    expect(h.records.calls.released).toEqual([]);
    expect(doc.leaseOwner).toBe('w-newer');
  });
});
