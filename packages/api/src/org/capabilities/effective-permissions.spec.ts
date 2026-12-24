/**
 * The effective-permissions matcher — the replacement for the checkAccess probe that proved unusable against live
 * Azure. The fixtures are the REAL shapes returned for our test identity (VM Contributor + Network Contributor +
 * Reader at RG scope), so this is pinned against reality rather than an invented response.
 */
import { actionMatches, isActionAllowed, resolveEffectivePermissions } from './effective-permissions';

/** Trimmed from the live response for spotctl-test-full. */
const VMC = { actions: ['Microsoft.Authorization/*/read', 'Microsoft.Compute/virtualMachines/*', 'Microsoft.Compute/disks/write'], notActions: [] };
const NETC = { actions: ['Microsoft.Authorization/*/read', 'Microsoft.Network/*'], notActions: [] };
const READER = { actions: ['*/read'], notActions: [] };
const FULL = [VMC, NETC, READER];

describe('actionMatches', () => {
  it('a segment wildcard covers deeper actions', () => {
    expect(actionMatches('Microsoft.Compute/virtualMachines/*', 'Microsoft.Compute/virtualMachines/start/action')).toBe(true);
  });

  it('`*/read` covers every provider read — the Reader shape', () => {
    expect(actionMatches('*/read', 'Microsoft.Compute/virtualMachines/read')).toBe(true);
  });

  it('is CASE-INSENSITIVE — ARM does not preserve action casing across APIs', () => {
    // Comparing case-sensitively would silently deny an action the identity holds.
    expect(actionMatches('microsoft.compute/virtualmachines/*', 'Microsoft.Compute/virtualMachines/read')).toBe(true);
  });

  it('is ANCHORED — a pattern must not match a longer action by prefix', () => {
    expect(actionMatches('Microsoft.Compute/virtualMachines/read', 'Microsoft.Compute/virtualMachines/readExtra')).toBe(false);
  });

  it('does not treat regex characters in a pattern as regex', () => {
    // `.` is literal in an ARM action id; a naive matcher would let `MicrosoftXCompute/...` through.
    expect(actionMatches('Microsoft.Compute/x', 'MicrosoftXCompute/x')).toBe(false);
  });

  it('a bare `*` grants everything (the Owner shape)', () => {
    expect(actionMatches('*', 'anything/at/all')).toBe(true);
  });
});

describe('isActionAllowed', () => {
  it('permits what the live identity really holds', () => {
    expect(isActionAllowed(FULL, 'Microsoft.Compute/virtualMachines/read')).toBe(true);
    expect(isActionAllowed(FULL, 'Microsoft.Compute/virtualMachines/start/action')).toBe(true);
    expect(isActionAllowed(FULL, 'Microsoft.Network/publicIPAddresses/write')).toBe(true);
  });

  it('REFUSES what it does not hold — the discrimination checkAccess failed to make', () => {
    // This is the exact pair the live probe got wrong: it answered NotAllowed to both.
    expect(isActionAllowed(FULL, 'Microsoft.Authorization/roleAssignments/write')).toBe(false);
  });

  it('the PARTIAL identity (VM Contributor only) cannot write networking — half a union is not the union', () => {
    expect(isActionAllowed([VMC], 'Microsoft.Compute/virtualMachines/read')).toBe(true);
    expect(isActionAllowed([VMC], 'Microsoft.Network/publicIPAddresses/write')).toBe(false);
  });

  it('a NOROLE identity is permitted nothing', () => {
    expect(isActionAllowed([], 'Microsoft.Compute/virtualMachines/read')).toBe(false);
  });

  it('notActions subtract PER ROW — another role may legitimately re-grant an excluded action', () => {
    // CORRECTED 2026-07-27: this case previously asserted GLOBAL subtraction, with a confident comment explaining
    // the wrong rule. Azure's NotActions is not a deny; it narrows only its own role definition, and the effective
    // grant is the union over rows of (actions minus that row's notActions). Global subtraction would PERMANENTLY
    // FALSE-DENY an account that really holds the permission — worse than over-granting, because it breaks a
    // working customer. (Azure's real deny mechanism is a DENY ASSIGNMENT, which this endpoint never returns.)
    const rows = [{ actions: ['Microsoft.Compute/*'] }, { actions: [], notActions: ['Microsoft.Compute/virtualMachines/delete'] }];
    expect(isActionAllowed(rows, 'Microsoft.Compute/virtualMachines/delete')).toBe(true); // row 1 grants it cleanly
    expect(isActionAllowed(rows, 'Microsoft.Compute/virtualMachines/read')).toBe(true);
  });

  it('a row that grants AND excludes the same action does not grant it', () => {
    expect(isActionAllowed([{ actions: ['Microsoft.Compute/*'], notActions: ['Microsoft.Compute/virtualMachines/delete'] }], 'Microsoft.Compute/virtualMachines/delete')).toBe(false);
  });
});

describe('resolveEffectivePermissions', () => {
  it('ALL requested actions must be permitted for `allowed`', () => {
    expect(resolveEffectivePermissions(['Microsoft.Compute/virtualMachines/read', 'Microsoft.Network/publicIPAddresses/write'], FULL)).toBe('allowed');
    expect(resolveEffectivePermissions(['Microsoft.Compute/virtualMachines/read', 'Microsoft.Authorization/roleAssignments/write'], FULL)).toBe('denied');
  });

  it('an ABSENT or EMPTY response is inconclusive, never denied', () => {
    // "Azure returned nothing" and "Azure said no" are different facts, and only one may mark a capability denied —
    // otherwise a transient failure strips a working account's capability.
    expect(resolveEffectivePermissions(['x/y'], null)).toBe('inconclusive');
    expect(resolveEffectivePermissions(['x/y'], [])).toBe('inconclusive');
  });

  it('asking for NOTHING proves nothing', () => {
    expect(resolveEffectivePermissions([], FULL)).toBe('inconclusive');
  });
});

/**
 * THE INTEGRATION CONDITION a review attached to its CLEAN verdict (2026-08-29): a failed deny read must never
 * masquerade as "no denies". An earlier attempt at the wiring omitted the deny input on failure, which reads as the
 * historic roles-only behaviour and answers `allowed` — an outage silently becoming proof that nothing blocks the
 * action.
 */
describe('resolveEffectivePermissions — the three deny states are distinct', () => {
  const GRANTS = [{ actions: ['Microsoft.Compute/*'] }];
  const ACTION = 'Microsoft.Compute/virtualMachines/start/action';
  const SCOPE = '/subscriptions/sub-1';

  it('OMITTED means the caller does not consider denies — the historic behaviour, still allowed', () => {
    expect(resolveEffectivePermissions([ACTION], GRANTS)).toBe('allowed');
    expect(resolveEffectivePermissions([ACTION], GRANTS, false, null)).toBe('allowed');
  });

  it('UNAVAILABLE means we tried and failed — inconclusive, never allowed', () => {
    expect(resolveEffectivePermissions([ACTION], GRANTS, false, { status: 'unavailable' })).toBe('inconclusive');
  });

  it('READ with an empty list is a real answer — allowed', () => {
    expect(resolveEffectivePermissions([ACTION], GRANTS, false, {
      status: 'read', assignments: [], scope: SCOPE, principalObjectId: 'me', principalGroupIds: null,
    })).toBe('allowed');
  });

  it('READ with a covering deny denies, whatever the roles grant', () => {
    const blocking = [{
      properties: {
        scope: SCOPE,
        permissions: [{ actions: ['Microsoft.Compute/*'] }],
        principals: [{ id: 'me', type: 'ServicePrincipal' }],
      },
    }];
    expect(resolveEffectivePermissions([ACTION], GRANTS, false, {
      status: 'read', assignments: blocking, scope: SCOPE, principalObjectId: 'me', principalGroupIds: null,
    })).toBe('denied');
  });

  it('READ with an unevaluable deny is inconclusive — not allowed, not denied', () => {
    const groupTargeted = [{
      properties: {
        scope: SCOPE,
        permissions: [{ actions: ['Microsoft.Compute/*'] }],
        principals: [{ id: 'some-group', type: 'Group' }],
      },
    }];
    expect(resolveEffectivePermissions([ACTION], GRANTS, false, {
      status: 'read', assignments: groupTargeted, scope: SCOPE, principalObjectId: 'me', principalGroupIds: null,
    })).toBe('inconclusive');
  });

  it('a role grant that is absent is still denied, regardless of the deny side', () => {
    expect(resolveEffectivePermissions(['Microsoft.Storage/x/read'], GRANTS, false, { status: 'unavailable' })).toBe('denied');
  });
});
