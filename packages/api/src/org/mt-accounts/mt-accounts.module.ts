import { AZURE_RESOURCE_PROVIDERS, AzureResourceProviders } from '../../mt-events/provider-registration';
import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { AzureModule } from '../../azure/azure.module';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureActivityService } from '../../azure/azure-activity.service';
import { CostManagementService } from '../../pricing/cost-management.service';
import { PricingModule } from '../../pricing/pricing.module';
import { AzureSeamFactory } from '../../providers/azure/azure-seam-factory';
import type { ProviderSeamFactory } from '../../providers/provider-seam';
import type { OrgContext } from '../org.service';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAccountsService, ACCOUNTS_SEAMS } from './mt-accounts.service';
import { MtAccountsController } from './mt-accounts.controller';
import { AccountAccessWatchService } from './account-access-watch.service';

/**
 * The multi-tenant accounts slice (first per-service cut-over). Imports OrgModule for OrgStore + the org guards;
 * provides the per-org accounts repo + service. CryptoService is global. Coexists with the single-tenant accounts
 * module until cut-over.
 *
 * The recheck twin (`POST :id/recheck`) reaches the provider seam's `checkSession` through the SAME per-context
 * factory wiring mt-finance uses (`ACCOUNTS_SEAMS` = a ctx-bound AzureSeamFactory built from the existing unchanged
 * Azure services). The credential mint/decrypt stays inside the Azure adapter (a decrypted secret never crosses the
 * seam), and the resolver is bound to the server-resolved OrgContext (the IDOR defense). LIVE Azure is un-verifiable
 * here (no `az login`) — the probe is owner-verify; the code path + its unit tests use the seam mocked.
 */
@Module({
  imports: [OrgModule, AzureModule, PricingModule],
  controllers: [MtAccountsController],
  providers: [
    MtAccountsService,
    AccountAccessWatchService, // D2 = SELF: the periodic, quiet recheck that reports only a CHANGE in our access
    MongoAccountsRepo,
    MongoAuditRepo, // every mutating account route writes a secret-free org-scoped audit row (same repo the feed reads)
    MtAzureCredentialFactory,
    // GRANT-1 W3: the provider-registration reader for the re-check. Stateless (the cache lives in
    // EventSourcePrereqService), so registering the class here as well as in MtEventsModule shares no state.
    { provide: AZURE_RESOURCE_PROVIDERS, useClass: AzureResourceProviders },
    {
      provide: ACCOUNTS_SEAMS,
      useFactory: (
        accounts: MongoAccountsRepo,
        creds: MtAzureCredentialFactory,
        costMgmt: CostManagementService,
        compute: AzureComputeService,
        activity: AzureActivityService,
      ): ProviderSeamFactory<OrgContext> =>
        new AzureSeamFactory({
          compute, // AzurePowerControl source (unused by recheck — checkSession only mints an identity token)
          cost: costMgmt, // recheck's OPTIONAL check-3 cost-access probe reads through this (managedSliceMtd, org-nonce scoped)
          inventory: compute, // the same unchanged AzureComputeService (an AzureInventoryPort); unused by recheck
          activity, // A5: recheck's OPTIONAL check-4 monitoring probe (bounded zero-VM Activity-Log read)
          credentialFactory: creds, // the ONE decrypt seam, reached only INSIDE the Azure identity adapter (§5.3)
          accountLookup: (ctx, id) => accounts.get(ctx, id), // org-collection-scoped lookup (the safe path)
        }),
      inject: [MongoAccountsRepo, MtAzureCredentialFactory, CostManagementService, AzureComputeService, AzureActivityService],
    },
  ],
  exports: [MtAccountsService],
})
export class MtAccountsModule {}
