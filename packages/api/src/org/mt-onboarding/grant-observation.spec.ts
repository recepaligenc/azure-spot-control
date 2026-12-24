import { decideObservation, type ObservedGrant, type StoredGrantSummary } from './grant-observation';
import { grantAssignmentName, grantKeyOf } from './grant-identity';

/**
 * What one look at a customer's Azure permits us to write down.
 *
 * THE PROPERTY WORTH TESTING HARDEST is not that a grant is recorded — it is that a FAILED look records nothing.
 * Marking a grant absent stops it being a candidate, so if a throttled read could pass as "we looked and found
 * nothing", every customer's connection would break the first time Azure was slow. Several tests below exist only
 * to make that impossible to regress quietly.
 */

const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SUB = '11111111-2222-3333-4444-555555555555';
const SCOPE = `/subscriptions/${SUB}`;
const PRINCIPAL = '99999999-8888-7777-6666-555555555555';
const ROLE_DEF = `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${SUB}`;

const seen = (over: Partial<ObservedGrant> = {}): ObservedGrant => ({
  tenantId: TENANT, scope: SCOPE, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE_DEF, roleVersion: 'v3', ...over,
});
const KEY = grantKeyOf(TENANT, SCOPE)!;
const ID = grantAssignmentName({ tenantId: TENANT, scope: SCOPE, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE_DEF });

const decide = (over: {
  grants?: readonly ObservedGrant[]; stored?: readonly StoredGrantSummary[]; partial?: string; scope?: string;
} = {}) => decideObservation({
  place: { tenantId: TENANT, scope: over.scope ?? SCOPE },
  observation: over.partial !== undefined
    ? { kind: 'partial', reason: over.partial }
    : { kind: 'complete', grants: over.grants ?? [seen()] },
  stored: over.stored ?? [],
});

describe('a failed look is not an empty place', () => {
  it('writes NOTHING for a partial observation, even one carrying grants', () => {
    expect(decide({ partial: 'throttled', grants: [seen()] }))
      .toEqual({ kind: 'no-write', reason: 'incomplete-observation' });
  });

  it('…and above all does not mark a stored grant absent because the read failed', () => {
    /**
     * This is the failure the whole module is shaped around. A throttled read that reached here as "complete with
     * nothing" would delete every customer's grant from our view, and each of them would then be told their
     * connection is broken — by our own timeout, not by anything they did.
     */
    const plan = decide({ partial: 'timeout', stored: [{ grantId: ID, state: 'present' }] });
    expect(plan).toEqual({ kind: 'no-write', reason: 'incomplete-observation' });
  });

  it('an UNREADABLE grant refuses the whole look, rather than being skipped past', () => {
    /**
     * The reader hands us only assignments held by OUR identity, so one we cannot parse is not noise to step
     * over — it is evidence we do not understand this place. Skipping it would mark its row absent, which is the
     * same failure arriving through a side door. Note the readable grant beside it is NOT written either.
     */
    for (const broken of [
      seen({ principalObjectId: 'not-a-guid' }),
      seen({ roleDefinitionId: '   ' }),
      seen({ roleVersion: '' }),
      seen({ roleVersion: undefined as never }),
    ]) {
      expect(decide({ grants: [seen({ principalObjectId: '00000000-1111-2222-3333-444444444444' }), broken] }))
        .toEqual({ kind: 'no-write', reason: 'unreadable-grant' });
    }
  });
});

describe('a COMPLETE look reconciles the whole place', () => {
  it('records what is there, with the id COMPUTED rather than supplied', () => {
    const plan = decide({ grants: [seen()] });
    expect(plan.kind).toBe('reconcile');
    if (plan.kind !== 'reconcile') return;
    expect(plan.upsert).toEqual([{
      grantId: ID, tenantId: TENANT, scope: SCOPE, principalObjectId: PRINCIPAL,
      roleDefinitionId: ROLE_DEF, roleVersion: 'v3',
      // BOTH spellings: the display one the customer recognises, and the keys the name was hashed from (R11-04).
      tenantKey: KEY.tenantKey, scopeKey: KEY.scopeKey,
    }]);
    expect(plan.place).toEqual(KEY);
    // There is nowhere to pass an id, and that absence is the security property: a customer's administrator owns
    // their directory and may name a role assignment anything, so a key taken from Azure would be one they aim.
    expect(Object.keys(seen())).not.toContain('grantId');
  });

  it('two spellings of one place produce ONE id — the property the shared row rests on', () => {
    const a = decide({ grants: [seen()] });
    const b = decide({ scope: `/Subscriptions/${SUB.toUpperCase()}/`, grants: [seen({ scope: `/subscriptions/${SUB}/` })] });
    expect(a.kind === 'reconcile' && a.upsert[0].grantId).toBe(ID);
    expect(b.kind === 'reconcile' && b.upsert[0].grantId).toBe(ID);
  });

  it('marks a stored grant ABSENT when a complete look no longer returns it', () => {
    // The real deletion case: an administrator removed the assignment. Absence is a set difference, never an age.
    const plan = decide({ grants: [], stored: [{ grantId: ID, state: 'present' }] });
    expect(plan).toEqual({ kind: 'reconcile', place: KEY, upsert: [], markAbsent: [ID] });
  });

  it('does not re-mark one that is ALREADY absent', () => {
    const plan = decide({ grants: [], stored: [{ grantId: ID, state: 'absent' }] });
    expect(plan).toEqual({ kind: 'reconcile', place: KEY, upsert: [], markAbsent: [] });
  });

  it('revives an absent grant that is observed again', () => {
    const plan = decide({ grants: [seen()], stored: [{ grantId: ID, state: 'absent' }] });
    expect(plan.kind === 'reconcile' && plan.upsert.map((u) => u.grantId)).toEqual([ID]);
    expect(plan.kind === 'reconcile' && plan.markAbsent).toEqual([]);
  });

  it('keeps a DIFFERENT grant at the same place, and marks only the one that vanished', () => {
    const other = grantAssignmentName({
      tenantId: TENANT, scope: SCOPE, principalObjectId: '00000000-1111-2222-3333-444444444444', roleDefinitionId: ROLE_DEF,
    });
    const plan = decide({
      grants: [seen()],
      stored: [{ grantId: ID, state: 'present' }, { grantId: other, state: 'present' }],
    });
    expect(plan).toEqual({
      kind: 'reconcile', place: KEY, upsert: [expect.objectContaining({ grantId: ID })], markAbsent: [other],
    });
  });
});

describe('the observed place must be the place that was observed', () => {
  it('refuses a grant from another tenant', () => {
    expect(decide({ grants: [seen({ tenantId: '12345678-1234-1234-1234-123456789abc' })] }))
      .toEqual({ kind: 'no-write', reason: 'grant-outside-observed-place' });
  });

  it('refuses a grant at a BROADER scope than the one looked at', () => {
    /**
     * ARM returns assignments INHERITED from a parent when you list at a child. An inherited subscription-wide
     * grant reconciled against a resource group would let a place we never looked at answer for one we did — and
     * would then mark the group's own grants absent on its evidence.
     */
    expect(decide({ scope: `/subscriptions/${SUB}/resourceGroups/dev`, grants: [seen({ scope: SCOPE })] }))
      .toEqual({ kind: 'no-write', reason: 'grant-outside-observed-place' });
  });

  it('accepts the same place spelled differently', () => {
    expect(decide({ grants: [seen({ scope: `/Subscriptions/${SUB.toUpperCase()}` })] }).kind).toBe('reconcile');
  });

  it('refuses a place it cannot key by', () => {
    for (const bad of ['nonsense', '', `/subscriptions/not-a-guid`]) {
      expect(decide({ scope: bad })).toEqual({ kind: 'no-write', reason: 'unusable-place' });
    }
    expect(decideObservation({
      place: { tenantId: 'not-a-guid', scope: SCOPE },
      observation: { kind: 'complete', grants: [] }, stored: [],
    })).toEqual({ kind: 'no-write', reason: 'unusable-place' });
  });
});

describe('the coordinates the reviewer broke (round 11, all executed against the real functions)', () => {
  it('R11-05: a malformed role definition id no longer sails through and causes a FALSE absence', () => {
    /**
     * The counterexample, run by the reviewer: `roleDefinitionId: 'not-an-arm-id'` was accepted because the only
     * check was "non-empty string". It hashed to a DIFFERENT name, so the real grant was not in the seen-set and
     * the reconciliation marked it absent — a malformed input producing exactly the outcome the completeness rule
     * exists to prevent. It is now `unreadable-grant`, and nothing is written.
     */
    const plan = decide({
      grants: [seen({ roleDefinitionId: 'not-an-arm-id' })],
      stored: [{ grantId: ID, state: 'present' }],
    });
    expect(plan).toEqual({ kind: 'no-write', reason: 'unreadable-grant' });
  });

  it('R11-04: two spellings of one resource group are ONE row, key and id agreeing', () => {
    /**
     * `canonicalScope` preserves a group's case for the customer; the hash folds it because Azure does. Storing
     * the preserved form and querying it exactly meant `Dev` and `dev` gave ONE id and TWO stored strings — so an
     * observation could not find its own row. The plan now carries the folded keys, from the same producer the
     * hash uses.
     */
    const rg = `/subscriptions/${SUB}/resourceGroups/Dev`;
    const a = decide({ scope: rg, grants: [seen({ scope: rg })] });
    const b = decide({ scope: `/subscriptions/${SUB}/resourcegroups/dev/`, grants: [seen({ scope: `/SUBSCRIPTIONS/${SUB.toUpperCase()}/resourcegroups/DEV` })] });
    expect(a.kind === 'reconcile' && b.kind === 'reconcile'
      && a.upsert[0].grantId === b.upsert[0].grantId).toBe(true);
    expect(a.kind === 'reconcile' && b.kind === 'reconcile'
      && a.upsert[0].scopeKey === b.upsert[0].scopeKey).toBe(true);
    expect(a.kind === 'reconcile' && a.place).toEqual(b.kind === 'reconcile' ? b.place : null);
  });

  it('R11-06: a coordinate that LOOKS like an aggregation field path is refused before it can be one', () => {
    /**
     * In a pipeline update a bare string starting with `$` is a FIELD PATH. `roleDefinitionId: '$scope'` was
     * hashed as that text and then stored as whatever the document's scope happened to be — a row whose
     * coordinates disagreed with the `_id` computed from them. The repository now wraps supplied strings in
     * `$literal`; this asserts the other half, that such a value is not a valid coordinate in the first place.
     */
    expect(decide({ grants: [seen({ roleDefinitionId: '$scope' })] }))
      .toEqual({ kind: 'no-write', reason: 'unreadable-grant' });
  });
});
