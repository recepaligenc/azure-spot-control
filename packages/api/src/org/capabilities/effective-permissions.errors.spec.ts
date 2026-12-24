/**
 * The effective-permissions resolver's FAILURE paths.
 *
 * The bug this whole area came from was not a wrong answer — it was a probe that failed SILENTLY and read as
 * "inconclusive" forever. So the shapes that matter most are the malformed ones, and each case below asserts that
 * an unusable response never becomes a DENIAL: a denial marks a capability `denied`, which §6a.2 makes
 * un-clearable by the owner's retry token, so turning "we could not tell" into "no" would strip a working account.
 */
import { resolveEffectivePermissions, isActionAllowed, actionMatches } from './effective-permissions';

const ACT = ['Microsoft.Compute/virtualMachines/read'];

describe('effective permissions — unusable responses are INCONCLUSIVE, never denied', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty array', []],
  ])('%s → inconclusive', (_label, sets) => {
    expect(resolveEffectivePermissions(ACT, sets as never)).toBe('inconclusive');
  });

  it('a row with NO actions key is not a grant, but the response is still usable → denied, not inconclusive', () => {
    // The distinction: the response ARRIVED and said this identity has an empty role. That is an answer.
    expect(resolveEffectivePermissions(ACT, [{}])).toBe('denied');
  });

  it('a row whose actions are an empty list denies rather than throwing', () => {
    expect(resolveEffectivePermissions(ACT, [{ actions: [], notActions: [] }])).toBe('denied');
  });

  it('asking for NO actions proves nothing — inconclusive, never a vacuous `allowed`', () => {
    // `[].every(...)` is TRUE in JavaScript, so a naive implementation would report a bundle with no actions as
    // fully granted. That would hand out a capability nobody checked.
    expect(resolveEffectivePermissions([], [{ actions: ['*'] }])).toBe('inconclusive');
  });

  it('ALL requested actions must pass — one missing is a denial, not a partial pass', () => {
    const sets = [{ actions: ['Microsoft.Compute/virtualMachines/read'] }];
    expect(resolveEffectivePermissions(['Microsoft.Compute/virtualMachines/read', 'Microsoft.Network/x/write'], sets)).toBe('denied');
  });
});

describe('matcher robustness — malformed patterns must not throw or over-grant', () => {
  it('tolerates surrounding whitespace on both sides', () => {
    expect(actionMatches('  Microsoft.Compute/virtualMachines/*  ', ' Microsoft.Compute/virtualMachines/read ')).toBe(true);
  });

  it('an empty pattern grants nothing', () => {
    expect(actionMatches('', 'Microsoft.Compute/virtualMachines/read')).toBe(false);
  });

  it('a pattern with regex metacharacters is matched LITERALLY, not as a regex', () => {
    // Without escaping, `Microsoft.Compute/x` would match `MicrosoftXCompute/x` and over-grant.
    expect(actionMatches('Microsoft.Compute/x', 'MicrosoftXCompute/x')).toBe(false);
    expect(actionMatches('a+b/read', 'aab/read')).toBe(false);
  });

  it('an undefined notActions list is treated as empty, not as a total denial', () => {
    expect(isActionAllowed([{ actions: ['*'] }], 'anything/read')).toBe(true);
  });
});
