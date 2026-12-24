import { Module } from '@nestjs/common';
import { AzureModule } from '../azure/azure.module';
import { RetailPricesService } from './retail-prices.service';
import { CostManagementService } from './cost-management.service';

/**
 * Azure PRICING seam — the two Prisma-free Azure pricing/billing clients, in a neutral module the whole stack
 * shares by DI. Relocated OUT of the legacy `cost/` feature module (which Phase C deletes) so `mt-cost`,
 * `mt-finance`, `mt-accounts`, `mt-reconcile` (and, until Phase C, legacy `CostModule`/`FinanceModule`) keep their
 * imports without depending on a to-be-deleted module.
 *
 * - `RetailPricesService` — public Azure Retail Prices client (no auth, no deps of its own).
 * - `CostManagementService` — Azure Cost Management client; DEPENDS ON `AzureComputeService` (management token),
 *   so this module IMPORTS `AzureModule` in its OWN provider context (a consuming module must not be relied on to
 *   supply it). Exporting both from one module gives every consumer the SAME singleton instance (shared cache).
 */
@Module({
  imports: [AzureModule],
  providers: [RetailPricesService, CostManagementService],
  exports: [RetailPricesService, CostManagementService],
})
export class PricingModule {}
