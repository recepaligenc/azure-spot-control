import { BoxOperationsModule } from '../org/mt-vms/box-operations.module';
import { Module } from '@nestjs/common';
import { OrgModule } from '../org/org.module';
import { AzureModule } from '../azure/azure.module';
import { MongoService } from '../mongo/mongo.service';
import { MtSettingsModule } from '../org/mt-settings/mt-settings.module';
import { MtReconcileModule } from '../org/mt-reconcile/mt-reconcile.module';
import { MtReconcileService } from '../org/mt-reconcile/mt-reconcile.service';
import { MongoVmsRepo } from '../org/repos/vms.repo';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import { MongoAuditRepo } from '../org/repos/audit.repo';
import { MtAzureCredentialFactory } from '../org/mt-reconcile/mt-azure-credential.factory';
import { AzureComputeService } from '../azure/azure-compute.service';
import { AzureSeamFactory } from '../providers/azure/azure-seam-factory';
import type { ProviderSeamFactory } from '../providers/provider-seam';
import type { OrgContext } from '../org/org.service';
import { MtActivatorService } from './mt-activator.service';
import { WakeExpiryService } from './wake-expiry.service';
import { ConnectorHealthService } from './connector-health.service';
import { ActivatorIdentityService } from './activator-identity.service';
import { WakeIntentsRepo } from './wake-intents.repo';
import { HostRegistryRepo } from './host-registry.repo';
import { DefaultWakeStore, WAKE_STORE } from './wake-store';
import { WakeBudget, DEFAULT_WAKE_BUDGET } from './wake-budget';
import { InProcessWakeEvents, WAKE_EVENTS } from './wake-events';
import { ACTIVATOR_IDENTITY, ACTIVATOR_SEAMS } from './mt-activator.service';
import { RECONCILE_STATUS } from './activator.tokens';
import { ActivatorIngressController } from './activator-ingress.controller';
import { MtActivatorController } from './mt-activator.controller';
import { DomainProjectionController } from './domain-projection.controller';
import { DomainProjectionService } from './domain-projection.service';
import { DomainProjectionConsumer } from './domain-projection.consumer';
import { DomainBindingMaterializer, AzureDomainBindingMaterializer } from './domain-binding-materializer';

/**
 * M6 — the wake-on-request activator (data-plane control plane). Two HTTP edges: the activator ingress
 * (POST /v1/wake — token-auth, public/CSRF-exempt) and the org-scoped UI path (/v1/mt/... — session + RBAC).
 * OrgModule = the OrgStore choke point (the wake_intents + host_registry collections route through it);
 * AzureModule = the mocked-here Azure SDK seam (start + casOverrideTag); MtReconcileModule supplies the worker
 * status for the §7 connector panel. East-west is async over the in-process wake event bus (the §3.8 broker
 * stand-in). MtSettingsModule exports the settings repo (the org-default schedule zone the wake bound uses). The WakeBudget is a singleton (the per-box spend bound).
 */
@Module({
  // BoxOperationsModule = the ONE in-process box registry (LIFE-1) — imported, never re-provided here
  imports: [OrgModule, AzureModule, MtReconcileModule, BoxOperationsModule, MtSettingsModule],
  controllers: [ActivatorIngressController, MtActivatorController, DomainProjectionController],
  providers: [
    DomainProjectionService, DomainProjectionConsumer,
    { provide: DomainBindingMaterializer, useClass: AzureDomainBindingMaterializer },
    MtActivatorService,
    WakeExpiryService,
    ConnectorHealthService,
    WakeIntentsRepo,
    HostRegistryRepo,
    MongoVmsRepo,
    MongoAccountsRepo,
    MongoAuditRepo,
    MtAzureCredentialFactory,
    // The wake-store choke point — OrgStore at runtime (same tenant Db), reached via MongoService (a TenantDbProvider).
    { provide: WAKE_STORE, useFactory: (mongo: MongoService) => new DefaultWakeStore(mongo), inject: [MongoService] },
    { provide: WakeBudget, useFactory: () => new WakeBudget(DEFAULT_WAKE_BUDGET) },
    { provide: WAKE_EVENTS, useClass: InProcessWakeEvents },
    { provide: ACTIVATOR_IDENTITY, useClass: ActivatorIdentityService },
    { provide: RECONCILE_STATUS, useExisting: MtReconcileService },
    /**
     * The per-context provider seam factory the wake POWER slice drives through (Step 4). Wired with the EXISTING
     * unchanged Azure service so the live calls are byte-identical to the direct path:
     *  - `compute` = the real `AzureComputeService` (the Azure adapter's `getManagedBox`/`start`/`casOverrideTag`
     *    delegate to its unchanged `getManagedVm`/`start`/`casOverrideTag`);
     *  - `cost`/`inventory` are UNUSED by the activator (it reads no cost through the seam and the worker inventory is
     *    Step 5) — wire throwing ports so an accidental call fails loudly rather than silently mis-reading;
     *  - `credentialFactory` = the ONE decrypt seam (`MtAzureCredentialFactory`), reached only inside the adapter;
     *  - `accountLookup` = the org-scoped accounts repo `get(ctx, id)` — the SAME safe, org-collection-scoped lookup
     *    the direct path used, so the ctx-bound resolver re-resolves a secretless ref to its `AccountDoc`.
     */
    {
      provide: ACTIVATOR_SEAMS,
      useFactory: (
        accounts: MongoAccountsRepo,
        creds: MtAzureCredentialFactory,
        compute: AzureComputeService,
      ): ProviderSeamFactory<OrgContext> =>
        new AzureSeamFactory({
          compute,
          cost: { subscriptionTotal: () => { throw new Error('mt-activator does not read cost through the seam'); }, monthToDate: () => { throw new Error('mt-activator does not read cost through the seam'); } },
          inventory: { listManagedVmRefsWithTags: () => { throw new Error('mt-activator does not list inventory through the seam (worker is Step 5)'); } },
          credentialFactory: creds,
          accountLookup: (ctx, id) => accounts.get(ctx, id),
        }),
      inject: [MongoAccountsRepo, MtAzureCredentialFactory, AzureComputeService],
    },
  ],
  // HostRegistryRepo: the Domains list reads whether each mapped host's wake binding is live (UI-F-009, read-only).
  exports: [MtActivatorService, WakeExpiryService, ConnectorHealthService, HostRegistryRepo],
})
export class MtActivatorModule {}
