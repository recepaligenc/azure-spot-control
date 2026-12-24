import { describe, expect, it } from '@jest/globals';
import { ALL_PRINCIPALS_ID, denyVerdictFor, effectiveVerdict, scopeApplies, scopeRelation, type DenyQuery } from './deny-assignments';

/**
 * These records come from OUTSIDE the process (ARM), so the hostile table is run explicitly and every row has a
 * stated disposition (§1.6.1 rule 3). The load-bearing rule: anything we cannot evaluate is `uncertain`, never a
 * guess — an over-grant sends an operator away believing a capability works, and a false deny blocks a customer who
 * is fine.
 */
const ME = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
const START = 'Microsoft.Compute/virtualMachines/start/action';
const SCOPE = '/subscriptions/sub-1';
/** Every case states the scope and the group closure, because both were missing answers the first version got wrong. */
const ask = (assignments: unknown[], over: Partial<Parameters<typeof denyVerdictFor>[1]> = {}) =>
  denyVerdictFor(assignments, {
    action: START, scope: SCOPE, principalObjectId: ME, principalGroupIds: [], ...over,
  });

const deny = (over: Record<string, unknown> = {}) => ({
  name: 'da1',
  properties: {
    denyAssignmentName: 'block-vm-writes',
    scope: SCOPE,
    permissions: [{ actions: ['Microsoft.Compute/virtualMachines/*'], notActions: [] }],
    principals: [{ id: ME, type: 'ServicePrincipal' }],
    excludePrincipals: [],
    ...over,
  },
});

describe('denyVerdictFor — the plain cases', () => {
  it('no assignments at all → not denied', () => {
    expect(ask([]).verdict).toBe('not-denied');
  });

  it('an assignment that targets me and covers the action → DENIED, and it names which one', () => {
    const r = ask([deny()]);
    expect(r.verdict).toBe('denied');
    expect(r.by).toBe('block-vm-writes');
  });

  it('an assignment that targets someone else → not denied', () => {
    expect(ask([deny({ principals: [{ id: 'someone-else' }] })]).verdict).toBe('not-denied');
  });

  it('the all-principals sentinel targets me too', () => {
    expect(ask([deny({ principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }] })]).verdict).toBe('denied');
  });

  it('excludePrincipals wins over principals — an explicit exemption is not a deny', () => {
    const r = ask([deny({ principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }], excludePrincipals: [{ id: ME }] })]);
    expect(r.verdict).toBe('not-denied');
  });

  it('a covering row whose notActions excludes the action does not bite', () => {
    const r = ask([deny({ permissions: [{ actions: ['Microsoft.Compute/*'], notActions: [START] }] })]);
    expect(r.verdict).toBe('not-denied');
  });

  it('matches case-insensitively, because ARM does not preserve action casing', () => {
    expect(ask([deny()], { action: START.toUpperCase(), principalObjectId: ME.toUpperCase() }).verdict).toBe('denied');
  });

  it('the DATA plane is separate authority — a control-plane deny does not decide a data action', () => {
    const controlOnly = deny({ permissions: [{ actions: ['Microsoft.Storage/*'], dataActions: [] }] });
    expect(ask([controlOnly], { action: 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read', isDataAction: true }).verdict)
      .toBe('not-denied');
    const dataDeny = deny({ permissions: [{ dataActions: ['Microsoft.Storage/*'] }] });
    expect(ask([dataDeny], { action: 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read', isDataAction: true }).verdict)
      .toBe('denied');
  });
});

describe('denyVerdictFor — what we CANNOT evaluate is uncertain, never a guess', () => {
  it('an ABAC condition on the assignment → uncertain, with the reason and the name', () => {
    const r = ask([deny({ condition: "@Resource[...] StringEquals 'x'" })]);
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/condition/i);
    expect(r.by).toBe('block-vm-writes');
  });

  it('an ABAC condition on the covering ROW → uncertain as well', () => {
    const r = ask([deny({ permissions: [{ actions: ['Microsoft.Compute/*'], condition: "@Resource[...]" }] })]);
    expect(r.verdict).toBe('uncertain');
  });

  it('an unknown principal → uncertain: a covering deny can be neither attributed nor dismissed', () => {
    for (const who of [null, '', '   ']) {
      const r = ask([deny()], { principalObjectId: who });
      expect(r.verdict).toBe('uncertain');
      expect(r.why).toMatch(/which principal/i);
    }
  });

  it('a DEFINITE deny outranks an uncertain one — the safe direction when both are present', () => {
    const conditional = deny({ denyAssignmentName: 'conditional', condition: 'x' });
    const definite = deny({ denyAssignmentName: 'definite' });
    expect(ask([conditional, definite])).toEqual({ verdict: 'denied', by: 'definite', why: null });
  });
});

describe('denyVerdictFor — the hostile table, each row with its disposition', () => {
  it.each([
    ['not an array', 'decides nothing'],
    ['null entry', 'decides nothing'],
    ['no properties', 'decides nothing'],
    ['properties not an object', 'decides nothing'],
    ['permissions missing', 'decides nothing'],
    ['permissions not an array', 'decides nothing'],
    ['a row that is null', 'decides nothing'],
    ['actions containing a non-string', 'decides nothing'],
    ['a non-string name', 'decides nothing'],
  ])('%s → %s (never a silent deny, never a silent allow)', (label) => {
    const inputs: Record<string, unknown[]> = {
      'not an array': ['nonsense' as unknown],
      'null entry': [null],
      // EVERY record below now carries `scope`, because without it they short-circuited on the scope check and the
      // intended path was never exercised — the tests passed for the wrong reason (review round 2).
      'no properties': [{ name: 'x' }],
      'properties not an object': [{ properties: 'nope' }],
      'permissions missing': [{ properties: { scope: SCOPE, principals: [{ id: ME }] } }],
      'permissions not an array': [{ properties: { scope: SCOPE, permissions: 'nope', principals: [{ id: ME }] } }],
      'a row that is null': [{ properties: { scope: SCOPE, permissions: [null], principals: [{ id: ME }] } }],
      'actions containing a non-string': [{ properties: { scope: SCOPE, permissions: [{ actions: [42] }], principals: [{ id: ME }] } }],
      'a non-string name': [{ name: 42, properties: { scope: SCOPE, denyAssignmentName: { nope: true }, permissions: 'bad', principals: [{ id: ME }] } }],
    };
    expect(ask(inputs[label] as unknown[]).verdict).toBe('uncertain');
  });

  it('a non-string name never throws — a crash while reading a deny record is the worst outcome of all', () => {
    const nasty = [{ name: 42, properties: { ...deny().properties, denyAssignmentName: 7 } }];
    expect(() => ask(nasty as unknown[])).not.toThrow();
    expect(ask(nasty as unknown[]).verdict).toBe('denied'); // still readable enough to decide, just badly named
  });

  it('a MISSING list is uncertain, not "no denies" — corrected 2026-08-29, this test used to pin the over-grant', () => {
    // `null`/`undefined` means we never obtained the list. Only a real empty array is evidence that Azure returned
    // none. The previous assertion here demanded `not-denied`, i.e. a confident answer from absent information.
    for (const missing of [undefined, null, 'nonsense' as unknown, 42 as unknown]) {
      const r = denyVerdictFor(missing as never, { action: START, scope: SCOPE, principalObjectId: ME, principalGroupIds: [] });
      expect(r.verdict).toBe('uncertain');
      expect(r.why).toMatch(/do not have the deny assignments/i);
    }
    // …and it still does not throw, which was the other half of what this test protected.
    expect(() => denyVerdictFor(undefined as never, { action: START, scope: SCOPE, principalObjectId: ME, principalGroupIds: [] })).not.toThrow();
  });

  it('an EMPTY array is a real answer — Azure told us there are none', () => {
    expect(denyVerdictFor([], { action: START, scope: SCOPE, principalObjectId: ME, principalGroupIds: [] }).verdict).toBe('not-denied');
  });
});

describe('effectiveVerdict — the fold, and its deliberate asymmetry', () => {
  const clean = { verdict: 'not-denied', by: null, why: null } as const;
  const blocked = { verdict: 'denied', by: 'x', why: null } as const;
  const murky = { verdict: 'uncertain', by: 'x', why: 'because' } as const;

  it('granted and not denied → allowed', () => expect(effectiveVerdict('allowed', clean)).toBe('allowed'));
  it('granted but denied → DENIED: a deny assignment beats a role grant', () => expect(effectiveVerdict('allowed', blocked)).toBe('denied'));
  it('definitely NOT granted → denied, whatever the deny side says', () => {
    expect(effectiveVerdict('denied', clean)).toBe('denied');
    expect(effectiveVerdict('denied', murky)).toBe('denied');
  });
  it('granted but the deny side is unresolved → UNCERTAIN, never allowed', () => {
    // The asymmetry that matters: an over-grant sends an operator away believing a capability works, and they find
    // out when the real operation fails.
    expect(effectiveVerdict('allowed', murky)).toBe('uncertain');
  });
  it('an INCONCLUSIVE grant is not a denial — the distinction a boolean destroyed (review, 2026-08-25)', () => {
    // The previous signature took a boolean, so "we could not tell whether it is granted" arrived as `false` and
    // came back as a confident `denied`. Only a definite absence of grant justifies that word.
    expect(effectiveVerdict('inconclusive', clean)).toBe('uncertain');
    expect(effectiveVerdict('inconclusive', murky)).toBe('uncertain');
    expect(effectiveVerdict('inconclusive', blocked)).toBe('denied'); // a real deny still decides it
  });
});

/**
 * SCOPE INHERITANCE — the first CRITICAL a review found. `$filter=atScope()` returns assignments at AND ABOVE the
 * queried scope, and a list can also contain ones BELOW it. Evaluating every returned record applied a
 * child-resource deny to an unrelated resource, and ignored `doNotApplyToChildScopes` entirely.
 */
describe('scopeApplies', () => {
  const SUB = '/subscriptions/sub-1';
  const RG = '/subscriptions/sub-1/resourceGroups/rg-one';

  it('an assignment at the same scope applies', () => expect(scopeApplies(RG, RG, false)).toBe(true));
  it('an ANCESTOR applies to a descendant by default', () => expect(scopeApplies(SUB, RG, false)).toBe(true));
  it('…but not when doNotApplyToChildScopes is set — that flag is the whole point', () => {
    expect(scopeApplies(SUB, RG, true)).toBe(false);
    expect(scopeApplies(RG, RG, true)).toBe(true); // still applies at its OWN scope
  });
  it('a DESCENDANT never applies upward', () => expect(scopeApplies(RG, SUB, false)).toBe(false));
  it('is SEGMENT-safe — /rg-one is not an ancestor of /rg-one-two', () => {
    expect(scopeApplies(`${SUB}/resourceGroups/rg-one`, `${SUB}/resourceGroups/rg-one-two`, false)).toBe(false);
  });
  it('ignores casing and a trailing slash, because ARM is inconsistent about both', () => {
    expect(scopeApplies(`${SUB}/`, RG.toUpperCase(), false)).toBe(true);
  });
  it('an empty scope on either side applies to nothing', () => {
    expect(scopeApplies('', RG, false)).toBe(false);
    expect(scopeApplies(SUB, '', false)).toBe(false);
  });
});

describe('denyVerdictFor — scope is honoured, not assumed', () => {
  const RG = '/subscriptions/sub-1/resourceGroups/rg-one';
  it('an assignment scoped to a DIFFERENT resource group does not decide this scope', () => {
    const elsewhere = deny({ scope: '/subscriptions/sub-1/resourceGroups/other-rg' });
    expect(denyVerdictFor([elsewhere], { action: START, scope: RG, principalObjectId: ME, principalGroupIds: [] }).verdict)
      .toBe('not-denied');
  });
  it('a subscription-level assignment DOES reach a resource group inside it', () => {
    expect(denyVerdictFor([deny()], { action: START, scope: RG, principalObjectId: ME, principalGroupIds: [] }).verdict)
      .toBe('denied');
  });
  it('…unless it says it does not apply to child scopes', () => {
    const noChildren = deny({ doNotApplyToChildScopes: true });
    expect(denyVerdictFor([noChildren], { action: START, scope: RG, principalObjectId: ME, principalGroupIds: [] }).verdict)
      .toBe('not-denied');
  });
  it('an assignment with NO scope is uncertain, never ignored', () => {
    const scopeless = { name: 'x', properties: { ...deny().properties, scope: undefined } };
    expect(ask([scopeless]).verdict).toBe('uncertain');
  });
});

/**
 * GROUP MEMBERSHIP — the second CRITICAL. A deny assignment may target a GROUP; without the principal's transitive
 * group ids we cannot say whether it applies, and answering `not-denied` there is exactly the over-grant this
 * module exists to prevent.
 */
describe('denyVerdictFor — group-targeted denies', () => {
  const GROUP = 'gggggggg-1111-2222-3333-gggggggggggg';
  const groupDeny = deny({ principals: [{ id: GROUP, type: 'Group' }] });

  it('applies when the principal IS in the group', () => {
    expect(ask([groupDeny], { principalGroupIds: [GROUP] }).verdict).toBe('denied');
  });
  it('does not apply when the closure is known and the principal is NOT in it', () => {
    expect(ask([groupDeny], { principalGroupIds: ['some-other-group'] }).verdict).toBe('not-denied');
  });
  it('is UNCERTAIN when the closure is unknown — not knowing is not the same as not being a member', () => {
    const r = ask([groupDeny], { principalGroupIds: null });
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/group membership/i);
  });
  it('an EXCLUSION we cannot resolve turns a would-be deny into uncertain, not a confident deny', () => {
    const withExclusion = deny({ excludePrincipals: [{ id: GROUP, type: 'Group' }] });
    const r = ask([withExclusion], { principalGroupIds: null });
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/exempt/i);
  });
});

describe('denyVerdictFor — the All Principals sentinel needs BOTH fields', () => {
  it('zero GUID WITH type SystemDefined means everyone', () => {
    expect(ask([deny({ principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }] })]).verdict).toBe('denied');
  });
  it('zero GUID with the WRONG type is just an id — and an unmatched one, so it does not decide', () => {
    // Corrected after review: the first version matched the GUID alone, which would read any zero-GUID principal
    // as "everyone". Microsoft documents the pair, not the id.
    expect(ask([deny({ principals: [{ id: ALL_PRINCIPALS_ID, type: 'ServicePrincipal' }] })], { principalGroupIds: [] }).verdict)
      .toBe('not-denied');
  });
});

describe('denyVerdictFor — per-ROW conditions, evaluated per row', () => {
  it('an unconditional covering row DECIDES, even when another covering row is conditional', () => {
    // Corrected after review: the first version treated any conditional covering row as making the whole
    // assignment uncertain, so an unconditional deny sitting beside it was not reported.
    const mixed = deny({
      permissions: [
        { actions: ['Microsoft.Compute/*'], condition: "@Resource[...] StringEquals 'x'" },
        { actions: ['Microsoft.Compute/virtualMachines/start/action'] },
      ],
    });
    expect(ask([mixed]).verdict).toBe('denied');
  });
  it('an ASSIGNMENT-level condition still governs every row', () => {
    const governed = deny({ condition: "@Resource[...]", permissions: [{ actions: ['Microsoft.Compute/*'] }] });
    expect(ask([governed]).verdict).toBe('uncertain');
  });
});

/** Round-3 findings: both produced a WRONG answer, one in each direction. */
describe('denyVerdictFor — exclusions and principals, corrected after review round 3', () => {
  const GROUP = 'gggggggg-1111-2222-3333-gggggggggggg';

  it('a principal in an EXCLUDED group is not denied — the false-deny direction, which blocks a working customer', () => {
    const withGroupExclusion = deny({
      principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
      excludePrincipals: [{ id: GROUP, type: 'Group' }],
    });
    expect(ask([withGroupExclusion], { principalGroupIds: [GROUP] }).verdict).toBe('not-denied');
  });

  it('…and is still denied when the closure says they are NOT in that group', () => {
    const withGroupExclusion = deny({
      principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
      excludePrincipals: [{ id: GROUP, type: 'Group' }],
    });
    expect(ask([withGroupExclusion], { principalGroupIds: ['some-other-group'] }).verdict).toBe('denied');
  });

  it('an assignment with NO principals list is uncertain — "does not say who" is not "targets nobody"', () => {
    const nobody = { name: 'x', properties: { scope: SCOPE, permissions: [{ actions: ['Microsoft.Compute/*'] }] } };
    const r = ask([nobody]);
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/which principals/i);
  });

  it('an assignment with an EMPTY principals list targets nobody, which is a real answer', () => {
    const explicitlyNobody = deny({ principals: [] });
    expect(ask([explicitlyNobody]).verdict).toBe('not-denied');
  });
});

/** Round-4 finding: discarding the principal `type` made the module needlessly uncertain. */
describe('denyVerdictFor — the principal TYPE narrows what "unknown groups" can mean', () => {
  it('a deny targeting another SERVICE PRINCIPAL is simply not us, even with the closure unknown', () => {
    const other = deny({ principals: [{ id: 'someone-else', type: 'ServicePrincipal' }] });
    expect(ask([other], { principalGroupIds: null }).verdict).toBe('not-denied');
  });

  it('a deny targeting another USER likewise', () => {
    const other = deny({ principals: [{ id: 'a-person', type: 'User' }] });
    expect(ask([other], { principalGroupIds: null }).verdict).toBe('not-denied');
  });

  it('…but a GROUP target with an unknown closure stays uncertain', () => {
    const grp = deny({ principals: [{ id: 'a-group', type: 'Group' }] });
    expect(ask([grp], { principalGroupIds: null }).verdict).toBe('uncertain');
  });

  it('an UNTYPED target with an unknown closure stays uncertain — not knowing is not knowing it is a user', () => {
    const untyped = deny({ principals: [{ id: 'mystery' }] });
    expect(ask([untyped], { principalGroupIds: null }).verdict).toBe('uncertain');
  });

  it('an exclusion typed User cannot exempt us via a group we might be in, so it does not muddy a real deny', () => {
    const withUserExclusion = deny({
      principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
      excludePrincipals: [{ id: 'a-person', type: 'User' }],
    });
    expect(ask([withUserExclusion], { principalGroupIds: null }).verdict).toBe('denied');
  });
});

/**
 * Round-5 finding, and it is the same blind spot twice: the previous batch only exercised UNKNOWN closures, so the
 * KNOWN-closure path kept using every principal id regardless of type. A test that never runs the branch cannot
 * defend it.
 */
describe('denyVerdictFor — a KNOWN group closure still respects the principal type', () => {
  const IMPOSTOR = 'iiiiiiii-1111-2222-3333-iiiiiiiiiiii';

  it('an unrelated USER-typed target that happens to appear in the closure does NOT make us denied', () => {
    const other = deny({ principals: [{ id: IMPOSTOR, type: 'User' }] });
    expect(ask([other], { principalGroupIds: [IMPOSTOR] }).verdict).toBe('not-denied');
  });

  it('a GROUP-typed target in the closure does', () => {
    const grp = deny({ principals: [{ id: IMPOSTOR, type: 'Group' }] });
    expect(ask([grp], { principalGroupIds: [IMPOSTOR] }).verdict).toBe('denied');
  });

  it('an unrelated USER-typed EXCLUSION in the closure does not exempt us from a real deny', () => {
    const withUserExclusion = deny({
      principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
      excludePrincipals: [{ id: IMPOSTOR, type: 'User' }],
    });
    expect(ask([withUserExclusion], { principalGroupIds: [IMPOSTOR] }).verdict).toBe('denied');
  });

  it('a GROUP-typed exclusion in the closure does exempt us', () => {
    const withGroupExclusion = deny({
      principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
      excludePrincipals: [{ id: IMPOSTOR, type: 'Group' }],
    });
    expect(ask([withGroupExclusion], { principalGroupIds: [IMPOSTOR] }).verdict).toBe('not-denied');
  });
});

/**
 * Round-9 finding, and my hostile table had CODIFIED the defect: a malformed `doNotApplyToChildScopes` was making
 * an own-scope deny uncertain, when the flag only ever decides whether an ANCESTOR reaches downward.
 */
describe('denyVerdictFor — the child-scope flag only matters for an ANCESTOR', () => {
  const RG = '/subscriptions/sub-1/resourceGroups/rg-one';

  it('a malformed flag on an OWN-scope assignment is irrelevant — it still decides', () => {
    const own = deny({ scope: SCOPE, doNotApplyToChildScopes: 'true' as unknown as boolean });
    expect(ask([own]).verdict).toBe('denied');
  });

  it('…but on an ANCESTOR assignment it is uncertain, because it decides whether the deny reaches down', () => {
    const ancestor = deny({ scope: SCOPE, doNotApplyToChildScopes: 'true' as unknown as boolean });
    const r = denyVerdictFor([ancestor], { action: START, scope: RG, principalObjectId: ME, principalGroupIds: [] });
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/how far it reaches/i);
  });
});

/** Round-6 finding: a falsey non-string condition read as "absent" and produced a CONFIDENT deny. */
describe('denyVerdictFor — a condition is a string or it is malformed, never "absent by falsiness"', () => {
  it.each([[0], [false], [''], ['   '], [{}], [[]], [123]])(
    'an assignment condition of %p is uncertain, not a definite deny',
    (bad) => {
      const r = ask([deny({ condition: bad as unknown as string })]);
      expect(r.verdict).toBe('uncertain');
      expect(r.why).toMatch(/condition we could not read/i);
    },
  );

  it.each([[0], [false], ['']])('a ROW condition of %p is uncertain too', (bad) => {
    const r = ask([deny({ permissions: [{ actions: ['Microsoft.Compute/*'], condition: bad as unknown as string }] })]);
    expect(r.verdict).toBe('uncertain');
  });

  it('a genuinely absent condition still decides — the fix must not make everything uncertain', () => {
    expect(ask([deny()]).verdict).toBe('denied');
    expect(ask([deny({ condition: undefined })]).verdict).toBe('denied');
    expect(ask([deny({ condition: null as unknown as string })]).verdict).toBe('denied');
  });
});

/** Round-7 finding: my own round-6 fix broke the per-row independence it was supposed to preserve. */
describe('denyVerdictFor — a DEFINITE row outranks uncertainty from a sibling row', () => {
  it('an unconditional covering row decides `denied` even when a sibling condition is MALFORMED', () => {
    const mixed = deny({
      permissions: [
        { actions: ['Microsoft.Compute/*'], condition: 0 as unknown as string },
        { actions: ['Microsoft.Compute/virtualMachines/start/action'] },
      ],
    });
    expect(ask([mixed]).verdict).toBe('denied');
  });

  it('…and still `uncertain` when the malformed row is the ONLY covering one', () => {
    const only = deny({ permissions: [{ actions: ['Microsoft.Compute/*'], condition: false as unknown as string }] });
    const r = ask([only]);
    expect(r.verdict).toBe('uncertain');
    // A malformed condition and a structurally unreadable row now share one message: to the operator they are the
    // same fact — part of this record could not be read — and the verdict, not the wording, is what must be exact.
    expect(r.why).toMatch(/could not read/i);
  });

  it('an ASSIGNMENT-level malformed condition still governs everything — it is not per-row', () => {
    const governed = deny({
      condition: 0 as unknown as string,
      permissions: [{ actions: ['Microsoft.Compute/virtualMachines/start/action'] }],
    });
    expect(ask([governed]).verdict).toBe('uncertain');
  });
});

/**
 * Round-8 finding, and it is round-7's defect one level up: I fixed the CONDITION short-circuit and left the
 * ROW-READABILITY one. The rule is the same in both places — a definite deny from a row we can read outranks
 * uncertainty from a row we cannot.
 */
describe('denyVerdictFor — an unreadable ROW does not silence a readable one', () => {
  it('a null sibling row does not stop an unconditional covering row deciding `denied`', () => {
    const mixed = deny({ permissions: [null as unknown as object, { actions: [START] }] });
    expect(ask([mixed]).verdict).toBe('denied');
  });

  it('a sibling row with a non-array actions list likewise', () => {
    const mixed = deny({ permissions: [{ actions: 'nope' as unknown as string[] }, { actions: [START] }] });
    expect(ask([mixed]).verdict).toBe('denied');
  });

  it('…but when the unreadable row is the ONLY one, it is still uncertain rather than dismissed', () => {
    const only = deny({ permissions: [null as unknown as object] });
    const r = ask([only]);
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/permission entry we could not read/i);
  });

  it('an unreadable row alongside a NON-covering readable row is still uncertain — nothing decided', () => {
    const mixed = deny({ permissions: [null as unknown as object, { actions: ['Microsoft.Storage/*'] }] });
    expect(ask([mixed]).verdict).toBe('uncertain');
  });
});

/**
 * Round-10 finding: the two scope geometries my previous tests never covered. A descendant or a sibling assignment
 * cannot reach the queried scope at all, so a malformed flag on one of them is not uncertainty — it is irrelevant.
 */
describe('denyVerdictFor — a malformed child-scope flag is irrelevant except on an ancestor', () => {
  const RG = '/subscriptions/sub-1/resourceGroups/rg-one';
  const SIBLING = '/subscriptions/sub-1/resourceGroups/rg-two';
  const bad = 'true' as unknown as boolean;

  it('a DESCENDANT assignment with a malformed flag does not reach up — not uncertain, just not applicable', () => {
    const descendant = deny({ scope: RG, doNotApplyToChildScopes: bad });
    expect(denyVerdictFor([descendant], { action: START, scope: SCOPE, principalObjectId: ME, principalGroupIds: [] }).verdict)
      .toBe('not-denied');
  });

  it('a SIBLING assignment with a malformed flag likewise', () => {
    const sibling = deny({ scope: SIBLING, doNotApplyToChildScopes: bad });
    expect(denyVerdictFor([sibling], { action: START, scope: RG, principalObjectId: ME, principalGroupIds: [] }).verdict)
      .toBe('not-denied');
  });

  it('an ANCESTOR with a well-formed flag set to true still does not reach down', () => {
    const ancestor = deny({ scope: SCOPE, doNotApplyToChildScopes: true });
    expect(denyVerdictFor([ancestor], { action: START, scope: RG, principalObjectId: ME, principalGroupIds: [] }).verdict)
      .toBe('not-denied');
  });

  it('an ANCESTOR with a well-formed flag set to false reaches down and decides', () => {
    const ancestor = deny({ scope: SCOPE, doNotApplyToChildScopes: false });
    expect(denyVerdictFor([ancestor], { action: START, scope: RG, principalObjectId: ME, principalGroupIds: [] }).verdict)
      .toBe('denied');
  });
});

/**
 * ROUND 2026-08-29 (codex, five findings — three BLOCKING). Every one was the same shape: a branch answering a
 * CONFIDENT `not-denied` from information it did not have. These pin all five.
 */
describe('scopeRelation — the hierarchy Azure actually has, not the one string prefixes suggest', () => {
  const SUB = '/subscriptions/sub-1';
  const RG = '/subscriptions/sub-1/resourceGroups/rg-one';
  const MG = '/providers/Microsoft.Management/managementGroups/mg-root';

  it('same scope, ancestor and unrelated are still decided definitely', () => {
    expect(scopeRelation(RG, RG)).toBe('same');
    expect(scopeRelation(SUB, RG)).toBe('ancestor');
    expect(scopeRelation(RG, SUB)).toBe('unrelated');
    expect(scopeRelation(`${SUB}/resourceGroups/rg-one`, `${SUB}/resourceGroups/rg-one-two`)).toBe('unrelated');
  });

  it('the ROOT scope "/" is a real scope and everything is under it', () => {
    // It used to normalise to "" and then apply nowhere, so a root-scoped deny was silently skipped.
    expect(scopeRelation('/', SUB)).toBe('ancestor');
    expect(scopeRelation('/', RG)).toBe('ancestor');
    expect(scopeRelation(SUB, '/')).toBe('unrelated');
  });

  it('a MANAGEMENT GROUP is INDETERMINATE against a subscription — the ids share no prefix, but it may contain it', () => {
    // The blocking one: prefix ancestry said "unrelated" and the deny was skipped, which is a confident over-grant.
    expect(scopeRelation(MG, SUB)).toBe('indeterminate');
    expect(scopeRelation(MG, RG)).toBe('indeterminate');
  });

  it('…but a management group IS a definite ancestor of a nested management group', () => {
    expect(scopeRelation(MG, `${MG}/child`)).toBe('ancestor');
  });

  it('an unknown scope on either side is indeterminate, never "unrelated"', () => {
    expect(scopeRelation('', SUB)).toBe('indeterminate');
    expect(scopeRelation(SUB, '   ')).toBe('indeterminate');
  });
});

describe('denyVerdictFor — the five over-grant paths a review found', () => {
  const MG = '/providers/Microsoft.Management/managementGroups/mg-root';

  it('a management-group deny becomes UNCERTAIN rather than being skipped', () => {
    const r = ask([deny({ scope: MG })]);
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/hierarchy we cannot resolve/i);
  });

  it('a ROOT-scoped deny reaches this scope and decides', () => {
    expect(ask([deny({ scope: '/' })]).verdict).toBe('denied');
  });

  it('…and a root-scoped deny that does not apply to child scopes does not reach a subscription', () => {
    expect(ask([deny({ scope: '/', doNotApplyToChildScopes: true })]).verdict).toBe('not-denied');
  });

  it('an unknown QUERY scope is uncertain — it cannot prove anything is unrelated to it', () => {
    for (const bad of ['', '   ']) {
      const r = denyVerdictFor([deny()], { action: START, scope: bad, principalObjectId: ME, principalGroupIds: [] });
      expect(r.verdict).toBe('uncertain');
      expect(r.why).toMatch(/scope being asked about is unknown/i);
    }
  });

  it('the All-Principals sentinel inside excludePrincipals is MALFORMED — it must not exempt everyone', () => {
    // Microsoft documents it as valid only in `principals`. The old parser accepted it in the exclusion list and
    // confidently exempted every principal, from a record we did not understand.
    const bogus = deny({
      principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
      excludePrincipals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
    });
    const r = ask([bogus]);
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/principal list could not be read/i);
  });
});

/** Round-2 finding: my own round-1 fix had the checks in the wrong order. */
describe('denyVerdictFor — an empty list proves nothing when the scope is unknown', () => {
  it('empty array + unknown scope is uncertain, not a confident not-denied', () => {
    for (const bad of ['', '   ']) {
      const r = denyVerdictFor([], { action: START, scope: bad, principalObjectId: ME, principalGroupIds: null });
      expect(r.verdict).toBe('uncertain');
      expect(r.why).toMatch(/scope being asked about is unknown/i);
    }
  });

  it('empty array + a KNOWN scope is still a real not-denied — the fix must not swallow the good case', () => {
    expect(denyVerdictFor([], { action: START, scope: SCOPE, principalObjectId: ME, principalGroupIds: null }).verdict)
      .toBe('not-denied');
  });
});

/** Round-3 finding: `ForeignGroup` is a group, and I had classified it as definitely-not-one. */
describe('denyVerdictFor — ForeignGroup is group-like, so an unknown closure cannot dismiss it', () => {
  const FG = 'ffffffff-1111-2222-3333-ffffffffffff';

  it('a deny targeting a ForeignGroup is UNCERTAIN with an unknown closure, not not-denied', () => {
    const r = ask([deny({ principals: [{ id: FG, type: 'ForeignGroup' }] })], { principalGroupIds: null });
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/group membership/i);
  });

  it('an all-principals deny EXCLUDING a ForeignGroup is uncertain, not a confident denied', () => {
    const r = ask([deny({
      principals: [{ id: ALL_PRINCIPALS_ID, type: 'SystemDefined' }],
      excludePrincipals: [{ id: FG, type: 'ForeignGroup' }],
    })], { principalGroupIds: null });
    expect(r.verdict).toBe('uncertain');
    expect(r.why).toMatch(/exempt/i);
  });

  it('with a KNOWN closure it resolves definitely in both directions', () => {
    const targeted = deny({ principals: [{ id: FG, type: 'ForeignGroup' }] });
    expect(ask([targeted], { principalGroupIds: [FG] }).verdict).toBe('denied');
    expect(ask([targeted], { principalGroupIds: ['other'] }).verdict).toBe('not-denied');
  });

  it('a User or ServicePrincipal target is still dismissed definitely — the fix must not make everything uncertain', () => {
    expect(ask([deny({ principals: [{ id: 'someone', type: 'User' }] })], { principalGroupIds: null }).verdict).toBe('not-denied');
    expect(ask([deny({ principals: [{ id: 'someone', type: 'ServicePrincipal' }] })], { principalGroupIds: null }).verdict).toBe('not-denied');
  });
});

describe('when AZURE resolved the membership — the targeting half, and only that half (2026-08-30)', () => {
  const q = (over: Partial<DenyQuery> = {}): DenyQuery => ({
    action: 'Microsoft.Compute/virtualMachines/write',
    scope: '/subscriptions/s',
    principalObjectId: 'me',
    principalGroupIds: null,
    ...over,
  });
  const targetingAGroup = (extra: Record<string, unknown> = {}) => [{
    properties: {
      scope: '/subscriptions/s',
      permissions: [{ actions: ['Microsoft.Compute/*'] }],
      principals: [{ id: 'some-group', type: 'Group' }],
      ...extra,
    },
  }];

  it('WITHOUT the flag a group-targeted deny is uncertain — the behaviour this replaces', () => {
    expect(denyVerdictFor(targetingAGroup(), q()).verdict).toBe('uncertain');
  });

  it('WITH the flag it is a definite deny — Azure already said this record applies to us', () => {
    expect(denyVerdictFor(targetingAGroup(), q({ principalResolvedByAzure: true })).verdict).toBe('denied');
  });

  it('the flag closes TARGETING, never EXCLUSION — an unresolvable group exemption stays uncertain', () => {
    /**
     * Nothing we can verify says `assignedTo` accounts for `excludePrincipals`. Reading it as though it did would
     * turn an exemption we cannot see into a FALSE DENY — the direction that blocks a customer who is actually
     * fine. So the two halves of the principal question keep separate evidence.
     */
    const withGroupExclusion = targetingAGroup({ excludePrincipals: [{ id: 'other-group', type: 'Group' }] });
    expect(denyVerdictFor(withGroupExclusion, q({ principalResolvedByAzure: true })).verdict).toBe('uncertain');
  });

  it('a DIRECT exclusion of us still wins outright, flag or not', () => {
    const excludesMe = targetingAGroup({ excludePrincipals: [{ id: 'me', type: 'ServicePrincipal' }] });
    expect(denyVerdictFor(excludesMe, q({ principalResolvedByAzure: true })).verdict).toBe('not-denied');
  });

  it('the flag does not widen SCOPE — an unrelated scope is still unrelated', () => {
    const elsewhere = [{ properties: {
      scope: '/subscriptions/other',
      permissions: [{ actions: ['Microsoft.Compute/*'] }],
      principals: [{ id: 'some-group', type: 'Group' }],
    } }];
    expect(denyVerdictFor(elsewhere, q({ principalResolvedByAzure: true })).verdict).toBe('not-denied');
  });

  it('the flag does not widen ACTIONS — a record that covers something else still decides nothing', () => {
    const otherAction = [{ properties: {
      scope: '/subscriptions/s',
      permissions: [{ actions: ['Microsoft.Storage/*'] }],
      principals: [{ id: 'some-group', type: 'Group' }],
    } }];
    expect(denyVerdictFor(otherAction, q({ principalResolvedByAzure: true })).verdict).toBe('not-denied');
  });

  it('the flag does not silence a CONDITION — an unevaluable condition is still uncertain', () => {
    const conditional = targetingAGroup({ condition: '@Resource[tag] StringEquals "x"' });
    expect(denyVerdictFor(conditional, q({ principalResolvedByAzure: true })).verdict).toBe('uncertain');
  });

  it('an EMPTY filtered list is a real answer: Azure found none targeting us', () => {
    expect(denyVerdictFor([], q({ principalResolvedByAzure: true })).verdict).toBe('not-denied');
  });
});
