import { Module } from '@nestjs/common';
import { BillingModule } from '../../billing/billing.module';
import { AzureModule } from '../../azure/azure.module';
import { OrgModule } from '../org.module';
import { MtVmsModule } from '../mt-vms/mt-vms.module';
import { MtIdleModule } from '../mt-idle/mt-idle.module';
import { MtSettingsModule } from '../mt-settings/mt-settings.module';
import { WorkerHeartbeatModule } from '../worker-heartbeat/worker-heartbeat.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { OwnershipModule } from '../ownership/ownership.module';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { PricingModule } from '../../pricing/pricing.module';
import { AzureSeamFactory } from '../../providers/azure/azure-seam-factory';
import type { WorkerSeamFactory } from '../../providers/provider-seam';
import type { OrgContext } from '../org.service';
import { MtAzureCredentialFactory } from './mt-azure-credential.factory';
import { MtReconcileService, RECONCILE_SEAMS } from './mt-reconcile.service';
import { StopRuntimeModule } from '../../mt-events/stop-runtime/stop-runtime.module';

/**
 * The multi-tenant reconcile worker (the worker cut-over). Imports the Azure compute seam, the org layer
 * (OrgStore + OrgService for enumeration/isolation), and the per-org VM mirror seam. Provides the per-org repos
 * + the credential factory it needs. Coexists with the single-tenant ReconcileModule; idle until Mongo connects.
 *
 * SEAM REWIRE (seam-rewire-DESIGN Step 5 — the RISKIEST, last): the worker's IN-SCOPE Azure surface (the
 * account-wide managed-box LIST, the fresh per-box READ, the power CONVERGE start/stop, and the session probe)
 * routes through the per-context provider seam factory (`RECONCILE_SEAMS`). It is injected with the NARROW
 * `WorkerPowerPort` (list + read + start + stop) — `casOverrideTag` is structurally absent, so the worker stays
 * READ-ONLY ON INTENT by the TYPE boundary (a future intent-tag write fails tsc). The Azure adapter DELEGATES to the
 * SAME unchanged `AzureComputeService`, so every live SDK call is byte-identical (a pure refactor).
 */
@Module({
  // MtIdleModule supplies the Wave-0 effective-workload port; PricingModule supplies RetailPricesService (the $/hr
  // rate source) as a shared singleton — read ONLY in the worker's best-effort projection pass AFTER power converges
  // (design Decision A, off the safety path). The cost estimate and the worker mirror share the SAME
  // RetailPricesService → they can't disagree.
  // OwnershipModule OWNS the ownership registry (`OwnershipRepo`, design §13.7: the worker reads it and fences its mirror
  // inserts against it). It is imported, never re-provided here: the project rule for a constructor dependency is one
  // owning module, so every consumer resolves the same instance (test/ownership-repo-single-instance.e2e-spec.ts).
  imports: [AzureModule, OrgModule, MtVmsModule, MtIdleModule, PricingModule, MtSettingsModule, BillingModule, WorkerHeartbeatModule, OwnershipModule, StopRuntimeModule],
  providers: [
    MtReconcileService,
    MongoAccountsRepo,
    MongoVmsRepo,
    MongoAuditRepo,
    /**
     * The per-context provider seam factory the worker reads inventory/power/session through (Step 5). Wired with the
     * EXISTING unchanged Azure service so the live calls are byte-identical to the direct path:
     *  - `compute`/`inventory` = the real `AzureComputeService` (the Azure adapter's `getManagedBox`/`start`/`stop`
     *    delegate to its unchanged `getManagedVm`/`start`/`deallocate`; `inventory.listManagedBoxes` delegates to its
     *    unchanged `listManagedVmRefsWithTags`; `identity.checkSession` folds "try to mint, catch" over its creds);
     *  - `cost` = a THROWING cost port — the worker reads NO cost through the seam, so an accidental cost call fails
     *    loudly rather than silently mis-reading (mirrors mt-vms);
     *  - `credentialFactory` = the ONE decrypt seam (`MtAzureCredentialFactory`), reached only inside the adapter;
     *  - `accountLookup` = the org-scoped accounts repo `get(ctx, id)` — the SAME safe, org-collection-scoped lookup
     *    the worker used directly today, so the ctx-bound resolver re-resolves a secretless ref to its `AccountDoc`.
     */
    {
      provide: RECONCILE_SEAMS,
      useFactory: (
        accounts: MongoAccountsRepo,
        creds: MtAzureCredentialFactory,
        compute: AzureComputeService,
        // Typed as the WORKER-NARROWED factory (codex T7): the concrete `AzureSeamFactory` (full `PowerControlV1`) IS
        // assignable to `WorkerSeamFactory` (its `.power` is a `WorkerPowerPort`), so the worker SEES only list/read/
        // start/stop — never `casOverrideTag`/`setScheduleTag` nor the W4 delegated `*-AsUser` (a `tsc` boundary).
      ): WorkerSeamFactory<OrgContext> =>
        new AzureSeamFactory({
          compute,
          cost: {
            subscriptionTotal: () => { throw new Error('mt-reconcile does not read cost through the seam'); },
            monthToDate: () => { throw new Error('mt-reconcile does not read cost through the seam'); },
          },
          inventory: compute, // the same unchanged AzureComputeService (an AzureInventoryPort) — the worker's list gate
          credentialFactory: creds,
          accountLookup: (ctx, id) => accounts.get(ctx, id),
        }),
      inject: [MongoAccountsRepo, MtAzureCredentialFactory, AzureComputeService],
    },
    // the ONE decrypt seam the factory reaches only INSIDE the adapter (never handed a secret across the seam, §5.3).
    MtAzureCredentialFactory,
  ],
  exports: [MtReconcileService],
})
export class MtReconcileModule {}
