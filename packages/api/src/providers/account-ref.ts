/**
 * The BLOCKER #0 producer + ctx-bound resolver (seam-rewire-DESIGN §1.1.1) — the ONE sanctioned way a runtime,
 * org-bound module turns a stored `AccountDoc` into the SECRETLESS `AccountRefV1` the provider seam takes, plus the
 * resolver that turns that ref back into the `AccountDoc` to decrypt — closed over the request's `OrgContext`.
 *
 * WHY this exists (the cross-org credential-confusion this closes): `AccountRefV1.accountScopeId` (the subscription)
 * is NOT unique on a shared subscription — two orgs' `AccountDoc`s share it. So a resolver that picked the row by
 * subscription (or that TRUSTED a caller-supplied `orgScopeId`) could decrypt the WRONG org's secret. The fix is two
 * non-secret record locators on the ref (`orgScopeId`, `accountRecordId`) PLUS the invariant that the resolver is
 * bound to the SERVER-RESOLVED ctx and treats `orgScopeId` as a MUST-MATCH HINT, never the authority.
 *
 * SECRETLESS (§5.3): this producer copies ONLY non-secret identity fields — never `spSecretEnc`/`spCertEnc`. The
 * decrypt stays in the one existing seam (`MtAzureCredentialFactory`, reached through `AzureIdentityModel`).
 */
import type { AccountRefV1 } from './provider-seam';
import type { AccountDoc } from '../org/repos/accounts.repo';
import type { OrgContext } from '../org/org.service';

/**
 * The ONLY sanctioned producer of a runtime, org-bound `AccountRefV1` from a stored `AccountDoc`. It STAMPS
 * `orgScopeId = ctx.orgId` (the server-resolved authority, never a caller value) and `accountRecordId = account._id`,
 * and ASSERTS `account.orgId === ctx.orgId` — so a doc fetched outside the caller's org (a bug/misroute) can never
 * be turned into a ref that selects a foreign collection. A hand-built ref can never silently omit these fields
 * (they are type-required on `AccountRefV1`) nor point at another org (this helper is the choke point).
 */
export function accountRefFromAccountDoc(ctx: OrgContext, account: AccountDoc): AccountRefV1 {
  if (account.orgId !== ctx.orgId) {
    // defense-in-depth: the doc must belong to the caller's org (the collection name is the real boundary, this is
    // the redundant stamp check) — a mismatch is a misroute/bug, never silently honored into a cross-org ref.
    throw new Error('Account record org does not match the request org context');
  }
  return {
    provider: 'azure',
    accountScopeId: account.subscriptionId,
    orgScopeId: ctx.orgId, // the SERVER-RESOLVED authority — never a caller-supplied value
    accountRecordId: account._id, // the exact AccountDoc row within the org's collection
    azureTenantId: account.azureTenantId,
    azureSpClientId: account.spClientId,
    azureScopeRg: account.scopeRg ?? null, // the stored Step-5 scope — drives list(rg) vs listAll() (non-secret)
    secretExpiresAt: account.secretExpiresAt ? account.secretExpiresAt.toISOString() : null,
  };
}

/** Looks up an `AccountDoc` by id within ONE org's collection (the org-scoped accounts repo `get(ctx, id)`). */
export type OrgScopedAccountLookup = (ctx: OrgContext, accountRecordId: string) => Promise<AccountDoc | null>;

/**
 * Build a `resolveAccountDoc` closed over the request's `OrgContext` (seam-rewire-DESIGN §1.1.1, the ctx-bound
 * resolver) — the input to `AzureIdentityModel`. The ctx is the AUTHORITY; the ref is UNTRUSTED input:
 *  - it asserts `acct.orgScopeId === ctx.orgId` BEFORE any lookup — a forged/stale org id ⇒ `null` (no mint, never
 *    cross-org), exactly as a forged id is absent from the caller's own collection today;
 *  - it then reads `accounts.get(ctx, acct.accountRecordId)` — org-collection-scoped, identical to the safe path.
 * It is obtained PER-CONTEXT (inside the request handler / the worker's per-org loop), NEVER a singleton trusting
 * `acct.orgScopeId`. The wiring that injects it into the running modules is Steps 1–5 (NOT this pass).
 */
export function makeOrgBoundAccountDocResolver(
  ctx: OrgContext,
  lookup: OrgScopedAccountLookup,
): (acct: AccountRefV1) => Promise<AccountDoc | null> {
  return (acct: AccountRefV1): Promise<AccountDoc | null> => {
    // FORGED/STALE org id ⇒ no mint, never cross-org. `orgScopeId` is a must-match hint, the ctx is the authority.
    if (acct.orgScopeId !== ctx.orgId) return Promise.resolve(null);
    return lookup(ctx, acct.accountRecordId); // org-collection-scoped, identical to the safe path
  };
}
