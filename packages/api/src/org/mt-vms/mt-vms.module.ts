import { Module } from '@nestjs/common';
import { PricingModule } from '../../pricing/pricing.module';
import { OrgModule } from '../org.module';
import { BillingModule } from '../../billing/billing.module';
import { AzureModule } from '../../azure/azure.module';
import { OboModule } from '../../auth/obo/obo.module';
import { MtSettingsModule } from '../mt-settings/mt-settings.module';
import { MtCostModule } from '../mt-cost/mt-cost.module';
import { OwnershipModule } from '../ownership/ownership.module';
import { MtBoxTemplatesModule } from '../mt-box-templates/mt-box-templates.module'; // REQ-BOX-TEMPLATE: the create journal / receipts / holds (imported AND re-exported, never re-provided)
import { MtGovernanceModule } from '../mt-governance/mt-governance.module'; // M16: create validates sizes against the live catalog (VmSizeCatalogService)
import { MtIdleModule } from '../mt-idle/mt-idle.module'; // UI-P1-003 W6: create applies a named workload type (MtIdleService.putWorkload)
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureSeamFactory } from '../../providers/azure/azure-seam-factory';
import type { ProviderSeamFactory } from '../../providers/provider-seam';
import type { OrgContext } from '../org.service';
import { MtVmsService } from './mt-vms.service';
import { MtVmProvisioner } from './mt-vm-provisioner';
import { MtVmsController } from './mt-vms.controller';
import { MtVmOpsService, VMOPS_SEAMS } from './mt-vmops.service';
import { MtVmOpsController } from './mt-vmops.controller';
import { RunCommandThrottle } from './run-command-throttle';
import { BoxOperationsModule } from './box-operations.module';
import { BoxOperationsService } from './box-operations.service';
import { BoxOperationsRetrySweep } from './box-operations-retry';
import { BoxMutationInterceptor } from './box-mutation.interceptor';
import { MtBoxOperationsController } from './mt-box-operations.controller';
import { KeptDisksService } from './kept-disks.service';
import { MtDisksController } from './mt-disks.controller';

/**
 * The multi-tenant VM slice. BillingModule = the EntitlementService server gate; AzureModule = the reusable Azure
 * SDK services (compute/disk/network) the Wave-3 rich-op port delegates to; MongoAccountsRepo + the credential
 * factory resolve an org VM's account creds.
 *
 * SEAM REWIRE (seam-rewire-DESIGN Step 3, PARTIAL/HYBRID): the POWER slice of mt-vmops (the `resolveLive` live
 * re-gate `getManagedBox`, the manual-override `casOverrideTag`, and `start`/`stop`) reads/writes through the
 * per-context provider seam factory (`VMOPS_SEAMS`); disk/snapshot/network/lifecycle ops STAY on the direct Azure
 * services (no DiskControl/SnapshotControl/NetworkControl/lifecycle seam — a separate Phase-1 capability).
 */
@Module({
  // OboModule = the INTERACTIVE-ONLY delegated-per-user Azure RBAC layer (W4) the mt-vmops start/stop path uses. It is
  // imported HERE for the interactive slice. NOTE (precise, codex): the worker does NOT DEPEND on OBO — the invariant
  // (§1/T4/T7) is enforced by two structural facts, NOT by module-graph unreachability (OboModule is @Global): (1)
  // `MtReconcileService`'s constructor injects NO OboService (asserted by a test), and (2) the worker is injected a
  // `WorkerSeamFactory` whose `.power` is a `WorkerPowerPort` lacking every intent write + the delegated `*-AsUser`
  // methods, so a worker op cannot even NAME a user-delegated op (a `tsc` boundary). Availability ≠ dependency.
  // BoxOperationsModule = the ONE box-activity registry + the delete journal/executor (LIFE-1); imported, never
  // re-provided here, so the actions, the delete and (W4b) the worker share one registry instance.
  // MtGovernanceModule = the conditional adoption path the re-adopt route delegates to (imported, never re-provided).
  // MtIdleModule = the M9 workload write a create applies when it names `workloadType` (UI-P1-003 W6) and the idle-policy write
  // it applies when it names `idle` (UI-F-005) — imported, never re-provided (pinned by test/mt-create-box.e2e-spec.ts).
  imports: [OrgModule, BillingModule, AzureModule, OboModule, MtSettingsModule, PricingModule, MtCostModule, BoxOperationsModule, MtGovernanceModule, OwnershipModule, MtBoxTemplatesModule, MtIdleModule],
  controllers: [MtVmsController, MtVmOpsController, MtBoxOperationsController, MtDisksController],
  providers: [
    MtVmsService,
    // The create-box provisioning seam (design/CREATE-BOX-LIVE-DESIGN.md): mock unless IDLEZERO_ALLOW_LIVE_CREATE=1;
    // its Azure services (compute/network/disk) come from AzureModule, the decrypt seam is MtAzureCredentialFactory.
    MtVmProvisioner,
    MtVmOpsService,
    BoxOperationsService,
    KeptDisksService, // Part D: list / delete / attach kept disks
    BoxOperationsRetrySweep, // Part R: its own timer, so a long retry never delays the reconcile pass
    BoxMutationInterceptor,
    RunCommandThrottle,
    MongoVmsRepo,
    MongoAccountsRepo,
    MongoAuditRepo,
    MtAzureCredentialFactory,
    /**
     * The per-context provider seam factory the mt-vms POWER slice drives through (Step 3). Wired with the EXISTING
     * unchanged Azure service so the live calls are byte-identical to the direct path:
     *  - `compute`/`inventory` = the real `AzureComputeService` (the Azure adapter's `getManagedBox`/`start`/`stop`/
     *    `casOverrideTag` delegate to its unchanged `getManagedVm`/`start`/`deallocate`/`casOverrideTag`;
     *    `inventory.listManagedVmRefsWithTags` is unused by mt-vms — the worker is Step 5);
     *  - `cost` = the same `AzureComputeService` standing in as an unused `AzureCostPort` (mt-vms reads no cost);
     *  - `credentialFactory` = the ONE decrypt seam (`MtAzureCredentialFactory`), reached only inside the adapter;
     *  - `accountLookup` = the org-scoped accounts repo `get(ctx, id)` — the SAME safe, org-collection-scoped lookup
     *    the re-gate used directly today, so the ctx-bound resolver re-resolves a secretless ref to its `AccountDoc`.
     */
    {
      provide: VMOPS_SEAMS,
      useFactory: (
        accounts: MongoAccountsRepo,
        creds: MtAzureCredentialFactory,
        compute: AzureComputeService,
      ): ProviderSeamFactory<OrgContext> =>
        new AzureSeamFactory({
          compute,
          // mt-vms reads NO cost through the seam (cost is mt-cost/mt-finance) — wire a throwing cost port so an
          // accidental cost call fails loudly rather than silently mis-reading. The default AzureSeamFactory cost
          // port already throws; pass it explicitly via the unused arm by omitting a real CostManagementService.
          cost: { subscriptionTotal: () => { throw new Error('mt-vms does not read cost through the seam'); }, monthToDate: () => { throw new Error('mt-vms does not read cost through the seam'); } },
          inventory: compute, // the same unchanged AzureComputeService (an AzureInventoryPort); unused by mt-vms (Step 5)
          credentialFactory: creds,
          accountLookup: (ctx, id) => accounts.get(ctx, id),
        }),
      inject: [MongoAccountsRepo, MtAzureCredentialFactory, AzureComputeService],
    },
  ],
  // MtBoxTemplatesModule is re-exported so MtReconcileModule (which imports this module) resolves the SAME journal providers for its
  // reaper without a second import in a file another lane is editing (the BoxOperationsModule pattern, one line above).
  // BoxOperationsService is exported for the assistant's read port (UI-P1-003 W8: GET /mt/box-operations' own service, imported, never re-provided).
  exports: [MtVmsService, BoxOperationsService, BoxOperationsModule, MtBoxTemplatesModule],
})
export class MtVmsModule {}
