import { isAzureTenantId } from './azure-tenant-id';
import { isAzureGuid } from '../../org/mt-onboarding/id-grammar';

describe('the Azure tenant-id grammar lives in the Azure module, and onboarding shares that exact function', () => {
  /**
   * It lived in an onboarding helper because onboarding needed it first. That stopped being right when the
   * event-source service began deriving an account's provider from whether it carries a well-formed tenant: an
   * event-source service reaching into an onboarding module for a cloud identity rule is the wrong dependency
   * direction — onboarding is a FLOW, a tenant id is an Azure IDENTITY fact that outlives any flow.
   */
  it('accepts a real tenant id and refuses what only looks like one', () => {
    expect(isAzureTenantId('3f2c1b8a-9d41-4e7f-b6a2-5c8e0d13a947')).toBe(true);
    expect(isAzureTenantId('3F2C1B8A-9D41-4E7F-B6A2-5C8E0D13A947')).toBe(true); // ARM ids are case-insensitive
    // NB: 'a' and 'b' ARE hex digits — my first "obviously invalid" example here was a perfectly valid GUID,
    // which is a good reminder that a negative fixture needs checking as carefully as a positive one.
    for (const bad of ['', '   ', 'tenant-1', '3f2c1b8a-9d41-4e7f-b6a2', 'zzzzzzzz-9d41-4e7f-b6a2-5c8e0d13a947',
      '3f2c1b8a9d414e7fb6a25c8e0d13a947', ' 3f2c1b8a-9d41-4e7f-b6a2-5c8e0d13a947']) {
      expect(isAzureTenantId(bad)).toBe(false);
    }
  });

  it('takes `unknown`, because a declared type is not runtime evidence', () => {
    // Used against persisted documents and at trust boundaries, where "it is typed string" proves nothing.
    for (const v of [undefined, null, 42, {}, [], Symbol('s')]) expect(isAzureTenantId(v as never)).toBe(false);
  });

  it('and onboarding exports the SAME FUNCTION, not an equivalent one', () => {
    /**
     * IDENTITY, not equivalence. The first version compared the two over five fixtures, which two duplicated
     * implementations would also pass. This cannot be satisfied by a copy.
     *
     * WHAT IT DOES NOT PROVE, since the earlier name claimed it: that no OTHER tenant validator exists anywhere
     * in the repository. It proves these two imports are one function, which is the property the move was for
     * (review, 2026-08-31). A repository-wide claim would need a source scan, and inventing one to justify the
     * name would be the wrong way round.
     */
    expect(isAzureGuid).toBe(isAzureTenantId);
  });
});
