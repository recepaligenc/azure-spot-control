import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { MtCostModule } from '../mt-cost/mt-cost.module';
import { MongoBudgetRepo } from '../repos/budget.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtBudgetService } from './mt-budget.service';
import { MtBudgetController } from './mt-budget.controller';

/**
 * Org-scoped budget slice. MtCostModule supplies the org cost summary (spend grouped by project/tag); the org repos
 * back the budget docs, the VM project/tag lookup, and the audit log. Full parity with the single-tenant budget API.
 */
@Module({
  imports: [OrgModule, MtCostModule],
  controllers: [MtBudgetController],
  providers: [MtBudgetService, MongoBudgetRepo, MongoVmsRepo, MongoAuditRepo],
  exports: [MtBudgetService],
})
export class MtBudgetModule {}
