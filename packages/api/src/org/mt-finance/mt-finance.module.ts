import { Controller, Get, Inject, Injectable, Module, UseGuards } from '@nestjs/common';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { AzureModule } from '../../azure/azure.module';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { PricingModule } from '../../pricing/pricing.module';
import { MongoAccountsRepo, type AccountDoc } from '../repos/accounts.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { CostManagementService, type BilledResult } from '../../pricing/cost-management.service';
import { AzureSeamFactory } from '../../providers/azure/azure-seam-factory';
import { accountRefFromAccountDoc } from '../../providers/account-ref';
import type { BilledResultV1, ProviderSeamFactory } from '../../providers/provider-seam';

/** The DI token for the per-context provider seam factory mt-finance reads cost through (the Step-1 seam rewire). */
export const FINANCE_SEAMS = Symbol('FINANCE_SEAMS');

/**
 * Map the cloud-agnostic seam `BilledResultV1` back to the api's `BilledResult` — the WIRE shape mt-finance has
 * always returned (and that `mt-dashboard`/`mt-observability`/the web row mapper consume). The two differ ONLY in
 * the non-`ok` arm: `BilledResultV1` carries `actual:null, currency:null` on `forbidden`/`unavailable`, whereas the
 * api `BilledResult` carries only `{ status }`. Stripping the null fields keeps the rewired response BYTE-IDENTICAL
 * to the direct-call path (no new keys on a forbidden/unavailable account) — a pure, behavior-preserving adaptation.
 */
function billedV1ToApi(r: BilledResultV1): BilledResult {
  if (r.status === 'ok') return { status: 'ok', actual: r.actual ?? 0, currency: r.currency ?? '' };
  return { status: r.status };
}

export interface MtAccountFinancial {
  accountId: string;
  name: string;
  subscriptionId: string;
  source: AccountDoc['source'];
  // total = the org's spotOrg-scoped MTD spend in the subscription. (The TRUE whole-subscription figure is NOT
  // exposed to a tenant — on a shared subscription it would leak other orgs' spend, codex.) `managed` narrows
  // further to managedBy+spotOrg; both are org-isolated.
  total: BilledResult;
  // managed = THIS org's spot-gatekeeper slice (org-isolated via the spotOrg tag filter) — comparable to the live estimate.
  managed: BilledResult;
  secretExpiresAt: string | null;
  secretExpired: boolean;
  tokenOk: boolean;
}
export interface MtFinanceOverview {
  accounts: MtAccountFinancial[];
  totalsByCurrency: { currency: string; amount: number }[]; // per-currency, NEVER cross-summed (cost domain gate)
  readable: number;
  blocked: number;
  asOf: string;
  // disclosure note: `total` is the org's spotOrg-SCOPED subscription spend (NOT the whole subscription) — the
  // whole-subscription figure is withheld on a shared subscription to avoid leaking other orgs' spend (BLOCKER #3).
  sharedSubscriptionNote: string;
}

const round = (n: number) => Math.round(n * 100) / 100;
const isSpSecretExpired = (a: AccountDoc, nowMs: number): boolean =>
  (a.source === 'sp-cert' || a.source === 'sp-secret') && a.secretExpiresAt != null && new Date(a.secretExpiresAt).getTime() <= nowMs;

/**
 * Org-scoped per-account REAL financial overview (the finance cut-over). Per the org's OWN accounts: the org's
 * spotOrg-SCOPED subscription total (org-isolated, NOT the whole subscription — a shared subscription would leak
 * other orgs' spend) + the org-isolated managed slice + secret-expiry health. Strictly READ-ONLY (no VM touched,
 * no money spent). Privileged: org-admin/finops/auditor (money-viewers).
 *
 * SEAM REWIRE (seam-rewire-DESIGN Step 1): the cost reads go through the multi-cloud provider seam (`CostReaderV1`)
 * instead of calling `CostManagementService` directly. The seam's Azure adapter DELEGATES to the SAME unchanged
 * `CostManagementService`, so the live behavior is byte-identical — this is a pure refactor with no functional gain
 * until multi-cloud goes live. Two invariants the rewire preserves:
 *  - ORG-SCOPED ISOLATION (BLOCKER #3): the org total uses `accountTotalForOrgMtd(ref, orgScope)` — the org's
 *    spotOrg-NONCE-FILTERED subscription total — NEVER the un-scoped `accountTotalMtd` (which would leak other orgs'
 *    spend on a shared subscription). The managed slice uses `managedSliceMtd(ref, orgScope)` (managedBy + nonce).
 *  - SECRETLESS CREDENTIAL ROUTING (§5.3): the module hands the seam ONLY a secretless `AccountRefV1` built via the
 *    one sanctioned producer `accountRefFromAccountDoc(ctx, account)`; the decrypted credential is minted + attached
 *    INSIDE the Azure adapter (the credential-bearing port) — a decrypted secret NEVER crosses the seam boundary.
 *    The seam factory is obtained PER-CONTEXT (`forContext(ctx)`) so its credential resolver is bound to the
 *    server-resolved `OrgContext`, never a caller-supplied `orgScopeId` (the IDOR defense).
 */
@Injectable()
export class MtFinanceService {
  constructor(
    private readonly accounts: MongoAccountsRepo,
    @Inject(FINANCE_SEAMS) private readonly seams: ProviderSeamFactory<OrgContext>,
  ) {}

  async accountFinancials(ctx: OrgContext): Promise<MtFinanceOverview> {
    const accounts = await this.accounts.list(ctx); // org-scoped: only this org's registered subscriptions
    const now = Date.now();
    // PER-CONTEXT seam: the credential mint/resolver is closed over THIS server-resolved ctx (IDOR defense) — a
    // forged/stale orgScopeId on any ref can never select a foreign org's accounts collection (§1.1.1).
    const cost = this.seams.forContext(ctx).cost;
    const rows: MtAccountFinancial[] = await Promise.all(
      accounts.map(async (a) => {
        // the SECRETLESS ref (the one sanctioned producer): stamps orgScopeId from ctx, accountRecordId from the doc,
        // and copies ONLY non-secret identity fields — never the encrypted secret (§5.3).
        const ref = accountRefFromAccountDoc(ctx, a);
        const [totalV1, managedV1] = await Promise.all([
          // ORG-SCOPED account total: the spotOrg-nonce-FILTERED subscription total (NOT the whole subscription) so a
          // shared subscription never leaks other orgs' spend (BLOCKER #3). NEVER the un-scoped accountTotalMtd.
          cost.accountTotalForOrgMtd(ref, a.spOrgNonce),
          cost.managedSliceMtd(ref, a.spOrgNonce), // org-isolated managed slice (managedBy + spotOrg tag filter)
        ]);
        // map the seam's cloud-agnostic BilledResultV1 → the api BilledResult wire shape (byte-identical response).
        const total = billedV1ToApi(totalV1);
        const managed = billedV1ToApi(managedV1);
        const secretExpired = isSpSecretExpired(a, now);
        return {
          accountId: a._id,
          name: a.name,
          subscriptionId: a.subscriptionId,
          source: a.source,
          total,
          managed,
          secretExpiresAt: a.secretExpiresAt ? new Date(a.secretExpiresAt).toISOString() : null,
          secretExpired,
          tokenOk: !secretExpired && total.status === 'ok', // an unauthorized/forbidden/unavailable read is never a working token
        };
      }),
    );
    const byCurrency = new Map<string, number>();
    let readable = 0;
    for (const r of rows) {
      if (r.total.status === 'ok') {
        readable += 1;
        const cur = r.total.currency || 'USD';
        byCurrency.set(cur, round((byCurrency.get(cur) ?? 0) + r.total.actual));
      }
    }
    return {
      accounts: rows,
      totalsByCurrency: [...byCurrency.entries()].map(([currency, amount]) => ({ currency, amount })),
      readable,
      blocked: rows.length - readable,
      asOf: new Date().toISOString(),
      sharedSubscriptionNote: 'total is org-isolated (this org\'s spotOrg-scoped spend) — the whole-subscription figure is withheld on shared subscriptions to avoid leaking other tenants; managed narrows to managedBy+spotOrg',
    };
  }
}

@Controller('mt/finance')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtFinanceController {
  constructor(private readonly finance: MtFinanceService) {}

  /** Per-account real financial overview. Privileged read (account financials are sensitive): org money-viewers only. */
  @Get('accounts')
  @OrgRoles('org-admin', 'finops', 'auditor')
  accounts(@CurrentOrg() ctx: OrgContext): Promise<MtFinanceOverview> {
    return this.finance.accountFinancials(ctx);
  }
}

@Module({
  imports: [OrgModule, AzureModule, PricingModule],
  controllers: [MtFinanceController],
  providers: [
    MtFinanceService,
    MongoAccountsRepo,
    MtAzureCredentialFactory,
    /**
     * The per-context provider seam factory mt-finance reads cost through (Step 1). It is wired with the EXISTING
     * unchanged Azure services so the live cost call is byte-identical to the direct path:
     *  - `cost`     = the real `CostManagementService` (the Azure adapter delegates to it verbatim);
     *  - `compute`/`inventory` = the real `AzureComputeService` (unused by the cost reads, but the factory builds the
     *    whole ctx-bound seam set — they throw only if actually called, which finance never does);
     *  - `credentialFactory` = the ONE decrypt seam (`MtAzureCredentialFactory`), reached only inside the adapter;
     *  - `accountLookup` = the org-scoped accounts repo `get(ctx, id)` — the SAME safe, org-collection-scoped lookup
     *    used today, so the ctx-bound resolver can re-resolve a secretless ref to its `AccountDoc` to decrypt.
     */
    {
      provide: FINANCE_SEAMS,
      useFactory: (
        accounts: MongoAccountsRepo,
        creds: MtAzureCredentialFactory,
        costMgmt: CostManagementService,
        compute: AzureComputeService,
      ): ProviderSeamFactory<OrgContext> =>
        new AzureSeamFactory({
          compute,
          cost: costMgmt,
          inventory: compute, // the same unchanged AzureComputeService (an AzureInventoryPort); unused by finance
          credentialFactory: creds,
          accountLookup: (ctx, id) => accounts.get(ctx, id),
        }),
      inject: [MongoAccountsRepo, MtAzureCredentialFactory, CostManagementService, AzureComputeService],
    },
  ],
  exports: [MtFinanceService],
})
export class MtFinanceModule {}
