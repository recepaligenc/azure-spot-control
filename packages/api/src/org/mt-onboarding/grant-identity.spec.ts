import { canonicalScope, grantAssignmentName, grantKeyOf, sameScope, subscriptionOf, type GrantCoordinates } from './grant-identity';

/**
 * The shared grant's identity — the one name every workspace must compute identically (owner: PAYLAŞIMLI, 2026-09-08).
 *
 * WHAT BREAKS IF THIS IS WRONG, because it is not obvious from the function's size: two of our customers may now
 * connect the same Azure subscription, and with ONE automation identity in their tenant they must SHARE one role
 * assignment — Azure refuses a second one with the same principal, role and scope. So if workspace B computes a
 * different name from workspace A for the same grant, B's deployment tries to create a duplicate and fails. Every
 * case below is a way two people could describe one place differently.
 */

const SUB = '11111111-2222-3333-4444-555555555555';
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const PRINCIPAL = '99999999-8888-7777-6666-555555555555';
const ROLE = `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${SUB}`;

const coords = (over: Partial<GrantCoordinates> = {}): GrantCoordinates => ({
  tenantId: TENANT, scope: `/subscriptions/${SUB}`, principalObjectId: PRINCIPAL, roleDefinitionId: ROLE, ...over,
});

describe('canonicalScope — one form, so two spellings are one grant', () => {
  it('accepts a subscription and a resource group, and lowercases only the subscription GUID', () => {
    expect(canonicalScope(`/subscriptions/${SUB.toUpperCase()}`)).toBe(`/subscriptions/${SUB}`);
    // The GROUP's case is PRESERVED: Azure keeps the case the customer chose and shows it back to them, so
    // folding it here would make our stored scope disagree with their own portal.
    expect(canonicalScope(`/subscriptions/${SUB}/resourceGroups/Dev-Boxes`))
      .toBe(`/subscriptions/${SUB}/resourceGroups/Dev-Boxes`);
  });

  it('tolerates the spellings ARM itself tolerates', () => {
    // Segment names are case-insensitive to ARM, and a trailing slash names the same place.
    expect(canonicalScope(`/Subscriptions/${SUB}/resourcegroups/Dev/`)).toBe(`/subscriptions/${SUB}/resourceGroups/Dev`);
    expect(canonicalScope(`  /subscriptions/${SUB}  `)).toBe(`/subscriptions/${SUB}`);
  });

  it('REFUSES anything it cannot reproduce, rather than passing it through', () => {
    /**
     * A name computed from an unparsed string is a name nobody else will reproduce — which is the exact failure
     * this module exists to prevent, so the hostile table resolves to REFUSE rather than to best-effort.
     */
    const hostile: unknown[] = [
      undefined, null, '', '   ', 0, false, [], {}, NaN,
      '/subscriptions/not-a-guid',
      `/subscriptions/${SUB}/resourceGroups/`,                              // a group segment with no name
      `/subscriptions/${SUB}/providers/Microsoft.Compute/virtualMachines/x`, // deeper than we ever act at
      `/subscriptions/${SUB}/resourceGroups/${'a'.repeat(91)}`,             // past Azure's 90-character limit
      `/subscriptions/${SUB}/resourceGroups/dev/extra`,                     // anchored: nothing may follow
      `/subscriptions/${SUB}#fragment`,
      `/tenants/${SUB}`,
    ];
    for (const v of hostile) expect(canonicalScope(v)).toBeNull();
  });

  it('REJECTS a Unicode look-alike of an ASCII segment — the `iu` folding hole (review R14-02)', () => {
    /**
     * `i` and `u` together apply UNICODE case folding, so `[A-Za-z]` matched the Kelvin sign `K` (U+212A) and the
     * long s `ſ` (U+017F). `/ſubscriptions/<guid>` therefore parsed as a subscription scope — a spelling Azure
     * never produced, canonicalised into one we would then hash into a grant identity. Lowercasing first does
     * not help: `'K'.toLowerCase()` is ASCII `k`.
     */
    expect(canonicalScope(`/\u017Fubscriptions/${SUB}`)).toBeNull();
    expect(canonicalScope(`/subscriptions/${SUB}/re\u017FourceGroups/dev`)).toBeNull();
    expect(() => grantAssignmentName(coords({
      roleDefinitionId: `/providers/Microsoft.Management/managementGroups/\u212A/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
    }))).toThrow(/roleDefinitionId/);
    // …while the ordinary case-insensitivity ARM really has is untouched.
    expect(canonicalScope(`/SUBSCRIPTIONS/${SUB}/RESOURCEGROUPS/dev`)).toBe(`/subscriptions/${SUB}/resourceGroups/dev`);
  });

  it('REJECTS a number that is not a DIGIT — `\\p{N}` was too generous (review R13-03)', () => {
    /**
     * `\p{N}` also matches OtherNumber and LetterNumber, so `x²` and `xⅣ` were accepted as resource group names.
     * Azure documents letters and DECIMAL digits. A name Azure would refuse still hashes here — to a different
     * grant identity — which is the false-absence route one Unicode category along.
     */
    for (const bad of ['x\u00b2', 'x\u2163', '\u2160']) {
      expect(canonicalScope(`/subscriptions/${SUB}/resourceGroups/${bad}`)).toBeNull();
    }
    // …while ordinary decimal digits stay legal, including outside ASCII.
    expect(canonicalScope(`/subscriptions/${SUB}/resourceGroups/rg\u0661`))
      .toBe(`/subscriptions/${SUB}/resourceGroups/rg\u0661`);
  });

  it('REJECTS the group names Azure rejects — my Latin-1 range accepted two of them', () => {
    /**
     * A review EXECUTED these against my first character class and found it wrong in both directions. `×` and `÷`
     * sit inside `À-ɏ` and are not letters at all; a trailing period is forbidden by Azure's own naming rules.
     * A hand-drawn range is a guess about someone else's grammar.
     */
    for (const bad of ['prod.', 'rg×1', 'rg÷1', 'rg/1', 'rg 1', 'rg?1']) {
      expect(canonicalScope(`/subscriptions/${SUB}/resourceGroups/${bad}`)).toBeNull();
    }
  });

  it('…and ACCEPTS the ones it rejected — a customer group name is not required to be Latin', () => {
    for (const good of ['中文', 'Δοκιμή', 'Проект', 'グループ1']) {
      expect(canonicalScope(`/subscriptions/${SUB}/resourceGroups/${good}`))
        .toBe(`/subscriptions/${SUB}/resourceGroups/${good}`);
    }
  });

  it('and a resource group may carry the characters Azure actually allows', () => {
    // Underscores, parentheses, periods and hyphens are all legal in a group name — refusing them would refuse
    // real customers' scopes, which is the opposite failure to accepting garbage.
    for (const g of ['rg_dev', 'rg(1)', 'rg.prod', 'rg-2026', 'Ünite_1']) {
      expect(canonicalScope(`/subscriptions/${SUB}/resourceGroups/${g}`))
        .toBe(`/subscriptions/${SUB}/resourceGroups/${g}`);
    }
  });
});

describe('sameScope — comparison folds the case Azure folds, canonicalisation does not', () => {
  it('two spellings of one group are the same place', () => {
    expect(sameScope(`/subscriptions/${SUB}/resourceGroups/Dev`, `/subscriptions/${SUB}/resourcegroups/dev/`)).toBe(true);
  });

  it('…while two different groups are not, and an unparseable scope matches nothing', () => {
    expect(sameScope(`/subscriptions/${SUB}/resourceGroups/Dev`, `/subscriptions/${SUB}/resourceGroups/Prod`)).toBe(false);
    expect(sameScope('nonsense', 'nonsense')).toBe(false); // never "equal because both are broken"
  });
});

describe('subscriptionOf', () => {
  it('reads the subscription out of either shape, lowercased', () => {
    expect(subscriptionOf(`/subscriptions/${SUB.toUpperCase()}/resourceGroups/Dev`)).toBe(SUB);
    expect(subscriptionOf('nonsense')).toBeNull();
  });
});

describe('grantAssignmentName — the shared name, and what it must and must not depend on', () => {
  it('is STABLE: two workspaces spelling the scope differently get the SAME name', () => {
    // This is the property the whole shared-grant model rests on. If it fails, the second workspace's deployment
    // tries to create a duplicate assignment and Azure refuses it.
    const a = grantAssignmentName(coords({ scope: `/subscriptions/${SUB}/resourceGroups/Dev` }));
    const b = grantAssignmentName(coords({ scope: `/Subscriptions/${SUB.toUpperCase()}/resourcegroups/DEV/` }));
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); // v5, RFC 4122 variant
  });

  it('CHANGES when the principal is recreated — the collision that made me add it', () => {
    /**
     * A service principal deleted and recreated keeps its application id and gets a NEW object id. Without the
     * object id in the name, the new principal would collide with the old assignment's name — and an assignment's
     * principal cannot be updated in place, so the deployment would fail with nothing to do about it
     * (review 2026-09-08, R6-01).
     */
    expect(grantAssignmentName(coords()))
      .not.toBe(grantAssignmentName(coords({ principalObjectId: '00000000-1111-2222-3333-444444444444' })));
  });

  it('CHANGES when the role definition is replaced — the same collision, one field along', () => {
    expect(grantAssignmentName(coords()))
      .not.toBe(grantAssignmentName(coords({
        roleDefinitionId: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      })));
  });

  it('CHANGES with the tenant and with the scope', () => {
    expect(grantAssignmentName(coords()))
      .not.toBe(grantAssignmentName(coords({ tenantId: '12345678-1234-1234-1234-123456789abc' })));
    expect(grantAssignmentName(coords()))
      .not.toBe(grantAssignmentName(coords({ scope: `/subscriptions/${SUB}/resourceGroups/Dev` })));
  });

  it('does NOT depend on the workspace or the attempt — that is the point of sharing', () => {
    // There is nowhere to pass either, and that absence is deliberate: including one would give each workspace
    // its own name for a single grant, which is exactly the duplicate Azure refuses.
    expect(Object.keys(coords()).sort()).toEqual(['principalObjectId', 'roleDefinitionId', 'scope', 'tenantId']);
  });

  it('no coordinate can contain the separator — which is WHY a collision is unreachable', () => {
    /**
     * AN HONEST CORRECTION. This test first claimed to prove the NUL separator prevents two coordinate sets
     * concatenating to one string. It proved nothing: a mutation swapping NUL for a SPACE left it green, because
     * the pair it compared differed in content anyway. The separator is not what makes a collision unreachable —
     * the VALIDATORS are, and that is the property worth asserting.
     *
     * `tenantId` and `principalObjectId` must be GUIDs; `scope` is canonicalised to a shape that admits only ARM
     * segment characters. None can hold a space, let alone a NUL. So the separator is defence in depth for the
     * day someone relaxes one of these — deliberate, and no longer described as the thing doing the work.
     */
    const c = coords({ scope: `/subscriptions/${SUB}/resourceGroups/Dev_1` });
    for (const field of [c.tenantId, c.principalObjectId, canonicalScope(c.scope)!]) {
      // Checked WITHOUT a control character in a regex — that is a lint error for a good reason, and the
      // property is clearer stated directly anyway.
      expect(field).not.toMatch(/\s/);
      expect(field.includes('\u0000')).toBe(false);
    }
    // …and a coordinate that DOES contain whitespace is refused before it can reach the hash at all.
    expect(() => grantAssignmentName(coords({ tenantId: `${TENANT} ` }))).toThrow(/tenantId/);
    expect(() => grantAssignmentName(coords({ principalObjectId: `${PRINCIPAL}\u0000` }))).toThrow(/principalObjectId/);
  });

  it('REFUSES coordinates it cannot use, loudly', () => {
    // A silently-wrong name is the failure this module exists to prevent, so an unusable input throws rather
    // than hashing into something reproducible but meaningless.
    expect(() => grantAssignmentName(coords({ scope: 'nonsense' }))).toThrow(/scope/);
    expect(() => grantAssignmentName(coords({ tenantId: 'not-a-guid' }))).toThrow(/tenantId/);
    expect(() => grantAssignmentName(coords({ principalObjectId: '' }))).toThrow(/principalObjectId/);
    expect(() => grantAssignmentName(coords({ roleDefinitionId: '   ' }))).toThrow(/roleDefinitionId/);
    /**
     * A NON-EMPTY STRING IS NOT A COORDINATE (review R11-05, which executed the counterexample). `not-an-arm-id`
     * used to be accepted: it hashed to a different name, so the observation that carried it marked the REAL
     * grant absent — a malformed input producing a false absence, which is exactly what the completeness rule
     * exists to prevent.
     */
    for (const bad of ['not-an-arm-id', `${ROLE}-v2`, '/providers/Microsoft.Authorization/roleDefinitions/nope',
      `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleAssignments/${SUB}`,
      // TOO BROAD is the dangerous direction (review R12-03, executed): a management-group segment matched with
      // `[^/]{1,90}` accepted a space and an embedded NUL, and a malformed id still hashes — to a DIFFERENT name,
      // which then marks the real grant absent. That is the very failure the validation was added to close.
      `/providers/Microsoft.Management/managementGroups/mg 1/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      `/providers/Microsoft.Management/managementGroups/mg\u00001/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      `/providers/Microsoft.Management/managementGroups//providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      // Round 13 executed these: a management group name is NARROWER than a resource group's — ASCII
      // alphanumeric start, no trailing period, ASCII set. Each of these still hashed to an identity Azure could
      // never have issued, and therefore still produced a false absence of the real grant.
      `/providers/Microsoft.Management/managementGroups/-mg/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      `/providers/Microsoft.Management/managementGroups/_/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      `/providers/Microsoft.Management/managementGroups/mg./providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      `/providers/Microsoft.Management/managementGroups/中文/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`]) {
      expect(() => grantAssignmentName(coords({ roleDefinitionId: bad }))).toThrow(/roleDefinitionId/);
    }
    // …while the three shapes ARM really returns are accepted.
    for (const good of [
      `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      `/providers/Microsoft.Management/managementGroups/mg-1/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      `/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
      // TOO NARROW was the other direction: Microsoft documents this resource-group-scoped shape on real
      // assignments, and the first grammar rejected it — which would have refused a legitimate customer grant.
      `/subscriptions/${SUB}/resourceGroups/Dev/providers/Microsoft.Authorization/roleDefinitions/${TENANT}`,
    ]) {
      expect(grantAssignmentName(coords({ roleDefinitionId: good }))).toMatch(/^[0-9a-f-]{36}$/);
    }
    // …including the runtime-erased cases a declared type does not stop.
    expect(() => grantAssignmentName(coords({ tenantId: undefined as never }))).toThrow(/tenantId/);
    expect(() => grantAssignmentName(coords({ roleDefinitionId: 42 as never }))).toThrow(/roleDefinitionId/);
  });
});

describe('grantKeyOf — the lookup key IS what the name is hashed from (review R11-04)', () => {
  it('folds the case the hash folds, so two spellings of one place are ONE row', () => {
    /**
     * The defect this exists to stop, executed by the reviewer: `canonicalScope` preserves a resource group's
     * case for the customer's eyes, `grantAssignmentName` folds it because Azure does — and the store was keeping
     * the preserved form while querying it exactly. `Dev` and `dev` therefore produced ONE grant id and TWO
     * stored strings, so a later observation could not find its own row and marked it absent.
     */
    const a = grantKeyOf(TENANT.toUpperCase(), `/subscriptions/${SUB}/resourceGroups/Dev`);
    const b = grantKeyOf(TENANT, `/Subscriptions/${SUB.toUpperCase()}/resourcegroups/dev/`);
    expect(a).toEqual(b);
    expect(a).toEqual({ tenantKey: TENANT, scopeKey: `/subscriptions/${SUB}/resourcegroups/dev` });
  });

  it('and the key AGREES with the name, which is the property that cannot be allowed to drift', () => {
    const key = grantKeyOf(TENANT, `/subscriptions/${SUB}/resourceGroups/Dev`)!;
    const viaDisplay = grantAssignmentName(coords({ scope: `/subscriptions/${SUB}/resourceGroups/Dev` }));
    const viaKey = grantAssignmentName(coords({ scope: key.scopeKey }));
    expect(viaDisplay).toBe(viaKey);
  });

  it('refuses what it cannot key', () => {
    expect(grantKeyOf('not-a-guid', `/subscriptions/${SUB}`)).toBeNull();
    expect(grantKeyOf(TENANT, 'nonsense')).toBeNull();
    expect(grantKeyOf(undefined, `/subscriptions/${SUB}`)).toBeNull();
  });
});
