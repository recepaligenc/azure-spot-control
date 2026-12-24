/**
 * The Azure CostReader adapter — the Azure realization of the shared `CostReaderV1` seam. ADDITIVE & thin: it
 * DELEGATES to the EXISTING `CostManagementService` (`subscriptionTotal` / `monthToDate`), which is unchanged, and
 * only maps the existing `BilledResult` into the cloud-agnostic `BilledResultV1` (the SAME shape the finance layer
 * consumes, so per-account financials work cross-cloud unchanged).
 *
 * DOMAIN §3 HONESTY (each tested):
 *  - `accountTotalMtd` → `subscriptionTotal` = the WHOLE-subscription real bill (all services). So a DEALLOCATED box
 *    is NOT free — its OS/data disks + public IP still appear in billed actuals (the existing service is unfiltered).
 *  - `managedSliceMtd` REQUIRES the org nonce and forwards it to the spotOrg-tag-scoped `monthToDate` — it NEVER sums
 *    another org on a shared subscription (the §5.2 leak the required-nonce signature prevents).
 *  - `forbidden` (account lacks Cost Management Reader) / `unavailable` (transient) map straight through — NEVER $0
 *    for "couldn't read". A genuine ok-0 (no managed spend yet) stays ok-0, distinct from "couldn't read".
 */
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, BilledResultV1, CostReaderV1, ProviderCredentialV1 } from '../provider-seam';
import type { BilledResult } from '../../pricing/cost-management.service';
import type { AccountRef } from '../../azure/azure-credential';
import { accountRefV1ToAzureAccountRef, toAzureAccountRefWithCred } from './azure-locator';

/** The credential SOURCE the reader mints through (= `IdentityModelV1.credentialFor`). See AzurePowerControl. */
export type AzureCredentialSource = (acct: AccountRefV1) => Promise<ProviderCredentialV1>;

/** The narrow surface of the existing CostManagementService this adapter delegates to (§3.6 named seam). */
export interface AzureCostPort {
  subscriptionTotal(account: AccountRef, accountScope?: string, opts?: { fresh?: boolean }): Promise<BilledResult>;
  monthToDate(account: AccountRef, orgNonce?: string, opts?: { fresh?: boolean }): Promise<BilledResult>;
}

/** Map the existing project `BilledResult` → the cloud-agnostic `BilledResultV1` (forbidden/unavailable → null actual). */
function toBilledResultV1(r: BilledResult): BilledResultV1 {
  if (r.status === 'ok') return { status: 'ok', actual: r.actual, currency: r.currency };
  // forbidden / unavailable: NEVER $0 for "couldn't read" — null actual + null currency (DOMAIN §3).
  return { status: r.status, actual: null, currency: null,
    ...(r.status === 'unavailable' && r.retryAt ? { retryAt: r.retryAt } : {}) };
}

@Injectable()
export class AzureCostReader implements CostReaderV1 {
  /**
   * @param cost the EXISTING CostManagementService (an `AzureCostPort`). In tests a fake; in a future wiring the real
   *        service. Optional default throws loudly so an unwired reader never silently returns a fabricated number.
   *
   * ⚠️ CREDENTIAL CONTRACT (rewire wave): the seam's `AccountRefV1` is SECRETLESS by design (§5.3) — the `AccountRef`
   * derived via `accountRefV1ToAzureAccountRef` carries NO secret. The live `CostManagementService.getManagementToken`
   * resolves the credential via `credentialFor`, so a future wiring MUST route the decrypted credential through the
   * DECRYPT path (`MtAzureCredentialFactory` / `AzureIdentityModel`) or a credential-bearing port — NOT this bare ref.
   * Out of scope in this additive wave (no real cost query runs here).
   */
  constructor(
    @Optional()
    private readonly cost: AzureCostPort = {
      subscriptionTotal: () => {
        throw new Error('CostManagementService not wired (inject it; live = GATE-D)');
      },
      monthToDate: () => {
        throw new Error('CostManagementService not wired (inject it; live = GATE-D)');
      },
    },
    /**
     * The credential SOURCE (= `IdentityModelV1.credentialFor`). @Optional default returns null so an UNWIRED reader
     * derives the bare secretless ref exactly as before (no behavior change this pass); a wired source mints +
     * attaches the credential adapter-side before delegating (seam-rewire-DESIGN §1.3 Option A). Mocked-only here.
     */
    @Optional()
    private readonly credentialFor: AzureCredentialSource = async () => null as unknown as ProviderCredentialV1,
  ) {}

  /** Derive the Azure-internal `AccountRef` from the secretless ref, minting + attaching the credential when a source
   *  is wired (else the bare ref, unchanged). Centralized so every cost read carries the credential the same way. */
  private async accountFor(acct: AccountRefV1): Promise<AccountRef> {
    const account = accountRefV1ToAzureAccountRef(acct); // throws on a non-azure / unscopeable account, before any call
    const cred = await this.credentialFor(acct);
    return cred ? toAzureAccountRefWithCred(account, cred) : account;
  }

  async accountTotalMtd(acct: AccountRefV1): Promise<BilledResultV1> {
    const account = await this.accountFor(acct);
    // whole-subscription real bill (all services — incl. disks + public IP); the account-admin path, NO nonce filter.
    return toBilledResultV1(await this.cost.subscriptionTotal(account));
  }

  async accountTotalForOrgMtd(acct: AccountRefV1, orgScope: string): Promise<BilledResultV1> {
    // BLOCKER #3 (seam-rewire-DESIGN §2.4): the ORG-SCOPED account total. The org nonce is REQUIRED at runtime — a
    // blank nonce would fall through to the UN-scoped whole-subscription total, leaking OTHER orgs' spend on a shared
    // subscription (§5.2). Refuse a blank nonce as "couldn't read" (unavailable, NEVER $0, NEVER an unscoped query) —
    // checked BEFORE any credential mint or query (no side effect on a refused read).
    if (typeof orgScope !== 'string' || orgScope.trim() === '') {
      return { status: 'unavailable', actual: null, currency: null };
    }
    const account = await this.accountFor(acct);
    // forward the nonce → `subscriptionTotal(account, nonce)` which FILTERS by the spotOrg tag (the existing
    // org-scoped behavior the finance overview relies on) — preserving current behavior, never the un-scoped total.
    return toBilledResultV1(await this.cost.subscriptionTotal(account, orgScope));
  }

  async managedSliceMtd(acct: AccountRefV1, orgScope: string, opts?: { fresh?: boolean }): Promise<BilledResultV1> {
    // The org nonce is REQUIRED at runtime, not just in the type. A blank nonce would query the WHOLE managed slice
    // across every org on a shared subscription (a cross-org leak, §5.2). Refuse as "couldn't read" (unavailable,
    // NEVER $0 and NEVER an unscoped query) rather than sum another org's spend — BEFORE any credential mint or query.
    if (typeof orgScope !== 'string' || orgScope.trim() === '') {
      return { status: 'unavailable', actual: null, currency: null };
    }
    const account = await this.accountFor(acct);
    // forward the nonce → the spotOrg-tag-scoped MTD so a shared subscription never sums another org (§5.2).
    return toBilledResultV1(await this.cost.monthToDate(account, orgScope, opts));
  }
}
