/**
 * TEST-ONLY builder for `AccountRefV1` (seam-rewire-DESIGN §Step 0a point (i)). The two non-secret record locators
 * `orgScopeId` + `accountRecordId` (BLOCKER #0) are TYPE-required on `AccountRefV1`, so a fixture that hand-builds a
 * ref must supply them. This builder stamps explicit synthetic defaults (so a fixture can never silently omit them)
 * while letting a test override any field. It is NOT the production producer — runtime, org-bound producers use
 * `accountRefFromAccountDoc(ctx, account)`; fixtures (which have no OrgContext) use THIS.
 */
import type { AccountRefV1 } from '../provider-seam';

/** Build an AccountRefV1 for tests with the two required record locators defaulted; override any field. */
export function makeAccountRefFixture(over: Partial<AccountRefV1> & { provider: AccountRefV1['provider']; accountScopeId: string }): AccountRefV1 {
  return {
    orgScopeId: 'org-fixture', // synthetic non-secret org locator (overridable)
    accountRecordId: 'acct-fixture', // synthetic non-secret account-row locator (overridable)
    ...over,
  };
}
