import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { GrantConnectionRepo, GrantIndexOutOfSync } from '../src/org/mt-onboarding/grant-connection.repo';
import { GrantObservationRepo } from '../src/org/mt-onboarding/grant-observation.repo';
import { grantAssignmentName } from '../src/org/mt-onboarding/grant-identity';
import { assertMongoIfRequired } from './mongo-guard';

/**
 * The two counterexamples a review EXECUTED against my first design, run against a real database.
 *
 * I proposed "insert the connection, then mark the attempt consumed", reasoning that the insert is the
 * authoritative act. The reviewer showed that no ordering rescues it (R4-03):
 *
 *   · an attempt CANCELLED between the decision and the insert still yields an authoritative connection;
 *   · two concurrent clicks on ONE attempt for DIFFERENT scopes both pass their decision, both inserts succeed
 *     because their keys differ, only one consumption wins — and TWO authoritative connections exist from a
 *     single-use authorisation.
 *
 * Neither is a race between two writes to one document, so single-document atomicity cannot reach them. A unit
 * test cannot either: both need a real transaction and a real concurrent writer. That is why this is an e2e.
 */
describe('binding an attempt to a shared grant is atomic (2026-09-08)', () => {
  let app: INestApplication;
  let repo: GrantConnectionRepo;
  let mongo: MongoService;
  let orgStore: OrgStore;
  let observations: GrantObservationRepo;
  let mongoOn = false;

    // Alphanumeric only: OrgStore refuses anything else when it builds the tenant collection NAME, which is the
  // isolation boundary itself (§X0b). My first id had hyphens and was correctly rejected.
  const ORG = 'orgatomictest';
  const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const SUB = '11111111-2222-3333-4444-555555555555';
  const PRINCIPAL = '99999999-8888-7777-6666-555555555555';
  const ctx = { userId: 'u1', orgId: ORG, role: 'org-admin', subtreeIds: [ORG] } as never;

  const ATTEMPT = 'att-atomic';
  /**
   * THE GRANT IS NO LONGER A FIXTURE THE TEST HANDS TO `bind` — it is OBSERVED into the store, exactly as the
   * product will observe it, and `bind` reads it from there. That change is the point of this rewrite: while the
   * candidate arrived as an argument, every test here proved the decision logic while leaving the caller free to
   * supply a grant Azure never granted (the surviving half of R9-01, swept 2026-09-08).
   *
   * The id is therefore COMPUTED from the coordinates rather than written down, which is also the property that
   * makes the shared row safe to key: nobody can choose it.
   */
  const ROLE_DEF = `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${SUB}`;
  const GRANT_ID = grantAssignmentName({
    tenantId: TENANT, scope: `/subscriptions/${SUB}`, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE_DEF,
  });

  /** Observe one grant at a place, the way the reader will. `complete` is what authorises any write at all. */
  const seedGrant = async (scope = `/subscriptions/${SUB}`, at = new Date()) => {
    const out = await observations.recordObservation(
      { tenantId: TENANT, scope },
      { kind: 'complete', grants: [{ tenantId: TENANT, scope, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE_DEF, roleVersion: 'v3' }] },
      at,
    );
    expect(out.kind).toBe('reconciled');
    return out;
  };

  /**
   * Put the attempt row in the state the decision will read — and note it now carries EVERY expectation.
   *
   * `bind` no longer accepts an attempt object; it takes an id and loads this row. So this is not a fixture
   * beside the authorisation any more, it IS the authorisation, and a row missing a field is refused rather than
   * compared against `undefined`.
   */
  const seedAttempt = async (over: Record<string, unknown> = {}) => {
    await orgStore.for(ORG).collection('express_attempts').deleteMany({ _id: ATTEMPT } as never);
    await orgStore.for(ORG).collection('express_attempts').insertOne({
      _id: ATTEMPT, orgId: ORG, status: 'open',
      expiresAt: new Date(Date.now() + 600_000),
      tenantId: TENANT, expectedScope: `/subscriptions/${SUB}`,
      expectedPrincipalObjectId: PRINCIPAL, expectedRoleVersion: 'v3', ...over,
    } as never);
  };

  // Booting the whole Nest graph plus index creation takes longer than the 30 s default on a cold container.
  jest.setTimeout(120_000);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (!mongoOn) return;
    repo = app.get(GrantConnectionRepo, { strict: false });
    orgStore = app.get(OrgStore, { strict: false });
    observations = app.get(GrantObservationRepo, { strict: false });
    /**
     * THIS SUITE DELIBERATELY DOES NOT CALL `ensureIndexes`, and that removal is the point.
     *
     * It used to, and that is exactly why nobody noticed the application never did: every test ran against
     * indexes the TEST had built. The suite was green about a property that did not exist in production. The
     * application now ensures them on its own write paths, so leaving the call here would restore the blindness
     * along with the convenience.
     */
  });

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    if (!mongoOn) return;
    await orgStore.for(ORG).collection('grant_connections').deleteMany({} as never);
    await mongo.registryCollection('grant_connections_index').deleteMany({ orgId: ORG } as never);
    /**
     * The FRESH org too. The index-wiring test below uses a second workspace, and the platform index is shared by
     * design — so cleaning only this suite's own org left its row behind and broke the dependency COUNT two tests
     * later. That count is the input to "may we advise deleting this role?", which makes leaving it a bad thing
     * to leave lying around even in a test.
     */
    await mongo.registryCollection('grant_connections_index').deleteMany({ orgId: 'orgfreshindex' } as never);
    await orgStore.for('orgfreshindex').collection('grant_connections').deleteMany({} as never);
    await mongo.registryCollection('azure_grants').deleteMany({ tenantKey: TENANT.toLowerCase() } as never);
    await mongo.registryCollection('azure_grant_places').deleteMany({ tenantKey: TENANT.toLowerCase() } as never);
    await seedGrant();
  });

  it('binds once, and the attempt is consumed in the same commit', async () => {
    if (!mongoOn) return;
    await seedAttempt();
    const out = await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'c1' });
    expect(out).toEqual({ kind: 'bind', grantId: GRANT_ID, orgId: ORG });

    const row = await orgStore.for(ORG).collection('express_attempts').findOne({ _id: ATTEMPT } as never);
    expect((row as { status?: string } | null)?.status).toBe('consumed');
    // …and the cross-org index row landed with it, so the dependency question can see this attachment.
    expect(await repo.dependentsOfGrant(GRANT_ID)).toHaveLength(1);
  });

  it('a CANCELLED attempt creates NOTHING — not the connection, not the index row', async () => {
    /**
     * The first counterexample. The decision is taken on a snapshot, and a snapshot is not a lock: the attempt can
     * die between reading it and writing. Under "insert first" the connection would exist anyway, authorised by
     * something that no longer authorises anything.
     */
    if (!mongoOn) return;
    await seedAttempt({ status: 'cancelled' });
    const out = await repo.bind(ctx, {
      attemptId: ATTEMPT, now: new Date(), newConnectionId: 'c2',
    });
    expect(out).toEqual({ kind: 'refuse', reason: 'attempt-not-open' });
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(0);
    expect(await repo.dependentsOfGrant(GRANT_ID)).toHaveLength(0);
  });

  it('an EXPIRED attempt is refused, and the STORED expiry is the one that counts', async () => {
    /**
     * REWRITTEN, and the reason is the change itself. This test used to hand the decision a live expiry while the
     * stored row was already dead, to prove the durable half refused independently. `bind` no longer accepts an
     * attempt object, so that forgery is not expressible any more — which is a stronger outcome than the test was
     * checking for. What remains true and worth pinning: the expiry that governs is the one on disk.
     */
    if (!mongoOn) return;
    await seedAttempt({ expiresAt: new Date(Date.now() - 1000) });
    const out = await repo.bind(ctx, {
      attemptId: ATTEMPT, now: new Date(), newConnectionId: 'c3',
    });
    expect(out).toEqual({ kind: 'refuse', reason: 'attempt-expired' });
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(0);
  });

  it('TWO CONCURRENT clicks on ONE attempt produce exactly ONE connection', async () => {
    /**
     * The second counterexample that killed "insert first, consume after" — with an HONEST note about what this
     * test now does and no longer does.
     *
     * The original shape was two clicks naming two DIFFERENT scopes: two different connection keys, so both
     * inserts succeeded and only the consumption collided, leaving two authoritative connections from a
     * single-use authorisation. That shape is no longer expressible, because the scope comes from the stored
     * attempt and a caller cannot name one. So this test proves the property that remains reachable — two
     * concurrent binds on one attempt yield exactly one connection and exactly one caller told so — while the
     * differing-scope variant is now prevented by construction rather than caught here.
     */
    if (!mongoOn) return;
    await seedAttempt();
    const now = new Date();
    const results = await Promise.allSettled([
      repo.bind(ctx, { attemptId: ATTEMPT, now, newConnectionId: 'race-a' }),
      repo.bind(ctx, { attemptId: ATTEMPT, now, newConnectionId: 'race-b' }),
    ]);
    const bound = results.filter((r) => r.status === 'fulfilled' && r.value.kind === 'bind');
    /**
     * AND THE LOSER'S ANSWER IS PART OF THE CONTRACT NOW, not left unasserted. It used to be handed "some active
     * connection at this place" as `already-bound`, recording nothing — the non-terminal answer R13-04 removed
     * from the ordinary path. Whatever the loser gets, it must never be an unrecorded claim on somebody else's
     * connection: either the transaction retried and recorded a real `already-bound`, or it is told the
     * collision happened and can retry.
     */
    for (const r of results) {
      if (r.status !== 'fulfilled' || r.value.kind === 'bind') continue;
      if (r.value.kind === 'already-bound') {
        const att = await orgStore.for(ORG).collection('express_attempts').findOne({ _id: ATTEMPT } as never) as
          { boundConnectionId?: string } | null;
        expect(att?.boundConnectionId).toBe(r.value.connectionId);   // claimed ⇒ recorded
      } else {
        expect(r.value.reason).toBe('bind-conflicted');
      }
    }
    const total = await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never);

    expect(total).toBe(1);          // ONE attachment, whatever the two callers were told
    expect(bound).toHaveLength(1);  // …and exactly one of them was told it bound
    expect(await repo.dependentsOfGrant(GRANT_ID)).toHaveLength(1);
  });

  it('consumes by a SERVER clock, so a stale caller timestamp cannot revive an expired attempt', async () => {
    /**
     * The predicate used to compare against `input.now` — a value the CALLER supplies, and one an automatic retry
     * reuses. A pause between the decision and the write let an attempt that had since expired pass a comparison
     * against a frozen clock (R9-02). `$$NOW` is evaluated by the server at the write.
     *
     * Here the stored row expired one second ago while the caller still presents a timestamp from before that —
     * exactly the shape of a retry carrying an old `now`.
     */
    if (!mongoOn) return;
    await seedAttempt({ expiresAt: new Date(Date.now() - 1000) });
    const out = await repo.bind(ctx, {
      attemptId: ATTEMPT, now: new Date(Date.now() - 60_000), newConnectionId: 'c-stale',
    });
    // NAMED as expiry since round 15: the predicate matched an open attempt and the SERVER clock found it dead,
    // which is a different fact from "this attempt is not open" and sends the caller somewhere different.
    expect(out).toEqual({ kind: 'refuse', reason: 'attempt-expired' });
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(0);
  });

  it('there is NO caller-supplied authorisation left to forge', async () => {
    /**
     * This test used to hand `bind` an attempt object claiming a different scope from the stored row, and assert
     * that the transaction's read-back caught it (R9-01). Sweeping for siblings on 2026-09-08 showed the read-back
     * covered only two of the four expectations — `expectedPrincipalObjectId` and `expectedRoleVersion` were never
     * re-read, so a caller could still defeat the role-drift refusal by presenting expectations that matched
     * whatever grant happened to be observed.
     *
     * Reading two more fields back would have been the third patch of one defect. `bind` now takes an ID and loads
     * the attempt itself, so the category is gone — and this test asserts the category, not one instance of it:
     * the only inputs are an id, a clock and a new connection id, and none of them can describe an authorisation.
     */
    /**
     * The `Object.keys` assertion that used to open this test is GONE. It built its own object and inspected it,
     * so it would have passed unchanged if caller-supplied authorization fields were reintroduced — the exact
     * regression it claimed to guard. That property is now a source gate (`bind-inputs.gate.spec.ts`), which is
     * mutation-proved to fail when `candidates` comes back. What remains here is behaviour, which is what an e2e
     * is for.
     */
    if (!mongoOn) return;
    // An id belonging to nobody is refused BY NAME, distinctly from a broken record of our own.
    await seedAttempt();
    expect(await repo.bind(ctx, { attemptId: 'no-such-attempt', now: new Date(), newConnectionId: 'c-forged' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-not-found' });

    // A row of ours missing an expectation is an INCIDENT, never a comparison against `undefined`.
    await orgStore.for(ORG).collection('express_attempts')
      .updateOne({ _id: ATTEMPT } as never, { $unset: { expectedRoleVersion: '' } } as never);
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'c-forged2' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-record-unusable' });

    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(0);
  });

  it('ROLLS BACK after an insert has already succeeded — the half the other tests never reach', async () => {
    /**
     * A review named this gap precisely: every failure above aborts BEFORE either insert, so none of them shows
     * that a committed-looking write is undone. Atomicity is the property that only matters once something HAS
     * been written.
     *
     * The failure is NATURAL rather than injected — my first attempt monkey-patched the collection and did
     * nothing, because `orgStore.for()` hands back a fresh object each call, so the test patched one instance
     * while the code used another. Instead a connection row with this `_id` is pre-created: the consumption and
     * the platform-index insert both succeed, and the LAST write collides. Afterwards none of them may survive.
     *
     * It also exercises the R9-03 distinction: an `_id` collision is NOT the target-key collision, so it must
     * NOT be answered with somebody else's connection — it propagates.
     */
    if (!mongoOn) return;
    await seedAttempt();
    await orgStore.for(ORG).collection('grant_connections').insertOne({
      _id: 'c-rollback', orgId: ORG, grantId: 'other-grant', tenantId: TENANT,
      scope: '/subscriptions/00000000-0000-0000-0000-000000000000',
      generation: 1, state: 'revoked', authorisedByAttemptId: 'someone-else', createdAt: new Date(),
    } as never);

    await expect(repo.bind(ctx, {
      attemptId: ATTEMPT, now: new Date(), newConnectionId: 'c-rollback',
    })).rejects.toThrow();

    // The pre-existing row is untouched, NOTHING new landed, and the attempt is still open.
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(1);
    expect(await repo.dependentsOfGrant(GRANT_ID)).toHaveLength(0);
    const row = await orgStore.for(ORG).collection('express_attempts').findOne({ _id: ATTEMPT } as never);
    expect((row as { status?: string } | null)?.status).toBe('open');
  });

  it('R12-01: two spellings of one resource group are ONE attachment, not two', async () => {
    /**
     * The owner's rule is one attachment per workspace per place. It was not actually enforced: the lookup and
     * the unique index used the DISPLAY spelling, so a customer who wrote `Dev` once and `dev` once got two
     * active connections to one place — `activeAt` missed the first and the index permitted the second. The grant
     * repository had already been split into display-vs-key; the connection had not, which is what makes this a
     * missed sweep rather than a new defect (review R12-01, executed).
     */
    if (!mongoOn) return;
    const rg = `/subscriptions/${SUB}/resourceGroups/Dev`;
    await seedGrant(rg);
    await seedAttempt({ expectedScope: rg });
    expect((await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'k1' })).kind).toBe('bind');

    // A second attempt at the SAME place, spelled the other way. It must be recognised as already attached.
    await orgStore.for(ORG).collection('express_attempts').deleteMany({ _id: 'att-2' } as never);
    await orgStore.for(ORG).collection('express_attempts').insertOne({
      _id: 'att-2', orgId: ORG, status: 'open', expiresAt: new Date(Date.now() + 600_000),
      tenantId: TENANT.toUpperCase(), expectedScope: `/subscriptions/${SUB}/resourcegroups/dev/`,
      expectedPrincipalObjectId: PRINCIPAL, expectedRoleVersion: 'v3',
    } as never);
    const second = await repo.bind(ctx, { attemptId: 'att-2', now: new Date(), newConnectionId: 'k2' });
    expect(second).toEqual({ kind: 'already-bound', connectionId: 'k1' });
    expect(await orgStore.for(ORG).collection('grant_connections')
      .countDocuments({ state: 'active' } as never)).toBe(1);
  });

  it('R13-04: an `already-bound` answer is TERMINAL — a stale attempt cannot undo a disconnect', async () => {
    /**
     * Executed by the reviewer, and it is the sharpest defect of the three rounds. `already-bound` used to return
     * without changing anything, so the attempt stayed OPEN with no recorded result:
     *
     *   C1 active · attempt B open → bind(B) answers `already-bound: C1` · C1 is disconnected ·
     *   replay bind(B) → BINDS, creating C2.
     *
     * A disconnect undone by a stale attempt, with no fresh authorisation — which is exactly what a single-use
     * attempt is supposed to make impossible. My earlier prior-result fix protected only attempts that CREATED a
     * connection, never one answered from an existing one.
     */
    if (!mongoOn) return;
    await seedAttempt();
    expect((await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 't1' })).kind).toBe('bind');

    // A SECOND attempt at the same place is answered from the existing connection…
    await orgStore.for(ORG).collection('express_attempts').deleteMany({ _id: 'att-b' } as never);
    await orgStore.for(ORG).collection('express_attempts').insertOne({
      _id: 'att-b', orgId: ORG, status: 'open', expiresAt: new Date(Date.now() + 600_000),
      tenantId: TENANT, expectedScope: `/subscriptions/${SUB}`,
      expectedPrincipalObjectId: PRINCIPAL, expectedRoleVersion: 'v3',
    } as never);
    expect(await repo.bind(ctx, { attemptId: 'att-b', now: new Date(), newConnectionId: 't2' }))
      .toEqual({ kind: 'already-bound', connectionId: 't1' });
    // …and THAT is now recorded, so the attempt is spent.
    const spent = await orgStore.for(ORG).collection('express_attempts').findOne({ _id: 'att-b' } as never) as
      { status?: string; boundConnectionId?: string } | null;
    expect(spent?.status).toBe('consumed');
    expect(spent?.boundConnectionId).toBe('t1');

    // Disconnect, then replay the stale attempt. It must NOT create a second attachment.
    expect(await repo.disconnect(ctx, 't1', new Date())).toBe('revoked');
    expect(await repo.bind(ctx, { attemptId: 'att-b', now: new Date(), newConnectionId: 't3' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-result-revoked' });
    expect(await orgStore.for(ORG).collection('grant_connections')
      .countDocuments({ state: 'active' } as never)).toBe(0);
  });

  it('R14-01: a connection id that would be an aggregation FIELD PATH is refused, and never evaluated', async () => {
    /**
     * The `$literal` class again — fixed in the observation repository and NOT swept into the pipeline I added
     * here, which is a sweep failure rather than a new defect. A connection created as `$status` would be written
     * back into the attempt as the document's own status, so a replay would hunt for a connection called `open`.
     * Both halves are closed: the id is refused at creation, and the value is `$literal`-wrapped on the way in.
     */
    if (!mongoOn) return;
    await seedAttempt();
    for (const bad of ['$status', '', 'a'.repeat(65), 'has space', '_leading']) {
      expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: bad }))
        .toEqual({ kind: 'refuse', reason: 'connection-id-unusable' });
    }
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(0);
  });

  it('R17a: a connection id our own code could never have minted is a DAMAGED ROW, not a result', async () => {
    /**
     * THIS TEST CHANGED MEANING, and the change costs me a proof I want on the record rather than quietly gone.
     *
     * It used to insert a connection with `_id: '$status'`, have a second attempt answered `already-bound` with
     * it, and assert the attempt recorded the literal string — which is what PROVED the `$literal` wrapper on
     * the value written into the aggregation pipeline. Round 17a pointed out that `resolvePriorResult` and
     * `toRecord` were holding only half the rule this module states (a non-empty string, not the id grammar).
     * Tightening them is right — an id our own code could never have minted is a damaged row, not a result —
     * but it makes that pipeline value unreachable through the repository.
     *
     * SO THE HONEST POSITION: the `$literal` at the `boundConnectionId` write is now DEFENCE IN DEPTH that
     * nothing proves. It stays, because the guard in front of it is the sort of thing a later change loosens
     * without noticing. It is NOT claimed as tested. What IS tested is the guard, here.
     */
    if (!mongoOn) return;
    await orgStore.for(ORG).collection('grant_connections').insertOne({
      _id: '$status', orgId: ORG, grantId: GRANT_ID, tenantId: TENANT, scope: `/subscriptions/${SUB}`,
      tenantKey: TENANT.toLowerCase(), scopeKey: `/subscriptions/${SUB}`.toLowerCase(),
      generation: 1, state: 'active', authorisedByAttemptId: 'legacy', createdAt: new Date(),
    } as never);
    await seedAttempt();
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'lit1' }))
      .toEqual({ kind: 'refuse', reason: 'stored-record-unusable' });

    // …and the same row cannot be disconnected into the cross-org projection either, where its fields would
    // otherwise be copied into the index that answers "would deleting this role break somebody else?".
    expect(await repo.disconnect(ctx, '$status', new Date())).toBe('unusable-input');
  });

  it('R15-01: a NON-STRING connection id is refused — the grammar alone accepted everything', async () => {
    /**
     * `RegExp.test` coerces, so `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(undefined)` is TRUE. The validator I
     * had written therefore accepted `undefined`, `null`, `123` and `true`, and the writes used the ORIGINAL
     * value rather than the coerced one. My own standing rule says a type check and a validity check are
     * different checks; I had written only the second.
     */
    if (!mongoOn) return;
    await seedAttempt();
    for (const bad of [undefined, null, 123, true, {}]) {
      expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: bad as never }))
        .toEqual({ kind: 'refuse', reason: 'connection-id-unusable' });
    }
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(0);
  });

  it('R15-02: a MALFORMED recorded result is refused, never replaced by somebody else\'s connection', async () => {
    /**
     * The check was "a non-empty string, else fall through", so a `boundConnectionId` of `123` read as NO result
     * and the place lookup answered with a different, later connection. A reference we cannot read is an
     * integrity fact about our own record — it is not an invitation to substitute.
     */
    if (!mongoOn) return;
    await seedAttempt();
    await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'g1' });
    await orgStore.for(ORG).collection('express_attempts')
      .updateOne({ _id: ATTEMPT } as never, { $set: { boundConnectionId: 123 } } as never);
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'g2' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-result-unusable' });

    // …and a CONSUMED attempt with no recorded result at all is the same fact one step along.
    await orgStore.for(ORG).collection('express_attempts')
      .updateOne({ _id: ATTEMPT } as never, { $unset: { boundConnectionId: '' } } as never);
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'g3' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-result-missing' });
  });

  it('R15: expiry during consumption is named as expiry, not folded into not-open', async () => {
    /**
     * The predicate matches only an OPEN attempt, so a null result means "not open" while a returned row still
     * `open` means the server clock found it expired at the write. A caller shown "not open" for an expiry
     * cannot tell whether to issue a fresh attempt or to go looking for a cancellation.
     */
    if (!mongoOn) return;
    await seedAttempt({ expiresAt: new Date(Date.now() + 50) });
    await new Promise((r) => setTimeout(r, 120));
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(Date.now() - 60_000), newConnectionId: 'e1' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-expired' });

    await seedAttempt({ status: 'cancelled' });
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'e2' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-not-open' });
  });

  it('R15: a malformed stored TENANT is our record being wrong, not a scope mismatch', async () => {
    if (!mongoOn) return;
    await seedAttempt({ tenantId: 'not-a-guid' });
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'w1' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-record-unusable' });
  });

  it('an attempt is NEVER handed a result it did not record — including one it did not create', async () => {
    /**
     * WHAT THIS PROVES, AND WHAT IT DOES NOT — stated plainly because my first version of this comment claimed
     * the second thing and the test does not do it.
     *
     * It PROVES the outcome contract: a workspace already attached at this place is answered `already-bound`
     * with the EXISTING connection — one it did not create — and that answer is RECORDED on the attempt. Before
     * R13-04 the recording did not happen, so a later disconnect left this attempt able to bind again.
     *
     * It does NOT reach the duplicate-key recovery branch. I wrote that it did, and it does not: since R12-01
     * the decision's lookup and the unique index use the SAME folded keys, so there is no spelling the index
     * catches that the lookup misses. That branch is now reachable only by a genuine race inside one
     * transaction — which the shared place-document write largely prevents — and I could not construct it
     * deterministically. Rather than dress this test up as covering it, the branch is named as uncovered: its
     * behaviour (refuse `bind-conflicted`, invent nothing) is verified by reading, and the property that
     * matters — no unrecorded claim — is asserted here and in the concurrency test above.
     */
    if (!mongoOn) return;
    await orgStore.for(ORG).collection('grant_connections').insertOne({
      _id: 'other-owner', orgId: ORG, grantId: GRANT_ID, tenantId: TENANT, scope: `/subscriptions/${SUB}`,
      tenantKey: TENANT.toLowerCase(), scopeKey: `/subscriptions/${SUB}`.toLowerCase(),
      generation: 1, state: 'active', authorisedByAttemptId: 'somebody-else', createdAt: new Date(),
    } as never);
    await seedAttempt();

    const out = await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'late1' });
    expect(out).toEqual({ kind: 'already-bound', connectionId: 'other-owner' });
    // …and whatever it answered, it did not claim an unrecorded result.
    const att = await orgStore.for(ORG).collection('express_attempts').findOne({ _id: ATTEMPT } as never) as
      { boundConnectionId?: string } | null;
    expect(att?.boundConnectionId).toBe('other-owner');
  });

  it('the SELECTOR rule holds on every entry point, not just the one a review named', async () => {
    /**
     * `disconnect` and `dependentsOfGrant` put their arguments straight into a Mongo filter with no check —
     * unswept after round 16 fixed the same shape on `attemptId`. Found by my own search, and the second one is
     * the dangerous half: `dependentsOfGrant` answers "would deleting this role break somebody else?", so an
     * operator reaching that filter returns a dependent set nobody asked for.
     *
     * AND IT THROWS RATHER THAN RETURNING EMPTY, which is the design decision worth pinning: an empty dependent
     * list MEANS "nobody else is attached, deleting is safe". Returning `[]` for an id we could not read would
     * produce the one answer this whole design exists to prevent.
     */
    if (!mongoOn) return;
    for (const bad of [{ $ne: null } as never, 123 as never, undefined as never, '' as never, 'has space']) {
      expect(await repo.disconnect(ctx, bad, new Date())).toBe('unusable-input');
    }
    expect(await repo.disconnect(ctx, 'c1', new Date('nope'))).toBe('unusable-input');

    for (const bad of [{ $ne: null } as never, 'not-a-uuid', '', undefined as never,
      // a v4 UUID is a real UUID and still not one THIS codebase could have produced
      '11111111-2222-4333-8444-555555555555']) {
      await expect(repo.dependentsOfGrant(bad)).rejects.toThrow(/grant id/);
    }
    // …and the real, computed id still answers.
    await expect(repo.dependentsOfGrant(GRANT_ID)).resolves.toEqual([]);
  });

  it('R17a: the three tightenings mutation testing caught me shipping unasserted', async () => {
    /**
     * WHY THIS TEST EXISTS, because it is the more useful half of the story. After applying round 17a I ran the
     * mutations, and THREE of the four fixes killed nothing: `resolvePriorResult`'s grammar, `disconnect`'s row
     * validation, and `touchPlaceForBind`'s own instant check. Each would have shipped as a fix with nothing
     * asserting it — the exact shape a later edit reverts silently. The fourth (`toRecord`) was already covered.
     */
    if (!mongoOn) return;

    // (1) A recorded result that IS a string but is not an id this codebase mints. The old check asked only for
    // a non-empty string, so `123` (already tested) caught the type but nothing caught the SHAPE.
    await seedAttempt();
    await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'p1' });
    for (const bad of ['$status', 'has space', 'a'.repeat(65), '_leading']) {
      await orgStore.for(ORG).collection('express_attempts')
        .updateOne({ _id: ATTEMPT } as never, { $set: { boundConnectionId: bad } } as never);
      expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'p2' }))
        .toEqual({ kind: 'refuse', reason: 'attempt-result-unusable' });
    }

    // (2) A connection whose ID is fine but whose ROW is damaged. `disconnect` used to copy `row.grantId`
    // straight into the cross-org projection — the index that answers "would deleting this role break somebody
    // else?" — so a damaged row wrote a damaged grant id into exactly the wrong place.
    await orgStore.for(ORG).collection('grant_connections')
      .updateOne({ _id: 'p1' } as never, { $set: { generation: 'not-a-number' } } as never);
    expect(await repo.disconnect(ctx, 'p1', new Date())).toBe('unusable-input');

    // (3) `touchPlaceForBind` is PUBLIC and writes an instant. `bind` checks its clock first, but a public method
    // that writes must not depend on every caller remembering to — so it is called directly here.
    const placeBefore = await mongo.registryCollection('azure_grant_places')
      .findOne({ tenantKey: TENANT.toLowerCase() } as never);
    await mongo.withTransaction(async (session) => {
      await observations.touchPlaceForBind(TENANT, `/subscriptions/${SUB}`, new Date('nope'), session);
    });
    const placeAfter = await mongo.registryCollection('azure_grant_places')
      .findOne({ tenantKey: TENANT.toLowerCase() } as never);
    // "unchanged", not "absent" — an earlier bind in this same test legitimately wrote this row, and asserting
    // absence would have been a test passing for the wrong reason.
    expect(placeAfter).toEqual(placeBefore);
  });

  it('the INDEXES are created by the APPLICATION, not by this test', async () => {
    /**
     * THE DEFECT THIS PINS, and why neither suite could see it. Nothing in the application called
     * `ensureIndexes` — the only caller was this file's `beforeAll`. So in a real deployment the unique index
     * never existed, and the owner's rule that the whole design rests on — ONE attachment per workspace per
     * place — was enforced nowhere but inside a test. Both suites stayed green precisely BECAUSE the test did
     * the wiring the app did not. CLAUDE.md records this exact class three times already.
     *
     * SO THIS TEST USES A FRESH ORG AND NEVER CALLS `ensureIndexes`. It drives `bind`, the production path, and
     * then asks the database what indexes exist. A test that calls the wiring itself proves nothing about the
     * wiring — that is the whole lesson, and it is why the assertion is on `listIndexes`, not on a return value.
     */
    if (!mongoOn) return;
    const FRESH = 'orgfreshindex';
    const freshCtx = { userId: 'u1', orgId: FRESH, role: 'org-admin', subtreeIds: [FRESH] } as never;
    await orgStore.for(FRESH).collection('grant_connections').deleteMany({} as never);
    await orgStore.for(FRESH).collection('express_attempts').deleteMany({} as never);
    await orgStore.for(FRESH).collection('express_attempts').insertOne({
      _id: 'att-fresh', orgId: FRESH, status: 'open', expiresAt: new Date(Date.now() + 600_000),
      tenantId: TENANT, expectedScope: `/subscriptions/${SUB}`,
      expectedPrincipalObjectId: PRINCIPAL, expectedRoleVersion: 'v3',
    } as never);

    expect((await repo.bind(freshCtx, { attemptId: 'att-fresh', now: new Date(), newConnectionId: 'f1' })).kind)
      .toBe('bind');

    const names = (await orgStore.for(FRESH).collection('grant_connections').listIndexes().toArray())
      .map((i) => i.name);
    expect(names).toContain('orgId_1_tenantKey_1_scopeKey_1');
    // …and the platform-level one the observation path needs.
    const grantIdx = (await mongo.registryCollection('azure_grants').listIndexes().toArray()).map((i) => i.name);
    expect(grantIdx).toContain('tenantKey_1_scopeKey_1');
  });

  it('R16-03: a Mongo OPERATOR in the attempt id never reaches a query', async () => {
    /**
     * `input.attemptId` went straight into the filter, so `{ $ne: null }` was evaluated as an OPERATOR and
     * matched a row the caller never named — a NoSQL-injection primitive at an authorisation boundary. That no
     * HTTP route reaches this method yet is a fact about today, not a property of the method.
     */
    if (!mongoOn) return;
    await seedAttempt();
    for (const bad of [{ $ne: null }, ['a'], 123, undefined, '', 'has space', '../x']) {
      expect(await repo.bind(ctx, { attemptId: bad as never, now: new Date(), newConnectionId: 'inj' }))
        .toEqual({ kind: 'refuse', reason: 'attempt-id-unusable' });
    }
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(0);
  });

  it('R16-03: an unusable clock is refused BEFORE anything is written', async () => {
    /**
     * `now` was written into the place document by `touchPlaceForBind` before any refusal was computed, and
     * returning a refusal does not abort the transaction — so an unusable instant left a mark.
     */
    if (!mongoOn) return;
    await seedAttempt();
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date('nope'), newConnectionId: 'clk' }))
      .toEqual({ kind: 'refuse', reason: 'unusable-instant' });
    expect(await mongo.registryCollection('azure_grant_places')
      .countDocuments({ tenantKey: TENANT.toLowerCase(), lastBindAt: { $exists: true } } as never)).toBe(0);
  });

  it('R16-03: a stored CONNECTION in an unreadable shape is refused, not crashed through', async () => {
    /**
     * A stored row is a document, not an instance of its declared type. A connection with `tenantId: 123`
     * reached `decideBinding` and died on `.toLowerCase is not a function` — inside the transaction and after
     * the place write, which is not a safe way to fail.
     */
    if (!mongoOn) return;
    await orgStore.for(ORG).collection('grant_connections').insertOne({
      _id: 'bad1', orgId: ORG, grantId: GRANT_ID, tenantId: 123, scope: `/subscriptions/${SUB}`,
      tenantKey: TENANT.toLowerCase(), scopeKey: `/subscriptions/${SUB}`.toLowerCase(),
      generation: 1, state: 'active', authorisedByAttemptId: 'x', createdAt: new Date(),
    } as never);
    await seedAttempt();
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'sr1' }))
      .toEqual({ kind: 'refuse', reason: 'stored-record-unusable' });
  });

  it('R16-03: a stored GRANT in an unreadable shape is refused, never silently dropped', async () => {
    /**
     * Dropping it would answer "no grant here", which reads to the customer as "your deployment has not run
     * yet" — the wrong thing to say about a grant that IS recorded and IS corrupt.
     */
    if (!mongoOn) return;
    await mongo.registryCollection('azure_grants')
      .updateOne({ _id: GRANT_ID } as never, { $set: { principalObjectId: 42 } } as never);
    await seedAttempt();
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'sg1' }))
      .toEqual({ kind: 'refuse', reason: 'stored-record-unusable' });
  });

  it('R16-02: a stored SCOPE we cannot canonicalise is our record being wrong', async () => {
    if (!mongoOn) return;
    await seedAttempt({ expectedScope: 'nonsense' });
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'sc1' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-record-unusable' });
  });

  it('R14-03: an unrecognised connection state is an incident, not a revocation', async () => {
    /**
     * "Not active ⇒ revoked" was a statement about the TypeScript union, not about what a Mongo document can
     * hold. A row whose state is unrecognised — or absent — was reported as a disconnect that may never have
     * happened, which sends an operator looking for the wrong event.
     */
    if (!mongoOn) return;
    await seedAttempt();
    await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'u1' });
    await orgStore.for(ORG).collection('grant_connections')
      .updateOne({ _id: 'u1' } as never, { $set: { state: 'broken' } } as never);
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'u2' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-result-unusable' });
  });

  it('R14: an EXPIRED attempt is not handed a terminal answer it never recorded', async () => {
    /**
     * `decideBinding` answers `already-bound` before it looks at status or expiry — deliberately, so a customer
     * retrying after an uncertain result gets their connection. But the server-clock predicate leaves an EXPIRED
     * attempt unconsumed, and returning `already-bound` anyway claims a terminal answer nothing wrote down.
     */
    if (!mongoOn) return;
    await seedAttempt();
    await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'x1' });

    await orgStore.for(ORG).collection('express_attempts').deleteMany({ _id: 'att-x' } as never);
    await orgStore.for(ORG).collection('express_attempts').insertOne({
      _id: 'att-x', orgId: ORG, status: 'open', expiresAt: new Date(Date.now() - 1000),
      tenantId: TENANT, expectedScope: `/subscriptions/${SUB}`,
      expectedPrincipalObjectId: PRINCIPAL, expectedRoleVersion: 'v3',
    } as never);
    expect(await repo.bind(ctx, { attemptId: 'att-x', now: new Date(), newConnectionId: 'x2' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-expired' });
  });

  it('R13-05: a MISSING result is an incident, not a revocation', async () => {
    /**
     * Every outcome other than `active` used to become `attempt-result-revoked`, so an attempt pointing at a row
     * that is simply not there told the operator a disconnect had happened. Missing authoritative state is an
     * integrity incident and the surface reporting it has to say something else.
     */
    if (!mongoOn) return;
    await seedAttempt();
    await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'm1' });
    await orgStore.for(ORG).collection('grant_connections').deleteMany({ _id: 'm1' } as never);
    expect(await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'm2' }))
      .toEqual({ kind: 'refuse', reason: 'attempt-result-missing' });
  });

  it('R12-04: replaying an attempt whose connection was disconnected says SO, never hands over another', async () => {
    /**
     * Executed by the reviewer: attempt A bound C1; C1 was disconnected; a different attempt created C2;
     * replaying A returned `already-bound: C2`. No exception was raised, so the `boundConnectionId` read I had
     * put in the duplicate-key catch never ran. The attempt's own durable result is now read on the ordinary
     * path, and a revoked one is stated rather than substituted.
     */
    if (!mongoOn) return;
    await seedAttempt();
    expect((await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'r1' })).kind).toBe('bind');
    expect(await repo.disconnect(ctx, 'r1', new Date())).toBe('revoked');

    // Another attempt attaches at the same place — legitimately, since the first was disconnected.
    await orgStore.for(ORG).collection('express_attempts').deleteMany({ _id: 'att-3' } as never);
    await orgStore.for(ORG).collection('express_attempts').insertOne({
      _id: 'att-3', orgId: ORG, status: 'open', expiresAt: new Date(Date.now() + 600_000),
      tenantId: TENANT, expectedScope: `/subscriptions/${SUB}`,
      expectedPrincipalObjectId: PRINCIPAL, expectedRoleVersion: 'v3',
    } as never);
    expect((await repo.bind(ctx, { attemptId: 'att-3', now: new Date(), newConnectionId: 'r2' })).kind).toBe('bind');

    // Now the replay of the FIRST attempt. It must not be told r2 is its result.
    const replay = await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'r3' });
    expect(replay).toEqual({ kind: 'refuse', reason: 'attempt-result-revoked' });
  });

  it('a retry after an uncertain result returns the SAME connection, never a second one', async () => {
    if (!mongoOn) return;
    await seedAttempt();
    const first = await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'c4' });
    expect(first.kind).toBe('bind');

    // The customer clicks again with the same attempt — which is now consumed, exactly as an unacknowledged
    // success looks from outside.
    const again = await repo.bind(ctx, {
      attemptId: ATTEMPT, now: new Date(), newConnectionId: 'c5',
    });
    expect(again).toEqual({ kind: 'already-bound', connectionId: 'c4' });
    expect(await orgStore.for(ORG).collection('grant_connections').countDocuments({} as never)).toBe(1);
  });

  describe('disconnect — our record only, and both rows move together', () => {
    it('revokes, bumps the generation, and mirrors to the platform index in ONE commit', async () => {
      /**
       * The generation matters as much as the state: work already issued under generation N must stay
       * recognisable as stale, and a state flag alone cannot do that — a reconnect would return the row to
       * `active` and the old work would look current again (R6-06).
       */
      if (!mongoOn) return;
      await seedAttempt();
      await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'd1' });

      expect(await repo.disconnect(ctx, 'd1', new Date())).toBe('revoked');

      const row = await orgStore.for(ORG).collection('grant_connections').findOne({ _id: 'd1' } as never) as
        { state?: string; generation?: number } | null;
      expect(row?.state).toBe('revoked');
      expect(row?.generation).toBe(2);
      // …and the cross-org question no longer counts it, which is the whole point of mirroring.
      const deps = await repo.dependentsOfGrant(GRANT_ID);
      expect(deps.filter((d) => d.state === 'active')).toHaveLength(0);
    });

    it('a second disconnect is not-found rather than a second revoke', async () => {
      if (!mongoOn) return;
      await seedAttempt();
      await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'd2' });
      expect(await repo.disconnect(ctx, 'd2', new Date())).toBe('revoked');
      expect(await repo.disconnect(ctx, 'd2', new Date())).toBe('not-found');
      const row = await orgStore.for(ORG).collection('grant_connections').findOne({ _id: 'd2' } as never) as
        { generation?: number } | null;
      expect(row?.generation).toBe(2); // not 3 — a no-op must not look like work
    });

    it('REPAIRS a missing projection instead of refusing — the trade I had backwards', async () => {
      /**
       * My first version ABORTED when the index row was absent, reasoning that continuing ratifies a drift. A
       * reviewer showed what that actually buys: the rollback leaves the connection ACTIVE and the projection
       * still missing — the same undercount, now with a customer who cannot revoke. Refusing preserved the
       * invariant by keeping access alive (R10-01).
       *
       * So local revocation SUCCEEDS and the row is reconstructed from the authoritative connection — with every
       * field, not a bare `{state}` upsert that would leave an unusable row.
       */
      if (!mongoOn) return;
      await seedAttempt();
      await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'd3' });
      await mongo.registryCollection('grant_connections_index').deleteOne({ _id: 'd3' } as never);

      expect(await repo.disconnect(ctx, 'd3', new Date())).toBe('revoked');

      const row = await orgStore.for(ORG).collection('grant_connections').findOne({ _id: 'd3' } as never) as
        { state?: string } | null;
      expect(row?.state).toBe('revoked');
      // …and the projection is back, USABLE — grant and org present, not just a state flag.
      const rebuilt = await mongo.registryCollection('grant_connections_index').findOne({ _id: 'd3' } as never) as
        { grantId?: string; orgId?: string; state?: string } | null;
      expect(rebuilt).toMatchObject({ grantId: GRANT_ID, orgId: ORG, state: 'revoked' });
    });

    it('answers not-found for an unknown id — the driver return shape is PINNED, not guessed', async () => {
      /**
       * `res?.value ?? res` looked defensive and was a latent bug: with a metadata-returning driver a no-match is
       * `{ value: null, ok: 1 }`, whose envelope is TRUTHY — so `not-found` would never be returned, and a
       * disconnect could report success having matched nothing (R10-03). `includeResultMetadata: false` is now
       * explicit rather than inherited from whichever driver happens to be installed.
       */
      if (!mongoOn) return;
      expect(await repo.disconnect(ctx, 'no-such-connection', new Date())).toBe('not-found');
    });

    it('after a disconnect the workspace can attach again at the same place', async () => {
      // The partial unique index covers only ACTIVE rows, so a revoked one does not reserve the key forever.
      if (!mongoOn) return;
      await seedAttempt();
      await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'd4' });
      await repo.disconnect(ctx, 'd4', new Date());

      await seedAttempt(); // a FRESH authorisation — a disconnect never re-opens the consumed one
      const again = await repo.bind(ctx, {
        attemptId: ATTEMPT, now: new Date(), newConnectionId: 'd5',
      });
      expect(again).toEqual({ kind: 'bind', grantId: GRANT_ID, orgId: ORG });
      const active = await repo.dependentsOfGrant(GRANT_ID);
      expect(active.filter((d) => d.state === 'active').map((d) => d.connectionId)).toEqual(['d5']);
    });
  });
  describe('grant observation — ordering and identity against a real database (round 11)', () => {
    /**
     * Every case here is a counterexample the second model EXECUTED against the pure functions on 2026-09-08. They
     * are repeated against a real replica set because the fixes are in the PERSISTENCE — a watermark document, an
     * upsert pipeline, and a key the query has to agree with — and none of that is reachable from a unit test.
     */
    /**
     * These start from an EMPTY place, unlike the binding cases above. The outer `beforeEach` seeds a grant at
     * `now`, which sets this place's watermark to now — and every case here is about ORDERING, so it would be
     * refused as stale before it began. That refusal is the mechanism working; the fixture just has to get out
     * of its way.
     */
    beforeEach(async () => {
      if (!mongoOn) return;
      await mongo.registryCollection('azure_grants').deleteMany({ tenantKey: TENANT.toLowerCase() } as never);
      await mongo.registryCollection('azure_grant_places').deleteMany({ tenantKey: TENANT.toLowerCase() } as never);
    });

    it('R11-02: a late-arriving OLDER observation cannot resurrect a grant a newer one found gone', async () => {
      if (!mongoOn) return;
      const t10 = new Date(Date.now() - 30_000);
      const t30 = new Date(Date.now() - 10_000);
      const t20 = new Date(Date.now() - 20_000);

      await seedGrant(`/subscriptions/${SUB}`, t10);                       // present at 10
      const empty = await observations.recordObservation(                   // complete, EMPTY, at 30
        { tenantId: TENANT, scope: `/subscriptions/${SUB}` }, { kind: 'complete', grants: [] }, t30,
      );
      expect(empty).toEqual({ kind: 'reconciled', present: 0, markedAbsent: 1 });

      // …and now the delayed older look at 20 arrives. Before the place watermark it passed the per-row fence and
      // brought the grant back; an empty observation writes no row, so it had left nothing to compare against.
      const late = await observations.recordObservation(
        { tenantId: TENANT, scope: `/subscriptions/${SUB}` },
        { kind: 'complete', grants: [{ tenantId: TENANT, scope: `/subscriptions/${SUB}`, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE_DEF, roleVersion: 'v3' }] },
        t20,
      );
      expect(late).toEqual({ kind: 'no-write', reason: 'stale-observation' });
      expect(await observations.candidatesFor(TENANT, `/subscriptions/${SUB}`)).toEqual([]);
    });

    it('R11-04: a grant written under one spelling is FOUND under another', async () => {
      if (!mongoOn) return;
      const rg = `/subscriptions/${SUB}/resourceGroups/Dev`;
      await seedGrant(rg);
      // The customer's portal shows `Dev`; a later look, an attempt, or a bind may spell it `dev`. One row.
      const found = await observations.candidatesFor(TENANT, `/subscriptions/${SUB}/resourcegroups/dev/`);
      expect(found).toHaveLength(1);
      expect(found[0].grantId).toBe(grantAssignmentName({
        tenantId: TENANT, scope: rg, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE_DEF,
      }));
      // …and an observation at the other spelling reconciles the SAME row rather than creating a second.
      await seedGrant(`/subscriptions/${SUB}/RESOURCEGROUPS/dev`);
      expect(await mongo.registryCollection('azure_grants')
        .countDocuments({ tenantKey: TENANT.toLowerCase() } as never)).toBe(1);
    });

    it('R11-06: a coordinate that looks like an aggregation field path never becomes one', async () => {
      if (!mongoOn) return;
      // Refused before the pipeline; and the pipeline itself now wraps supplied strings in `$literal`, so neither
      // half depends on the other.
      const out = await observations.recordObservation(
        { tenantId: TENANT, scope: `/subscriptions/${SUB}` },
        { kind: 'complete', grants: [{ tenantId: TENANT, scope: `/subscriptions/${SUB}`, principalObjectId: PRINCIPAL, roleDefinitionId: '$scope', roleVersion: '$roleVersion' }] },
        new Date(),
      );
      expect(out).toEqual({ kind: 'no-write', reason: 'unreadable-grant' });
      expect(await mongo.registryCollection('azure_grants')
        .countDocuments({ tenantKey: TENANT.toLowerCase() } as never)).toBe(0);
    });

    it('R11-06b: and a `$`-string that IS a legal value is stored literally, not evaluated', async () => {
      /**
       * The test above proves the coordinate is REFUSED — which, as the reviewer pointed out, means it never
       * reaches the pipeline and therefore proves nothing about `$literal`. `roleVersion` is deliberately not a
       * coordinate: it is our reading of the role's contents and any string is legal, so it is the value that
       * actually travels into the update. Without `$literal`, Mongo would resolve `$scope` as a field path and
       * store the document's scope instead of what was observed.
       */
      await observations.recordObservation(
        { tenantId: TENANT, scope: `/subscriptions/${SUB}` },
        { kind: 'complete', grants: [{ tenantId: TENANT, scope: `/subscriptions/${SUB}`, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE_DEF, roleVersion: '$scope' }] },
        new Date(),
      );
      const row = await mongo.registryCollection('azure_grants')
        .findOne({ tenantKey: TENANT.toLowerCase() } as never) as { roleVersion?: string } | null;
      expect(row?.roleVersion).toBe('$scope');
    });

    it('R12: a grant with NO place row is not erased by an observation older than it', async () => {
      /**
       * The bootstrap case the reviewer reproduced: a grant written before this mechanism existed, or restored
       * from a backup, has no watermark row — and an OLD empty observation was accepted and marked it absent.
       * The watermark is now DERIVED from the rows themselves when the place row is missing.
       */
      await seedGrant(`/subscriptions/${SUB}`, new Date(Date.now() - 10_000));
      await mongo.registryCollection('azure_grant_places')
        .deleteMany({ tenantKey: TENANT.toLowerCase() } as never);   // the place row never existed

      const older = await observations.recordObservation(
        { tenantId: TENANT, scope: `/subscriptions/${SUB}` }, { kind: 'complete', grants: [] },
        new Date(Date.now() - 60_000),
      );
      expect(older).toEqual({ kind: 'no-write', reason: 'stale-observation' });
      expect(await observations.candidatesFor(TENANT, `/subscriptions/${SUB}`)).toHaveLength(1);
    });

    it('R12-02: the place write always MODIFIES, so the conflict it exists for is guaranteed', async () => {
      /**
       * `$set` of a value the document already held leaves it unmodified, and an unmodified document takes no
       * write lock — so two same-instant binds produced no conflict at all. A counter always changes.
       */
      const at = new Date();
      await seedGrant(`/subscriptions/${SUB}`, at);
      const before = await mongo.registryCollection('azure_grant_places')
        .findOne({ tenantKey: TENANT.toLowerCase() } as never) as { revision?: number } | null;
      await seedGrant(`/subscriptions/${SUB}`, new Date(at.getTime() + 1000));
      const after = await mongo.registryCollection('azure_grant_places')
        .findOne({ tenantKey: TENANT.toLowerCase() } as never) as { revision?: number } | null;
      expect((after?.revision ?? 0)).toBeGreaterThan(before?.revision ?? 0);

      /**
       * AND THE BIND PATH, which this test did not touch — the reviewer pointed out it exercised two
       * OBSERVATIONS and therefore proved nothing about the write `bind` makes. That write is the whole
       * serialisation mechanism, so it is the one that most needs pinning.
       */
      await seedAttempt();
      await repo.bind(ctx, { attemptId: ATTEMPT, now: new Date(), newConnectionId: 'rev1' });
      const afterBind = await mongo.registryCollection('azure_grant_places')
        .findOne({ tenantKey: TENANT.toLowerCase() } as never) as { revision?: number } | null;
      expect((afterBind?.revision ?? 0)).toBeGreaterThan(after?.revision ?? 0);
    });

    it('a grant row with an unrecognised STATE stops the look, rather than lingering unseen', async () => {
      /**
       * Found by my own recorded sweep rather than by the reviewer, and its quietness is the point: such a row
       * is invisible to `markAbsent` (which matches `present`) AND to `candidatesFor` (which queries `present`),
       * so it would sit unreconciled and unreported for as long as it existed.
       */
      if (!mongoOn) return;
      await seedGrant();
      await mongo.registryCollection('azure_grants')
        .updateOne({ tenantKey: TENANT.toLowerCase() } as never, { $set: { state: 'weird' } } as never);
      await expect(observations.recordObservation(
        { tenantId: TENANT, scope: `/subscriptions/${SUB}` }, { kind: 'complete', grants: [] }, new Date(),
      )).rejects.toThrow();
    });

    it('an unusable instant writes nothing, rather than silently disabling the ordering', async () => {
      if (!mongoOn) return;
      const out = await observations.recordObservation(
        { tenantId: TENANT, scope: `/subscriptions/${SUB}` }, { kind: 'complete', grants: [] }, new Date('nope'),
      );
      expect(out).toEqual({ kind: 'no-write', reason: 'unusable-instant' });
    });
  });
});
