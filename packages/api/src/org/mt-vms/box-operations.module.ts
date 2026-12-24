import { Module } from '@nestjs/common';
import { AzureDeleteOps } from '../../azure/azure-delete-ops.service';
import { OrgModule } from '../org.module';
import { OwnershipModule } from '../ownership/ownership.module';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoBoxOperationsRepo } from '../repos/box-operations.repo';
import { BoxActivityRegistry } from './box-activity-registry';
import { BoxDeleteExecutor } from './box-delete.executor';

/**
 * The box-operations core (LIFE-1 Part 2): the journal, the executor, its Azure reads/deletes and the IN-PROCESS
 * registry. One module so the registry is ONE instance for every consumer that imports it — the box actions, the
 * delete routes and (W4b) the reconcile worker and the wake activator. A second, locally re-provided registry would
 * boot fine and see none of the other's registrations, which is the exact failure the exclusion exists to prevent
 * (CLAUDE.md "composition root"; pinned by box-operations.module.spec.ts).
 *
 * `OwnershipModule` is imported (never re-provided) for the executor's one registry call: the delete's bookkeeping step
 * removes the VM's `vm_claims` document (design §13.3, §13.11). It resolves the ONE `OwnershipRepo` instance
 * (`test/ownership-repo-single-instance.e2e-spec.ts` pins it).
 */
@Module({
  imports: [OrgModule, OwnershipModule],
  providers: [BoxActivityRegistry, MongoBoxOperationsRepo, AzureDeleteOps, BoxDeleteExecutor, MongoAuditRepo],
  exports: [BoxActivityRegistry, MongoBoxOperationsRepo, AzureDeleteOps, BoxDeleteExecutor],
})
export class BoxOperationsModule {}
