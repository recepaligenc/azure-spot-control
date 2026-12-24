/**
 * U6-O1 — the state change and its outbox row commit ATOMICALLY.
 *
 * THE DEFECT. `verify` wrote three things in sequence: the verified-flip, the challenge update, and the outbox row.
 * A crash between the flip and the insert lost `domain.verified.v1` OUTRIGHT — and no relay can ever recover it,
 * because the row was never written. That is why it had to be fixed at the PRODUCER: a delivery mechanism can only
 * deliver rows that exist.
 *
 * WHY THIS IS AN E2E AND NOT A UNIT TEST. The in-memory fake deliberately implements `transact` as a plain inline
 * call — it models no rollback. A unit test against it would "prove" an atomicity the fake invented. Only a real
 * replica set can demonstrate it, so the proof lives here.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'atomic-admin', password: PW };

describe('U6-O1 — outbox write is atomic with the state change', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  /**
   * The mechanism the verify path now depends on: a throw inside `withTransaction` must roll back EVERY write in it,
   * across collections. If this ever stopped holding — a standalone mongod, a driver change — the producer would
   * silently go back to losing events, and the failure would be invisible without this assertion.
   */
  it('a throw inside the transaction rolls back writes across BOTH collections', async () => {
    if (!mongoOn) return;
    const mongo = app.get(MongoService);
    const db = mongo.tenantDbForOrgStore();
    const domains = db.collection('o_atomictest_domains');
    const outbox = db.collection('o_atomictest_outbox');

    await expect(
      mongo.withTransaction(async (session) => {
        await domains.insertOne({ _id: 'd1', ownership: 'verified' } as never, { session });
        await outbox.insertOne({ _id: 'e1', state: 'pending' } as never, { session });
        throw new Error('crash between the state change and the commit');
      }),
    ).rejects.toThrow('crash between');

    // NEITHER landed. Before U6-O1 the equivalent sequence was three independent writes, so the domain row would
    // have survived while the event was lost — the exact shape of the defect.
    expect(await domains.findOne({ _id: 'd1' } as never)).toBeNull();
    expect(await outbox.findOne({ _id: 'e1' } as never)).toBeNull();
  });

  it('a COMMITTED transaction lands both writes', async () => {
    if (!mongoOn) return;
    const mongo = app.get(MongoService);
    const db = mongo.tenantDbForOrgStore();
    await mongo.withTransaction(async (session) => {
      await db.collection('o_atomictest_domains').insertOne({ _id: 'd2' } as never, { session });
      await db.collection('o_atomictest_outbox').insertOne({ _id: 'e2' } as never, { session });
    });
    expect(await db.collection('o_atomictest_domains').findOne({ _id: 'd2' } as never)).not.toBeNull();
    expect(await db.collection('o_atomictest_outbox').findOne({ _id: 'e2' } as never)).not.toBeNull();
  });

  it('any outbox row a real request produces is PENDING — the safe resolver verifies nothing, so there may be none', async () => {
    if (!mongoOn) return;
    const agent = request.agent(app.getHttpServer());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Atomic Org' }).expect(201)).body.orgId as string;
    const accountId = (
      await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send({
        name: 'azure-1', subscriptionId: '11111111-2222-3333-4444-555555555555',
        azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555',
        clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
      }).expect(201)
    ).body.id as string;

    const domain = (await agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain: 'atomic.dev', accountId }).expect(201)).body;
    // The safe build's resolver answers nothing, so verify stays `verifying` and emits no event — that is the
    // designed behaviour, and asserting it keeps this test honest about what it can and cannot drive end to end.
    await agent.post(`/api/v1/mt/domains/${domain.id}/verify`).set('x-csrf-token', csrf);

    const outbox = app.get(MongoService).tenantDbForOrgStore().collection(`o_${orgId}_outbox`);
    const rows = await outbox.find({}).toArray();
    // HONEST about its own strength (codex U6-r7): with the safe no-answer resolver this set is EXPECTED to be empty,
    // so the loop alone would be vacuous. The assertion that carries weight is the one below — `dispatched` must
    // appear nowhere, whatever was or was not emitted — and the real per-state pinning lives in
    // `src/org/mt-domains/outbox-lifecycle.spec.ts`, which drives emits through the service with fakes.
    expect(rows.filter((r) => r.state === 'dispatched')).toEqual([]);
    for (const row of rows) expect(row.state).toBe('pending');
  });

  /**
   * U6-O1c — the MECHANISM the mapBox guard rests on, and nothing more than that.
   *
   * SCOPE, stated because the earlier comment overclaimed it (codex U6-r7): this drives two raw transactions against
   * ONE domain document and proves that MongoDB refuses the second writer. It does NOT exercise the mapBox service,
   * the release cascade, or the end-state invariant — the safe build's resolver verifies nothing, so a domain cannot
   * be driven to `verified` through the API here, and claiming this test proves "no orphan mapping can commit" was
   * false. What it proves is the premise that makes the guard work; the service's own reaction to a lost CAS is
   * asserted in the unit suite.
   */
  it('two transactions writing the same domain document CONFLICT — one is refused', async () => {
    if (!mongoOn) return;
    // Asserted WITHOUT `withTransaction`, deliberately. That helper RETRIES a transient conflict, so both sides can
    // eventually commit in serial order — useful in production, useless as evidence here: a test that accepts several
    // outcomes proves none of them. Driving the session by hand isolates the one fact the mapBox guard depends on —
    // that MongoDB refuses the second writer — which is why the guard is a WRITE on the domain document and not a read.
    const client = (app.get(MongoService) as unknown as { client: import('mongodb').MongoClient }).client;
    const db = app.get(MongoService).tenantDbForOrgStore();
    const domains = db.collection('o_racetest_domains');
    await domains.deleteMany({});
    await domains.insertOne({ _id: 'd1', ownership: 'verified', ownershipEpoch: 3, accountId: 'a1' } as never);

    const sA = client.startSession();
    const sB = client.startSession();
    try {
      sA.startTransaction();
      sB.startTransaction();

      // A: the mapBox guard — assert the state we read by writing it back.
      const guard = await domains.updateOne(
        { _id: 'd1', ownership: 'verified', ownershipEpoch: 3, accountId: 'a1' } as never,
        { $inc: { mapGuardSeq: 1 } }, // must MODIFY — a same-value $set reports modified=0 and takes no lock
        { session: sA },
      );
      expect(guard.matchedCount).toBe(1); // the CAS held at A's snapshot
      expect(guard.modifiedCount).toBe(1); // …and it really wrote, which is what takes the lock

      // B: the release tombstone on the SAME document, while A still holds it.
      let bRefused = false;
      try {
        await domains.updateOne({ _id: 'd1' } as never, { $set: { ownership: 'released', ownershipEpoch: 4 } }, { session: sB });
        await sB.commitTransaction();
      } catch {
        bRefused = true;
      }
      expect(bRefused).toBe(true); // MongoDB refused the second writer — the race cannot pass unnoticed

      await sA.commitTransaction();
      const dom = await domains.findOne({ _id: 'd1' } as never);
      expect(dom?.ownership).toBe('verified'); // A's view of the world is the one that committed
    } finally {
      if (sA.inTransaction()) await sA.abortTransaction().catch(() => undefined);
      if (sB.inTransaction()) await sB.abortTransaction().catch(() => undefined);
      await sA.endSession();
      await sB.endSession();
    }
  });

  it('the guard write MISSES once the domain has moved on — the first of the two race cases', async () => {
    if (!mongoOn) return;
    const db = app.get(MongoService).tenantDbForOrgStore();
    const domains = db.collection('o_racetest2_domains');
    await domains.insertOne({ _id: 'd2', ownership: 'released', ownershipEpoch: 9, accountId: 'a1' } as never);
    // The mapBox guard asserts the state it READ; against an already-released domain it matches nothing, which is the
    // signal the service turns into `not_verified` + a host-claim rollback.
    const guard = await domains.updateOne(
      { _id: 'd2', ownership: 'verified', ownershipEpoch: 8, accountId: 'a1' } as never,
      { $set: { ownershipEpoch: 8 } },
    );
    expect(guard.matchedCount).toBe(0);
  });
});
