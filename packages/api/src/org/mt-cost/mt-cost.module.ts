import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { AzureModule } from '../../azure/azure.module';
import { PricingModule } from '../../pricing/pricing.module';
import { MtSettingsModule } from '../mt-settings/mt-settings.module';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoCostRepo } from '../repos/cost.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { CostManagementService } from '../../pricing/cost-management.service';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureSeamFactory } from '../../providers/azure/azure-seam-factory';
import type { ProviderSeamFactory } from '../../providers/provider-seam';
import type { OrgContext } from '../org.service';
import { MtCostService, COST_SEAMS } from './mt-cost.service';
import { MtCostSnapshotService } from './mt-cost-snapshot.service';
import { MtCostFinalizerService } from './mt-cost-finalizer.service';
import { MtCostAnomalyService } from './mt-cost-anomaly.service';
import { MtCostController } from './mt-cost.controller';
import { VmSizeCatalogService } from '../../pricing/vm-size-catalog.service';
import { AzureVmSkuInventory, VM_SKU_INVENTORY } from '../../pricing/vm-sku-inventory';
import { RegionCatalogService } from '../../pricing/region-catalog.service';
import { AzureRegions, AZURE_REGIONS } from '../../pricing/azure-regions';

/**
 * Org-scoped cost slice. PricingModule supplies the reused CostManagementService (billed actuals) AND
 * RetailPricesService (live rate lookups) as shared singletons; the org repos + credential factory resolve the org's VMs,
 * power-event audit, accounts, and snapshot store. The cost DOMAIN rules (compute × running-hours, billed-actuals
 * currency handling, schedule-aware forecast) are reused unchanged — this slice is the per-org store + read API.
 *
 * SEAM REWIRE (seam-rewire-DESIGN Step 2, HYBRID): the `syncStorage` live re-gate (`getManagedBox`) + the billed
 * managed slice (`managedSliceMtd`) read through the per-context provider seam factory (`COST_SEAMS`); disk/network
 * (storage-sync + static-IP detect) STAY on the direct Azure services (no DiskReader/NetworkReader seam — Phase 1).
 */
@Module({
  // MtSettingsModule: the snapshot worker reads each org's `retentionDays` so pruning honours the org's setting
  // rather than a hard-coded 90 days (2026-07-27). It EXPORTS MongoSettingsRepo, so importing the module is the
  // wiring — a unit test that constructs the service by hand cannot catch a missing provider, but app boot does.
  imports: [OrgModule, AzureModule, PricingModule, MtSettingsModule],
  controllers: [MtCostController],
  providers: [
    MtCostService,
    MtCostSnapshotService,
    // Closed-month billed FINALIZER (daily): corrects a just-closed month's under-reported final lag days via a
    // Custom-timeframe Cost Management read. All its deps (accounts/creds/costMgmt/costRepo/OrgService) resolve here.
    MtCostFinalizerService,
    // Proactive COST-ANOMALY push: turns the trend's spike flag into a notification (reuses MtCostService.trend +
    // MongoAuditRepo, both resolvable here). READ-ONLY toward Azure.
    MtCostAnomalyService,
    // M16 live VM-size catalog: the Azure Resource SKUs inventory (behind a port — mockable + one live-call site) +
    // the 1-day-cache orchestration service. In this environment the live call throws (no creds) → static fallback.
    VmSizeCatalogService,
    { provide: VM_SKU_INVENTORY, useClass: AzureVmSkuInventory },
    // M17 live region catalog (mirrors the SKU catalog: live locations REST + 1-day cache + static fallback).
    RegionCatalogService,
    { provide: AZURE_REGIONS, useClass: AzureRegions },
    MongoVmsRepo,
    MongoAuditRepo,
    MongoAccountsRepo,
    MongoCostRepo,
    MtAzureCredentialFactory,
    /**
     * The per-context provider seam factory mt-cost reads the live re-gate + billed slice through (Step 2). Wired
     * with the EXISTING unchanged Azure services so the live calls are byte-identical to the direct path:
     *  - `compute`/`inventory` = the real `AzureComputeService` (the Azure adapter's `getManagedBox` delegates to its
     *    unchanged `getManagedVm`; `inventory.listManagedVmRefsWithTags` is unused by mt-cost);
     *  - `cost`     = the real `CostManagementService` (the Azure adapter forwards the nonce to its `monthToDate`);
     *  - `credentialFactory` = the ONE decrypt seam (`MtAzureCredentialFactory`), reached only inside the adapter;
     *  - `accountLookup` = the org-scoped accounts repo `get(ctx, id)` — the SAME safe, org-collection-scoped lookup
     *    the re-gate used directly today, so the ctx-bound resolver re-resolves a secretless ref to its `AccountDoc`.
     */
    {
      provide: COST_SEAMS,
      useFactory: (
        accounts: MongoAccountsRepo,
        creds: MtAzureCredentialFactory,
        costMgmt: CostManagementService,
        compute: AzureComputeService,
      ): ProviderSeamFactory<OrgContext> =>
        new AzureSeamFactory({
          compute,
          cost: costMgmt,
          inventory: compute, // the same unchanged AzureComputeService (an AzureInventoryPort); unused by mt-cost
          credentialFactory: creds,
          accountLookup: (ctx, id) => accounts.get(ctx, id),
        }),
      inject: [MongoAccountsRepo, MtAzureCredentialFactory, CostManagementService, AzureComputeService],
    },
  ],
  exports: [MtCostService, VmSizeCatalogService, RegionCatalogService], // mt-vms validates create size + region against the live catalogs (M16/M17)
})
export class MtCostModule {}
