/**
 * Edge cases for the effective-permissions matcher. This is the newest security-critical code in the repo and it
 * decides whether a customer's cloud may be touched, so the shapes below are the ones Azure really produces —
 * including the two that turned out to be gaps rather than curiosities.
 */
import { actionMatches, isActionAllowed, resolveEffectivePermissions, type EffectivePermissionSet } from './effective-permissions';

describe('wildcard shapes ARM actually emits', () => {
  it('a wildcard in the MIDDLE of a pattern', () => {
    // e.g. `Microsoft.Compute/*/read` — a real shape in custom roles.
    expect(actionMatches('Microsoft.Compute/*/read', 'Microsoft.Compute/virtualMachines/read')).toBe(true);
    expect(actionMatches('Microsoft.Compute/*/read', 'Microsoft.Network/publicIPAddresses/read')).toBe(false);
  });

  it('tolerates multiple wildcards, though ARM allows only ONE per action string', () => {
    // Kept as robustness, NOT as a claim about what Azure emits — an earlier comment said "ARM actually emits"
    // these, which is false: a custom role permits a single wildcard per action.
    expect(actionMatches('Microsoft.*/virtualMachines/*', 'Microsoft.Compute/virtualMachines/start/action')).toBe(true);
  });

  it('a trailing wildcard covers a deeper segment', () => {
    // Corrected: an earlier version claimed `X/*` covers the BARE `X`, which was false and untested. It covers
    // `X/<something>`; the bare prefix is a different string.
    expect(actionMatches('Microsoft.Network/*', 'Microsoft.Network/read')).toBe(true);
    expect(actionMatches('Microsoft.Network/*', 'Microsoft.Network')).toBe(false);
  });

  it('a wildcard does NOT leak across the provider boundary when the prefix is literal', () => {
    expect(actionMatches('Microsoft.Compute/*', 'Microsoft.ComputeX/virtualMachines/read')).toBe(false);
  });
});

describe('notActions edge shapes', () => {
  it('a WILDCARD notAction subtracts a whole family', () => {
    const sets: EffectivePermissionSet[] = [{ actions: ['*'], notActions: ['Microsoft.Authorization/*/write'] }];
    expect(isActionAllowed(sets, 'Microsoft.Authorization/roleAssignments/write')).toBe(false);
    expect(isActionAllowed(sets, 'Microsoft.Compute/virtualMachines/write')).toBe(true);
  });

  it('notActions matching is CASE-INSENSITIVE too — a casing difference must not re-grant an excluded action', () => {
    // If exclusions were case-sensitive while grants were not, an excluded action could slip through.
    const sets: EffectivePermissionSet[] = [{ actions: ['*'], notActions: ['microsoft.compute/virtualmachines/DELETE'] }];
    expect(isActionAllowed(sets, 'Microsoft.Compute/virtualMachines/delete')).toBe(false);
  });

  it('an exclusion in one row does NOT beat a clean grant in another (per-row semantics)', () => {
    const sets: EffectivePermissionSet[] = [
      { actions: ['Microsoft.Compute/*'] },
      { actions: [], notActions: ['Microsoft.Compute/virtualMachines/delete'] },
    ];
    expect(isActionAllowed(sets, 'Microsoft.Compute/virtualMachines/delete')).toBe(true);
  });
});

describe('DATA actions are a separate plane — a control-plane grant must not satisfy one', () => {
  it('a data action is NOT granted by a matching CONTROL-plane pattern', () => {
    // Azure separates `actions` (control plane) from `dataActions` (data plane) precisely because they are
    // different authority. Answering a data-action question from `actions` would over-grant — the dangerous
    // direction — so the resolver must not silently treat them as one pool.
    const sets: EffectivePermissionSet[] = [{ actions: ['Microsoft.Storage/*'], dataActions: [] }];
    expect(isActionAllowed(sets, 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read', true)).toBe(false);
  });

  it('a data action IS granted by a matching dataActions pattern', () => {
    const sets: EffectivePermissionSet[] = [{ actions: [], dataActions: ['Microsoft.Storage/*/blobs/read'] }];
    expect(isActionAllowed(sets, 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read', true)).toBe(true);
  });

  it('notDataActions subtract from the data plane', () => {
    const sets: EffectivePermissionSet[] = [{ dataActions: ['*'], notDataActions: ['Microsoft.Storage/*/blobs/delete'] }];
    expect(isActionAllowed(sets, 'Microsoft.Storage/x/blobs/delete', true)).toBe(false);
    expect(isActionAllowed(sets, 'Microsoft.Storage/x/blobs/read', true)).toBe(true);
  });

  it('a CONTROL action is not granted by a dataActions pattern either — the separation cuts both ways', () => {
    const sets: EffectivePermissionSet[] = [{ actions: [], dataActions: ['*'] }];
    expect(isActionAllowed(sets, 'Microsoft.Compute/virtualMachines/read')).toBe(false);
  });
});

describe('scale and hostile input', () => {
  it('handles a role with hundreds of actions without pathological behaviour', () => {
    const many = Array.from({ length: 800 }, (_, i) => `Microsoft.Fake${i}/things/read`);
    const sets: EffectivePermissionSet[] = [{ actions: [...many, 'Microsoft.Compute/virtualMachines/read'] }];
    expect(isActionAllowed(sets, 'Microsoft.Compute/virtualMachines/read')).toBe(true);
  });

  it('a pattern of only wildcards does not become a catastrophic regex', () => {
    // `.*.*.*` style patterns are the classic ReDoS shape (§5.1). The match must still return promptly.
    const start = Date.now();
    expect(actionMatches('*/*/*/*/*/*', 'a/b/c/d/e/f')).toBe(true);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('a requested action with surrounding whitespace still matches', () => {
    expect(isActionAllowed([{ actions: ['Microsoft.Compute/*'] }], '  Microsoft.Compute/virtualMachines/read  ')).toBe(true);
  });

  it('resolve is unaffected by duplicate requested actions', () => {
    const sets: EffectivePermissionSet[] = [{ actions: ['Microsoft.Compute/*'] }];
    expect(resolveEffectivePermissions(['Microsoft.Compute/x', 'Microsoft.Compute/x'], sets)).toBe('allowed');
  });
});
