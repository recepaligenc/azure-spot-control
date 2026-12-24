import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { MongoService } from '../src/mongo/mongo.service';
import {
  EVENT_RECORDS_REPO, eventRecordsCollectionName,
  type EventRecordDoc, type EventRecordsRepo,
} from '../src/mt-events/event-store';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * The drain worker's CAS, run against a real database (F03, 2026-09-08).
 *
 * WHY THIS IS AN E2E AND NOT A UNIT TEST — stated because I nearly shipped the weaker thing. The worker's unit
 * suite uses an in-memory store whose `claimForDrain` re-implements the same filter. That proves the WORKER
 * behaves correctly given a correct CAS; it cannot prove the CAS. I checked: deleting the lease condition from
 * the Mongo filter entirely leaves all 16 unit tests GREEN, because none of them touches that code. Two
 * concurrent claimers against a real single-document update is the only thing that can decide it.
 *
 * §2 core 3 (durable-data integrity): the record IS the customer's eviction fact and the delivery that carried it
 * is gone. Two drainers of one record, or a lease cleared under a live owner, corrupt work already in flight.
 */
describe('event drain CAS — one claimer wins, against a real database', () => {
  let app: INestApplication;
  let mongo: MongoService;
  let repo: EventRecordsRepo;
  let mongoOn = false;

  // Alphanumeric only: `eventRecordsCollectionName` refuses anything else, and that refusal IS the injection
  // hardening on the tenant namespace.
  const ORG = 'orgdraincas';
  const RECORD = 'esdrain:evt-1';

  const coll = () => mongo.tenantDbForOrgStore().collection<EventRecordDoc>(eventRecordsCollectionName(ORG));

  const seed = (over: Partial<EventRecordDoc> = {}): EventRecordDoc => ({
    _id: RECORD, orgId: ORG, endpointId: 'esdrain', accountId: 'adrain', providerEventId: 'evt-1',
    normalized: { providerEventId: 'evt-1' }, receivedAt: new Date(Date.now() - 600_000),
    attempts: 0, state: 'pending', confirmedByApi: false, correlationId: 'corr-drain',
    leaseOwner: null, leaseExpiresAt: null, ...over,
  }) as EventRecordDoc;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (!mongoOn) return;
    repo = app.get(EVENT_RECORDS_REPO, { strict: false });
  });

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    if (!mongoOn) return;
    await coll().deleteMany({} as never);
  });

  it('THE SAFETY ARGUMENT: eight concurrent claimers, exactly one wins', async () => {
    if (!mongoOn) return;
    await coll().insertOne(seed() as never);
    const now = new Date();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        repo.claimForDrain(ORG, RECORD, `w-${i}`, now, new Date(now.getTime() + 120_000), false)),
    );
    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    const stored = await coll().findOne({ _id: RECORD } as never);
    expect(stored?.leaseOwner).toBe(winners[0]!.leaseOwner);
    expect(stored?.state).toBe('processing');
  });

  it('a record another worker already holds is refused, however long it is left', async () => {
    if (!mongoOn) return;
    const held = new Date(Date.now() + 60_000);
    await coll().insertOne(seed({ leaseOwner: 'w-live', leaseExpiresAt: held, state: 'processing' }) as never);
    const r = await repo.claimForDrain(ORG, RECORD, 'w-thief', new Date(), new Date(Date.now() + 120_000), false);
    expect(r).toBeNull();
    const stored = await coll().findOne({ _id: RECORD } as never);
    expect(stored?.leaseOwner).toBe('w-live');
  });

  it('AN EXPIRED lease is reclaimable by exactly one, and charges the attempt exactly once', async () => {
    if (!mongoOn) return;
    // The `$inc` rides on the same single-document update as the claim, so the attempt cannot be charged twice or
    // charged by a loser — which is what bounds a record that kills whatever picks it up.
    await coll().insertOne(seed({ attempts: 3, leaseOwner: 'w-dead', leaseExpiresAt: new Date(Date.now() - 60_000), state: 'processing' }) as never);
    const now = new Date();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        repo.claimForDrain(ORG, RECORD, `w-r${i}`, now, new Date(now.getTime() + 120_000), true)),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    const stored = await coll().findOne({ _id: RECORD } as never);
    expect(stored?.attempts).toBe(4);
  });

  it('a TERMINAL record is never re-opened by a claim', async () => {
    if (!mongoOn) return;
    for (const state of ['applied', 'superseded', 'rejected'] as const) {
      await coll().deleteMany({} as never);
      await coll().insertOne(seed({ state }) as never);
      const r = await repo.claimForDrain(ORG, RECORD, 'w-late', new Date(), new Date(Date.now() + 120_000), false);
      expect(r).toBeNull();
    }
  });

  it('a release only clears the lease its own owner still holds', async () => {
    if (!mongoOn) return;
    await coll().insertOne(seed({ leaseOwner: 'w-new', leaseExpiresAt: new Date(Date.now() + 60_000), state: 'processing' }) as never);
    await repo.releaseDrainLease(ORG, RECORD, 'w-old', new Date()); // the superseded owner, finishing late
    const stored = await coll().findOne({ _id: RECORD } as never);
    expect(stored?.leaseOwner).toBe('w-new'); // the live owner's lease survives
    await repo.releaseDrainLease(ORG, RECORD, 'w-new', new Date());
    expect((await coll().findOne({ _id: RECORD } as never))?.leaseOwner).toBeNull();
  });

  it('THE PRODUCTION CODE creates the drain index — not this test', async () => {
    if (!mongoOn) return;
    // The lesson `grant-binding-atomicity` recorded: a suite that builds its own indexes is green about a
    // property production does not have. `event_records` shipped with no index at all, which cost nothing while
    // nothing queried it and would have made the new per-org-per-tick read a full scan of every tenant's queue.
    await coll().insertOne(seed() as never);
    await repo.listPending(ORG, 10);
    const names = (await coll().indexes()).map((i) => i.name);
    expect(names).toContain('state_1_receivedAt_1');
  });

  it('THE PRODUCTION SHAPE: a record whose lease fields were never written at all is claimable', async () => {
    if (!mongoOn) return;
    // The real ingest path inserts with `$setOnInsert` from a document that has NO lease fields, so they are
    // ABSENT rather than null. Every other case here seeds them explicitly as null — which is a shape production
    // never produces, and would have left the commonest record in the queue untested.
    const { leaseOwner: _o, leaseExpiresAt: _e, ...noLease } = seed();
    await coll().insertOne(noLease as never);
    const stored = await coll().findOne({ _id: RECORD } as never);
    expect(Object.prototype.hasOwnProperty.call(stored ?? {}, 'leaseOwner')).toBe(false);
    const r = await repo.claimForDrain(ORG, RECORD, 'w-1', new Date(), new Date(Date.now() + 120_000), false);
    expect(r).not.toBeNull();
  });

  it('listPending returns the record the worker must pick up, oldest first', async () => {
    if (!mongoOn) return;
    await coll().insertMany([
      seed({ _id: 'esdrain:new', receivedAt: new Date(Date.now() - 60_000) }),
      seed({ _id: 'esdrain:old', receivedAt: new Date(Date.now() - 3_600_000) }),
      seed({ _id: 'esdrain:done', state: 'applied' }),
    ] as never);
    const pending = await repo.listPending(ORG, 10);
    expect(pending.map((p) => p._id)).toEqual(['esdrain:old', 'esdrain:new']);
  });

  /**
   * L04 — claiming the work and being allowed to WRITE are different guarantees, and only the first was provided.
   *
   * The reported failure: worker A claims a record; A's lease expires; B reclaims it and reaches a terminal
   * decision; A — still running, unaware it lost — writes its own terminal state over B's. The record goes
   * `superseded` and then back to `applied`, written by an owner that no longer held it.
   *
   * Against a real database on purpose. The worker's unit store re-implements the filter, so it can only prove
   * the worker behaves correctly GIVEN a correct fence; it cannot prove the fence.
   */
  describe('L04 — a write is fenced by the ownership it was taken under', () => {
    it('an EXPIRED owner cannot overwrite the terminal decision its successor reached', async () => {
      if (!mongoOn) return;
      await coll().insertOne(seed() as never);
      const now = new Date();

      // A claims it, then its lease expires while it is still working.
      const a = await repo.claimForDrain(ORG, RECORD, 'worker-A', now, new Date(now.getTime() + 60_000), false);
      expect(a).not.toBeNull();
      await coll().updateOne({ _id: RECORD } as never, { $set: { leaseExpiresAt: new Date(now.getTime() - 1_000) } });

      // B reclaims the abandoned record and finishes it.
      const b = await repo.claimForDrain(ORG, RECORD, 'worker-B', now, new Date(now.getTime() + 60_000), true);
      expect(b).not.toBeNull();
      expect(await repo.setState(ORG, RECORD, { state: 'superseded' }, { leaseOwner: 'worker-B' })).toBe(true);

      // A now writes the decision it reached before it lost the record. It must not land.
      const applied = await repo.setState(ORG, RECORD, { state: 'applied' }, { leaseOwner: 'worker-A' });

      expect(applied).toBe(false);
      expect((await coll().findOne({ _id: RECORD } as never))?.state).toBe('superseded');
    });

    it('the owner that still holds it CAN write — the fence refuses the stale, not everyone', async () => {
      if (!mongoOn) return;
      await coll().insertOne(seed() as never);
      const now = new Date();
      const a = await repo.claimForDrain(ORG, RECORD, 'worker-A', now, new Date(now.getTime() + 60_000), false);
      expect(a).not.toBeNull();

      expect(await repo.setState(ORG, RECORD, { state: 'applied' }, { leaseOwner: 'worker-A' })).toBe(true);
      expect((await coll().findOne({ _id: RECORD } as never))?.state).toBe('applied');
    });

    it('the INLINE path fences as `null`, and loses to a worker that claimed the record since', async () => {
      // The same protocol covers both paths with no special case: the inline ingest path reads an unheld record,
      // so its fence is null; once a worker holds it, that fence matches nothing.
      if (!mongoOn) return;
      await coll().insertOne(seed() as never);
      const now = new Date();
      await repo.claimForDrain(ORG, RECORD, 'worker-B', now, new Date(now.getTime() + 60_000), false);

      expect(await repo.setState(ORG, RECORD, { state: 'applied' }, { leaseOwner: null })).toBe(false);
      expect((await coll().findOne({ _id: RECORD } as never))?.state).toBe('processing');
    });

    /*
     * The `stillHeldBy` test that stood here was removed with the method (L04, 2026-09-10). It asserted the
     * behaviour of a check-then-act helper that no longer exists: the side effects now run INSIDE the winning
     * terminal claim, so there is no question to ask before them. What replaced it is a test that a losing worker
     * writes nothing at all — `mt-events.service.spec.ts`, "a worker whose terminal claim LOSES writes no side
     * effect (L04)" — which is the guarantee, rather than the mechanism that used to approximate it.
     */

    it('a RELEASED lease does not reopen the fence — the hole was exactly where the lease is given back', async () => {
      /**
       * Found by an independent re-review of the first version of this fence. `releaseDrainLease` sets
       * `leaseOwner` back to `null`, which is the same value an INLINE path fences on. So: the inline path reads
       * an unheld record and waits; a worker claims it, finishes it `applied`, and releases; the inline path
       * resumes and its `null` fence matches again — writing `superseded` over a decision already made.
       *
       * Ownership answers WHO. It cannot answer whether the question is still open, and a record that has
       * reached a terminal state is nobody's to re-decide.
       */
      if (!mongoOn) return;
      await coll().insertOne(seed() as never);
      const now = new Date();

      // An inline path reads it while unheld — its fence is `null`.
      const inlineFence = { leaseOwner: null };

      // A worker takes it, finishes it, and gives the lease back.
      await repo.claimForDrain(ORG, RECORD, 'worker-A', now, new Date(now.getTime() + 60_000), false);
      expect(await repo.setState(ORG, RECORD, { state: 'applied' }, { leaseOwner: 'worker-A' })).toBe(true);
      await repo.releaseDrainLease(ORG, RECORD, 'worker-A', new Date());
      expect((await coll().findOne({ _id: RECORD } as never))?.leaseOwner ?? null).toBeNull();

      // The inline path resumes with the decision it reached before all of that.
      expect(await repo.setState(ORG, RECORD, { state: 'superseded' }, inlineFence)).toBe(false);
      expect((await coll().findOne({ _id: RECORD } as never))?.state).toBe('applied');
    });

    it('a still-OPEN record is untouched by that rule — the fence refuses the decided, not the unfinished', async () => {
      if (!mongoOn) return;
      await coll().insertOne(seed() as never);
      // Unheld and still pending: an inline path may write its decision.
      expect(await repo.setState(ORG, RECORD, { state: 'applied' }, { leaseOwner: null })).toBe(true);
    });

    it('an UNFENCED write still applies — the fence is opt-in, so no existing caller silently changed meaning', async () => {
      if (!mongoOn) return;
      await coll().insertOne(seed() as never);
      const now = new Date();
      await repo.claimForDrain(ORG, RECORD, 'worker-B', now, new Date(now.getTime() + 60_000), false);
      expect(await repo.setState(ORG, RECORD, { attempts: 7 })).toBe(true);
      expect((await coll().findOne({ _id: RECORD } as never))?.attempts).toBe(7);
    });
  });

  /**
   * L02 — opening a record to replay without making its writes idempotent is half a protocol.
   *
   * The reported failure: the drain appends the audit row, then a single transient failure stops it writing the
   * terminal state. The next worker retries the same event and appends the row AGAIN — one eviction, two audit
   * lines, and every counter built on them wrong by exactly that much.
   */
  describe('L02 — an audit row for a replayable fact is written once', () => {
    const auditColl = () => mongo.tenantDbForOrgStore().collection(`o_${ORG}_audit`);
    const actx = { orgId: ORG } as OrgContext;
    let audit: MongoAuditRepo;

    beforeAll(() => { if (mongoOn) audit = app.get(MongoAuditRepo, { strict: false }); });
    beforeEach(async () => { if (mongoOn) await auditColl().deleteMany({} as never); });

    const fact = () => ({
      actorUserId: 'system:event-ingest', action: 'evicted', vmAzureId: '/vm/box-1',
      providerEventId: 'evt-replayed', occurredAt: new Date('2026-09-10T09:00:00Z'), confirmedByApi: true,
    });

    it('the SAME provider fact appended twice leaves ONE row', async () => {
      if (!mongoOn) return;
      const first = await audit.append(actx, fact());
      const second = await audit.append(actx, fact());

      expect(await auditColl().countDocuments({} as never)).toBe(1);
      // The retry is answered with the row that already exists, not with an error and not with a new one.
      expect(second._id).toBe(first._id);
    });

    it('the FIRST write\'s timestamp survives the replay — an audit time is not moved to when the retry ran', async () => {
      if (!mongoOn) return;
      const first = await audit.append(actx, fact());
      await new Promise((r) => setTimeout(r, 5));
      const second = await audit.append(actx, fact());
      expect(second.createdAt.getTime()).toBe(first.createdAt.getTime());
    });

    it('a DIFFERENT action from the same event is its own row — dedupe is per fact, not per event', async () => {
      if (!mongoOn) return;
      await audit.append(actx, fact());
      await audit.append(actx, { ...fact(), action: 'recovered' });
      expect(await auditColl().countDocuments({} as never)).toBe(2);
    });

    it('a different VM from the same event is its own row too', async () => {
      if (!mongoOn) return;
      await audit.append(actx, fact());
      await audit.append(actx, { ...fact(), vmAzureId: '/vm/box-2' });
      expect(await auditColl().countDocuments({} as never)).toBe(2);
    });

    it('an ACTION row — no providerEventId — is NOT deduplicated: two identical actions are two events', async () => {
      // The distinction the fix turns on. Collapsing these would erase history rather than deduplicate it.
      if (!mongoOn) return;
      const human = { actorUserId: 'u-1', action: 'start', vmAzureId: '/vm/box-1' };
      await audit.append(actx, human);
      await audit.append(actx, human);
      expect(await auditColl().countDocuments({} as never)).toBe(2);
    });
  });
});
