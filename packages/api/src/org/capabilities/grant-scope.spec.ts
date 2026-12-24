/**
 * The grant-scope check (codex finding, 2026-07-27): a VM-scoped operation must not mutate a child resource that
 * lives outside the scope the operator actually granted. Every case below is a way the check could quietly say yes.
 */
import { resourceInGrantScope, parseResourceId, assertInGrantScope, OutOfGrantScopeError, type GrantScope } from './grant-scope';

const SUB = '11111111-2222-3333-4444-555555555555';
const rgScope: GrantScope = { subscriptionId: SUB, resourceGroup: 'spot-rg' };
const subScope: GrantScope = { subscriptionId: SUB, resourceGroup: null };
const id = (sub: string, rg: string | null, tail = '/providers/Microsoft.Compute/disks/d1') =>
  rg ? `/subscriptions/${sub}/resourceGroups/${rg}${tail}` : `/subscriptions/${sub}${tail}`;

describe('resourceInGrantScope', () => {
  it('accepts a resource in the granted resource group', () => {
    expect(resourceInGrantScope(id(SUB, 'spot-rg'), rgScope)).toBe(true);
  });

  it('REFUSES a resource in a different resource group — the escape this exists for', () => {
    // A managed disk may live in another RG than its VM, so adopt could otherwise stamp a resource the operator
    // never put in scope, using a credential that was genuinely allowed to do it.
    expect(resourceInGrantScope(id(SUB, 'other-rg'), rgScope)).toBe(false);
  });

  it('REFUSES a resource in another SUBSCRIPTION even when the RG name matches', () => {
    // RG names are not unique across subscriptions; comparing them alone would let `spot-rg` in someone else's
    // subscription pass a grant scoped to `spot-rg` in this one.
    expect(resourceInGrantScope(id('99999999-8888-7777-6666-555555555555', 'spot-rg'), rgScope)).toBe(false);
  });

  it('a subscription-wide grant covers every RG in THAT subscription, and no other', () => {
    expect(resourceInGrantScope(id(SUB, 'any-rg'), subScope)).toBe(true);
    expect(resourceInGrantScope(id('99999999-8888-7777-6666-555555555555', 'any-rg'), subScope)).toBe(false);
  });

  it('a subscription-level resource is outside an RG-scoped grant, but inside a subscription-wide one', () => {
    expect(resourceInGrantScope(id(SUB, null), rgScope)).toBe(false);
    expect(resourceInGrantScope(id(SUB, null), subScope)).toBe(true);
  });

  it('folds case — Azure does not preserve segment casing across APIs', () => {
    expect(resourceInGrantScope(`/SUBSCRIPTIONS/${SUB.toUpperCase()}/RESOURCEGROUPS/SPOT-RG/x`, rgScope)).toBe(true);
    expect(resourceInGrantScope(id(SUB, 'spot-rg'), { subscriptionId: SUB.toUpperCase(), resourceGroup: 'SPOT-RG' })).toBe(true);
  });

  it('tolerates the `resourcegroups` spelling and a trailing slash', () => {
    expect(resourceInGrantScope(`/subscriptions/${SUB}/resourcegroups/spot-rg/x/`, rgScope)).toBe(true);
  });

  it.each([
    ['an empty id', ''],
    ['a bare name', 'my-disk'],
    ['a relative path', 'resourceGroups/spot-rg/x'],
    ['a URL', 'https://management.azure.com/subscriptions/x'],
    ['a near-miss prefix', '/subscription/abc/resourceGroups/spot-rg/x'],
  ])('FAILS CLOSED on %s — an id we cannot parse is not a safe id', (_label, bad) => {
    expect(resourceInGrantScope(bad, rgScope)).toBe(false);
    expect(resourceInGrantScope(bad, subScope)).toBe(false);
  });

  it('does not accept an RG whose name merely PREFIXES the granted one', () => {
    // `spot-rg-2` starts with `spot-rg`; a substring comparison would wave it through.
    expect(resourceInGrantScope(id(SUB, 'spot-rg-2'), rgScope)).toBe(false);
  });
});

describe('parseResourceId', () => {
  it('extracts both parts, and null RG for a subscription-level id', () => {
    expect(parseResourceId(id(SUB, 'spot-rg'))).toEqual({ subscriptionId: SUB, resourceGroup: 'spot-rg' });
    expect(parseResourceId(id(SUB, null))).toEqual({ subscriptionId: SUB, resourceGroup: null });
  });

  it('returns null rather than a partial guess on an unparseable id', () => {
    expect(parseResourceId('nonsense')).toBeNull();
  });
});

describe('assertInGrantScope', () => {
  it('throws OutOfGrantScopeError for an out-of-scope resource', () => {
    expect(() => assertInGrantScope(id(SUB, 'other-rg'), rgScope)).toThrow(OutOfGrantScopeError);
  });

  it('the error message carries NO resource id or subscription — it can reach a client', () => {
    // The id names another group's (or tenant's) resource; §5.4 keeps it out of the response while §3.7 keeps it
    // available to the operator through the error's own properties.
    try {
      assertInGrantScope(id(SUB, 'other-rg'), rgScope);
      throw new Error('should have thrown');
    } catch (err) {
      const e = err as OutOfGrantScopeError;
      expect(e.message).toBe('resource is outside the granted scope');
      expect(e.message).not.toContain(SUB);
      expect(e.message).not.toContain('other-rg');
      expect(e.resourceId).toContain('other-rg'); // …but the operator can still find it
    }
  });

  it('does not throw for an in-scope resource', () => {
    expect(() => assertInGrantScope(id(SUB, 'spot-rg'), rgScope)).not.toThrow();
  });
});
