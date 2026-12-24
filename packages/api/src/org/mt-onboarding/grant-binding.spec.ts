import {
  decideBinding, observeRoleDeletionDependents,
  type AttemptRecord, type ConnectionRecord, type GrantRecord, type AttemptStatus,
} from './grant-binding';

/**
 * Attaching ONE workspace to a SHARED grant — and every refusal a review produced a counterexample for.
 *
 * The owner chose `PAYLAŞIMLI` on 2026-09-08: two of our customers may connect the same Azure subscription. That
 * makes "who is attached to what" a question with more than one right answer, and every case below is a way to
 * get it wrong that a second-model round actually found rather than one I imagined.
 */

const SUB = '11111111-2222-3333-4444-555555555555';
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const PRINCIPAL = '99999999-8888-7777-6666-555555555555';
const SCOPE = `/subscriptions/${SUB}/resourceGroups/Dev`;
const NOW = new Date('2026-09-08T12:00:00.000Z');

const attempt = (over: Partial<AttemptRecord> = {}): AttemptRecord => ({
  attemptId: 'att-1', orgId: 'orgA', status: 'open',
  expiresAt: new Date(NOW.getTime() + 60_000),
  tenantId: TENANT, expectedScope: SCOPE,
  expectedPrincipalObjectId: PRINCIPAL, expectedRoleVersion: 'v3', ...over,
});

const grant = (over: Partial<GrantRecord> = {}): GrantRecord => ({
  grantId: 'grant-1', tenantId: TENANT, scope: SCOPE,
  principalObjectId: PRINCIPAL, roleVersion: 'v3', ...over,
});

const connection = (over: Partial<ConnectionRecord> = {}): ConnectionRecord => ({
  connectionId: 'conn-1', orgId: 'orgA', grantId: 'grant-1',
  tenantId: TENANT, scope: SCOPE, generation: 1, state: 'active', ...over,
});

const decide = (over: Partial<Parameters<typeof decideBinding>[0]> = {}) =>
  decideBinding({ attempt: attempt(), candidates: [grant()], existing: null, actingOrgId: 'orgA', now: NOW, ...over });

describe('decideBinding — the happy attachment', () => {
  it('binds when the attempt is open, unexpired, and the grant is the one it asked for', () => {
    expect(decide()).toEqual({ kind: 'bind', grantId: 'grant-1', orgId: 'orgA' });
  });
});

describe('decideBinding — an attempt is never a selector', () => {
  it('REFUSES an attempt issued to a different workspace, whatever else is true', () => {
    /**
     * The central rule. Holding an attempt — copied, replayed, or simply found — must not let a caller act for a
     * workspace it was not issued to. A shared grant makes this reachable: two of our customers are legitimately
     * in the same subscription, so "I have a valid-looking attempt" cannot be the thing that decides.
     */
    expect(decide({ actingOrgId: 'orgB' })).toEqual({ kind: 'refuse', reason: 'attempt-belongs-to-another-workspace' });
  });

  it('…and refuses BEFORE it would reveal that a connection exists', () => {
    // Checking ownership after the idempotent-replay branch would answer a foreign caller with a real
    // connectionId — a disclosure produced by ordering alone.
    expect(decide({ actingOrgId: 'orgB', existing: connection() }))
      .toEqual({ kind: 'refuse', reason: 'attempt-belongs-to-another-workspace' });
  });

  it('…and tells a foreign caller NOTHING about the attempt state — not even that it expired', () => {
    /**
     * The ordering test, written after a mutation exposed that my first one did not check what its comment
     * claimed. Move the ownership check below the attempt checks and a foreign caller is answered
     * `attempt-expired` — which confirms an attempt they do not own exists and says how far along it is. The
     * refusal must be the same one whatever else is wrong.
     */
    for (const over of [
      { attempt: attempt({ orgId: 'orgA', status: 'cancelled' as const }) },
      { attempt: attempt({ orgId: 'orgA', expiresAt: new Date(NOW.getTime() - 1) }) },
      { candidates: [] },
      { candidates: [grant({ roleVersion: 'v9' })] },
    ]) {
      expect(decide({ actingOrgId: 'orgB', ...over }))
        .toEqual({ kind: 'refuse', reason: 'attempt-belongs-to-another-workspace' });
    }
  });

  it('…and refuses a connection handed in that belongs to someone else, even from our own caller', () => {
    // A caller bug, not an attack. A pure function is the cheapest place to stop it.
    expect(decide({ existing: connection({ orgId: 'orgB' }) }))
      .toEqual({ kind: 'refuse', reason: 'attempt-belongs-to-another-workspace' });
  });
});

describe('decideBinding — a retry gets what it already has', () => {
  it('returns the EXISTING connection rather than creating a second one', () => {
    /**
     * The uncertain-write case: the bind landed, the answer did not arrive, the customer clicks again. Judging
     * the attempt first would answer "attempt already consumed", which is true and useless — the customer would
     * be told an error about something that had in fact succeeded.
     */
    expect(decide({ attempt: attempt({ status: 'consumed' }), existing: connection() }))
      .toEqual({ kind: 'already-bound', connectionId: 'conn-1' });
  });

  it('…and an UNRELATED connection is NOT "already bound" — the counterexample a review executed', () => {
    /**
     * My first version checked ownership and `active` and nothing else, so ANY live connection in the workspace
     * answered `already-bound` — including one at a different subscription, against a CANCELLED attempt, with no
     * candidates at all. That is a false success, which is worse than a refusal because nothing downstream looks
     * again (R8-01). The connection now carries its own tenant and scope and both must match.
     */
    expect(decide({
      attempt: attempt({ status: 'cancelled' }),
      candidates: [],
      existing: connection({ scope: `/subscriptions/${SUB}/resourceGroups/Somewhere-Else` }),
    })).toEqual({ kind: 'refuse', reason: 'attempt-not-open' });

    expect(decide({ existing: connection({ tenantId: '12345678-1234-1234-1234-123456789abc' }) }).kind).toBe('bind');
  });

  it('…and a REVOKED connection is not "already bound" — it is a fresh attachment', () => {
    // A disconnected workspace reconnecting must go through the attempt again; returning the dead record would
    // resurrect a connection whose generation was already fenced.
    expect(decide({ existing: connection({ state: 'revoked' }) }))
      .toEqual({ kind: 'bind', grantId: 'grant-1', orgId: 'orgA' });
  });
});

describe('decideBinding — a dead attempt cannot bind', () => {
  it.each<AttemptStatus>(['consumed', 'expired', 'cancelled', 'superseded'])('refuses status %s', (status) => {
    expect(decide({ attempt: attempt({ status }) })).toEqual({ kind: 'refuse', reason: 'attempt-not-open' });
  });

  it('refuses an attempt whose deadline has passed, EVEN while its status still says open', () => {
    /**
     * Expiry is evaluated here rather than trusted to a sweeper. `status: 'open'` plus a lagging expiry worker is
     * exactly how a dead attempt completes — the review made this point about the durable filter, and it is
     * equally true of the decision.
     */
    expect(decide({ attempt: attempt({ expiresAt: new Date(NOW.getTime() - 1) }) }))
      .toEqual({ kind: 'refuse', reason: 'attempt-expired' });
  });

  it('an UNREADABLE instant refuses — a bare comparison would let it BIND', () => {
    /**
     * `NaN <= NaN` is false, so an `Invalid Date` sails past `expiresAt <= now` and binds. A review executed both
     * halves: an attempt with an unreadable expiry, and a caller with an unreadable clock. A declared `Date` type
     * is erased at runtime and says nothing about the value inside it (R8-05).
     */
    expect(decide({ attempt: attempt({ expiresAt: new Date('nonsense') }) }))
      .toEqual({ kind: 'refuse', reason: 'attempt-unusable-instant' });
    expect(decide({ now: new Date('nonsense') }))
      .toEqual({ kind: 'refuse', reason: 'attempt-unusable-instant' });
    // …and the runtime-erased cases a type does not stop.
    expect(decide({ attempt: attempt({ expiresAt: undefined as never }) }))
      .toEqual({ kind: 'refuse', reason: 'attempt-unusable-instant' });
    expect(decide({ attempt: attempt({ expiresAt: 1757332800000 as never }) }))
      .toEqual({ kind: 'refuse', reason: 'attempt-unusable-instant' });
  });

  it('and the boundary is exact: expiring AT now is expired, one millisecond later is not', () => {
    expect(decide({ attempt: attempt({ expiresAt: new Date(NOW.getTime()) }) }))
      .toEqual({ kind: 'refuse', reason: 'attempt-expired' });
    expect(decide({ attempt: attempt({ expiresAt: new Date(NOW.getTime() + 1) }) }).kind).toBe('bind');
  });
});

describe('decideBinding — ambiguity is refused, never resolved', () => {
  it('refuses TWO candidates rather than taking the first', () => {
    /**
     * The customer deployed at two scopes, which they are entitled to do. Choosing for them would attach a
     * subscription nobody picked — and "first discovered" makes the answer depend on enumeration order.
     */
    expect(decide({ candidates: [grant(), grant({ grantId: 'grant-2', scope: `/subscriptions/${SUB}` })] }))
      .toEqual({ kind: 'refuse', reason: 'ambiguous-candidates' });
  });

  it('…and refuses ZERO under its OWN name, because it is a different situation', () => {
    /**
     * These two used to share `ambiguous-candidates`, and I had written that the collapse was deliberate. Wiring
     * the candidates to the observation store overturned it: zero is now the ORDINARY state — nothing observed at
     * this place yet — while two means real drift in the customer's directory. A surface that reports "ambiguous"
     * to a customer whose deployment simply has not run yet describes a conflict that does not exist.
     */
    expect(decide({ candidates: [] })).toEqual({ kind: 'refuse', reason: 'no-candidate-grant' });
  });
});

describe('decideBinding — the grant must be the one the attempt asked for', () => {
  it('refuses a different tenant', () => {
    expect(decide({ candidates: [grant({ tenantId: '12345678-1234-1234-1234-123456789abc' })] }))
      .toEqual({ kind: 'refuse', reason: 'grant-tenant-mismatch' });
  });

  it('refuses a different scope — the server-recorded one is what counts', () => {
    // Never a scope supplied by a callback or read off a tag: that is data the customer authored.
    expect(decide({ candidates: [grant({ scope: `/subscriptions/${SUB}/resourceGroups/Prod` })] }))
      .toEqual({ kind: 'refuse', reason: 'grant-scope-mismatch' });
  });

  it('…but ACCEPTS the same scope spelled the way Azure would also accept it', () => {
    // Refusing a case difference would make the shared model fail for a reason the customer cannot see.
    expect(decide({ candidates: [grant({ scope: `/Subscriptions/${SUB.toUpperCase()}/resourcegroups/dev/` })] }).kind)
      .toBe('bind');
  });

  it('refuses a recreated automation identity', () => {
    expect(decide({ candidates: [grant({ principalObjectId: '00000000-1111-2222-3333-444444444444' })] }))
      .toEqual({ kind: 'refuse', reason: 'grant-principal-mismatch' });
  });

  it('refuses a role version that drifted under us', () => {
    /**
     * The permission set changed between issuing the attempt and the click. Attaching anyway would give this
     * workspace a grant it never reviewed — and under sharing, one workspace's upgrade must not silently rewrite
     * what everyone else is attached to.
     */
    expect(decide({ candidates: [grant({ roleVersion: 'v4' })] }))
      .toEqual({ kind: 'refuse', reason: 'grant-role-version-mismatch' });
  });

  it('and GUID case never decides anything', () => {
    expect(decide({
      attempt: attempt({ tenantId: TENANT.toUpperCase(), expectedPrincipalObjectId: PRINCIPAL.toUpperCase() }),
    }).kind).toBe('bind');
  });
});

describe('observeRoleDeletionDependents — the hazard the owner PAYLAŞIMLI answer created', () => {
  const observe = (over: Partial<Parameters<typeof observeRoleDeletionDependents>[0]> = {}) =>
    observeRoleDeletionDependents({
      grantId: 'grant-1', connections: [connection()], disconnectingConnectionId: 'conn-1', ...over,
    });

  it('reports NONE OBSERVED when this was the last connection to the grant', () => {
    expect(observe()).toEqual({ kind: 'none-observed' });
  });

  it('reports the DEPENDENTS while another workspace is still attached', () => {
    /**
     * Under exclusive ownership, "delete the role in your cloud to fully revoke" was correct. Under sharing it is
     * dangerous advice: following it breaks another of our customers, in their own subscription, with no warning.
     */
    expect(observe({ connections: [connection(), connection({ connectionId: 'conn-2', orgId: 'orgB' })] }))
      .toEqual({ kind: 'other-active-connections-observed', count: 1 });
  });

  it('is INCONCLUSIVE when the disconnecting connection is not in the snapshot at all', () => {
    /**
     * The counterexample a review EXECUTED against my first version: an empty list, and a disconnect target that
     * was not in the list, both returned `true` from a boolean called `mayAdviseRoleDeletion`. Both look
     * identical to "safe" at the call site, and a name warning about misuse does not stop that.
     */
    expect(observe({ connections: [] })).toEqual({ kind: 'inconclusive', why: 'disconnecting-connection-absent' });
    expect(observe({ connections: [connection({ connectionId: 'conn-9' })] }))
      .toEqual({ kind: 'inconclusive', why: 'disconnecting-connection-absent' });
  });

  it('ignores REVOKED neighbours and connections to a DIFFERENT grant', () => {
    expect(observe({
      connections: [
        connection(),
        connection({ connectionId: 'conn-2', orgId: 'orgB', state: 'revoked' }),
        connection({ connectionId: 'conn-3', orgId: 'orgC', grantId: 'grant-9' }),
      ],
    })).toEqual({ kind: 'none-observed' });
  });
});
