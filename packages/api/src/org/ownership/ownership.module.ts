import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { AzureModule } from '../../azure/azure.module';
import { BillingModule } from '../../billing/billing.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { OwnershipRepo } from './ownership.repo';
import { OwnershipOperationsService } from './ownership-operations.service';
import { OwnershipSettlementService } from './ownership-settlement.service';
import { OwnershipAdminService } from './ownership-admin.service';
import { OwnershipAdminController, PlatformOwnershipController } from './ownership-admin.controller';

/**
 * The ownership operations (design/MULTI-TENANT-DESIGN.md §13): the phase runner the adopt, repair, release and re-adopt
 * operations share, the abandon route and the platform override. It is the ONE owner of the registry repository
 * (`OwnershipRepo`): every consumer — the reconcile worker, the box service, the operations — resolves the instance
 * provided here by importing this module, never by providing the repository again (the project rule for a constructor
 * dependency; `test/ownership-repo-single-instance.e2e-spec.ts` pins it).
 */
@Module({
  imports: [OrgModule, AzureModule, BillingModule],
  controllers: [OwnershipAdminController, PlatformOwnershipController],
  providers: [OwnershipRepo, OwnershipOperationsService, OwnershipSettlementService, OwnershipAdminService, MongoAccountsRepo, MongoAuditRepo, MongoVmsRepo, MtAzureCredentialFactory],
  exports: [OwnershipRepo, OwnershipOperationsService],
})
export class OwnershipModule {}
