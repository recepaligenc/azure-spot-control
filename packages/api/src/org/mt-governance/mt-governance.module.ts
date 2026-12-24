import { MongoVmsRepo } from '../repos/vms.repo';
import { BoxOperationsModule } from '../mt-vms/box-operations.module';
import { Module } from '@nestjs/common';
import { BillingModule } from '../../billing/billing.module';
import { OrgModule } from '../org.module';
import { AzureModule } from '../../azure/azure.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { MtGovernanceService } from './mt-governance.service';
import { MtGovernanceController } from './mt-governance.controller';
import { OwnershipModule } from '../ownership/ownership.module';

/**
 * The multi-tenant governance slice: discover unmanaged VMs in the org's accounts + adopt (the WRITE side of the
 * spotOrg gate). AzureModule = the reused compute service (listUnmanagedVms/mergeTags); the accounts repo + the
 * credential factory resolve each org account's creds; the audit repo records the adopt into the org's own log.
 */
@Module({
  // BoxOperationsModule = the ONE in-process box registry (LIFE-1) — imported, never re-provided here
  imports: [OrgModule, AzureModule, BillingModule, BoxOperationsModule, OwnershipModule],
  controllers: [MtGovernanceController],
  providers: [MtGovernanceService, MongoAccountsRepo, MongoAuditRepo, MongoVmsRepo, MtAzureCredentialFactory],
  // Exported for the box screen's re-adopt route, which must use this same conditional adoption path.
  exports: [MtGovernanceService],
})
export class MtGovernanceModule {}
