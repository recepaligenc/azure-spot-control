/**
 * M11 — Per-tenant observability, billing attribution & drift detection (the read-only per-tenant insight bounded
 * context). It OWNS only three small per-org collections (slo_targets, export_audit, slo_state); it READS the
 * audit log, the VM mirror, the cost reader, the per-org reconcile-liveness, the M6 wake facts, and the org budget
 * ONLY through their published seams (§3.6 data ownership) — never a raw per-org handle. It NEVER powers a VM,
 * writes an intent tag, or mutates any cloud resource (read-only on EVERYTHING).
 *
 * SAFE/MOCKED build (design §8): the LIVE cloud reads (the ?live=1 drift leg + the live quota read) are bound to
 * GATE-D ports that THROW a clear 501 contract error here (never a fabricated read — no `az`/`aws`/`gcp` creds in
 * this workspace, owner-verify). The SAFE seams (per-org reconcile-liveness via the new getOrgStatus, the M6 wake
 * read) are real adapters over the existing services. The unit tests inject fakes for every seam, so the whole
 * derivation + RBAC + threat surface is exercised with NO creds; the owner deployment swaps the real live-read
 * adapters onto the GATE-D tokens — a module change, not a service one.
 *
 * COST READ — why it REUSES MtFinanceService (not a throwing GATE-D port). The design (§2/§8) directs M11 to
 * "reuse MtFinanceService.accountFinancials" — the EXISTING org-scoped, nonce-aware billing seam. Unlike the
 * NEW drift/quota live reads (which throw, having no safe-degrade path), the Cost-Management read is read-only,
 * SPENDS NO MONEY, MUTATES NOTHING, and DEGRADES SAFELY: on no/forbidden creds it returns the `forbidden`/
 * `unavailable` BilledResult status the cost-honesty rules REQUIRE (never $0, never a throw — cost-management.
 * service.ts). It is mocked in every unit test. So cost is the design's SAFE-with-mocked-creds boundary; a
 * throwing port would CONTRADICT the reuse directive and the cost-honesty contract (a thrown 501 is worse than
 * the mandated forbidden/unavailable status). The owner's GATE-D step for cost is to VERIFY the live figures on
 * real creds — a read, no money — not to unlock a mutation.
 */
import { Module } from '@nestjs/common';
import { StopRuntimeModule } from '../../mt-events/stop-runtime/stop-runtime.module';
import { OrgModule } from '../org.module';
import { AzureModule } from '../../azure/azure.module';
import { PricingModule } from '../../pricing/pricing.module';
import { MongoService } from '../../mongo/mongo.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoBudgetRepo } from '../repos/budget.repo';
import { MtFinanceModule } from '../mt-finance/mt-finance.module';
import { MtReconcileModule } from '../mt-reconcile/mt-reconcile.module';
import { WakeIntentsRepo } from '../../mt-activator/wake-intents.repo';
import { DefaultWakeStore, WAKE_STORE } from '../../mt-activator/wake-store';
import { ObservabilityService } from './observability.service';
import { ObservabilityEvaluatorService } from './observability-evaluator.service';
import { MtObservabilityController } from './mt-observability.controller';
import { ObservabilityRateLimitGuard } from './observability-rate-limit.guard';
import { MongoSloTargetsRepo, MongoExportAuditRepo, MongoSloStateRepo } from './observability-store';
import { ReconcileLivenessAdapter, WakeTimingAdapter } from './observability-adapters';
import {
  ORG_RECONCILE_LIVENESS, WAKE_TIMING,
  LIVE_DRIFT_CLOUD, GateDLiveDriftCloud,
  LIVE_QUOTA, GateDLiveQuota,
} from './observability-ports';
import { OBSERVABILITY_NOTIFICATIONS, InProcessObservabilityNotifications } from './observability-notification.port';

@Module({
  // MtFinanceModule is IMPORTED (not re-provided) so its self-contained MtFinanceService — which now @Inject()s the
  // module-private FINANCE_SEAMS provider (the Step-1 seam rewire) — resolves with all its deps inside its OWN module.
  // Listing MtFinanceService as a local provider here would make Nest re-instantiate it in THIS module, where
  // FINANCE_SEAMS is absent → an unresolvable-dependency crash. This mirrors MtDashboardModule's correct pattern.
  imports: [OrgModule, AzureModule, PricingModule, MtReconcileModule, MtFinanceModule, StopRuntimeModule],
  controllers: [MtObservabilityController],
  providers: [
    ObservabilityService,
    ObservabilityEvaluatorService, // the §3.1 evaluator job runner (scheduled; inert under NODE_ENV=test / Mongo off)
    ObservabilityRateLimitGuard, // the per-org O7 DoS/amplification bound (keyed by session orgId:userId)
    // owned per-org stores
    MongoSloTargetsRepo,
    MongoExportAuditRepo,
    MongoSloStateRepo,
    // existing published seams M11 READS through. MtFinanceService comes from the imported MtFinanceModule (above) —
    // NOT re-provided here, so its FINANCE_SEAMS dependency resolves inside its owning module. The Azure pricing
    // clients (CostManagementService/RetailPricesService) come from the imported PricingModule (the neutral home the
    // cost clients moved to); the finance-only repos/credential factory are encapsulated inside MtFinanceModule, so
    // they are no longer wired in this module.
    MongoAuditRepo,
    MongoVmsRepo,
    MongoBudgetRepo,
    WakeIntentsRepo,
    // the wake-store choke point — OrgStore at runtime (same tenant Db) via MongoService (a TenantDbProvider)
    { provide: WAKE_STORE, useFactory: (mongo: MongoService) => new DefaultWakeStore(mongo), inject: [MongoService] },
    // SAFE read-seam adapters (real, over the existing services)
    { provide: ORG_RECONCILE_LIVENESS, useClass: ReconcileLivenessAdapter },
    { provide: WAKE_TIMING, useClass: WakeTimingAdapter },
    ReconcileLivenessAdapter, // injects MtReconcileService — resolved from the imported MtReconcileModule's export
    WakeTimingAdapter,
    // GATE-D live-read ports — THROW the contract error here (owner binds the real adapters at integration)
    { provide: LIVE_DRIFT_CLOUD, useClass: GateDLiveDriftCloud },
    { provide: LIVE_QUOTA, useClass: GateDLiveQuota },
    // the obs-notification emitter (the evaluator publishes through this; the feed maps its kind). useFactory
    // (not useClass) because the ctor has a defaulted `sink` param — Nest would otherwise try to DI-resolve it
    // (the M7/M9 convention; the "defaulted ctor param needs @Optional or a factory" DI lesson).
    { provide: OBSERVABILITY_NOTIFICATIONS, useFactory: () => new InProcessObservabilityNotifications() },
  ],
  exports: [ObservabilityService],
})
export class MtObservabilityModule {}
