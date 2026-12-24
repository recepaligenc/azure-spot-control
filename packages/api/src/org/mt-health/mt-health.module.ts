import { Module } from '@nestjs/common';
import { StopRuntimeModule } from '../../mt-events/stop-runtime/stop-runtime.module';
import { OrgModule } from '../org.module';
import { MtReconcileModule } from '../mt-reconcile/mt-reconcile.module';
import { MtEventsModule } from '../../mt-events/mt-events.module';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MtHealthController } from './mt-health.controller';
import { MtSystemHealthService } from './mt-system-health.service';

/**
 * The surviving platform-health module (Postgres→Mongo cut-over, L4 BLOCKER-3). Owns the PUBLIC `GET /health`
 * liveness (relocated here + re-pointed to a Mongo probe) and the platform `GET /mt/health/system` SystemHealth
 * twin. Reads the multi-tenant reconcile worker's heartbeat (from the imported MtReconcileModule) + the cross-org
 * VM mirror (MongoVmsRepo over OrgStore from OrgModule). Read-only on everything.
 *
 * DI note (the project's DI lesson — every ctor dep must be a registered provider): MtReconcileService is exported
 * by MtReconcileModule (imported, not re-provided — it carries its own module-private RECONCILE_SEAMS/credential
 * providers, so re-listing it here would make Nest re-instantiate it without those and crash). MongoVmsRepo is a
 * plain OrgStore-scoped repo → provided locally (OrgModule supplies OrgStore). MongoService is global via OrgModule.
 *
 * IngestDeliveryRepo comes from MtEventsModule for the SAME reason and one more: the snapshot reports that repo's
 * index-backstop counters, which are per-instance process state, so a local re-registration would report a second
 * repo's zeros — a surface that reads healthy because it is measuring nothing. I added this dependency and did NOT
 * add the import, and every unit test stayed green because they construct the service by hand; 237 e2e failures
 * caught it. That is the DI lesson in this docblock, learned again (2026-08-31).
 */
@Module({
  imports: [OrgModule, MtReconcileModule, MtEventsModule, StopRuntimeModule],
  controllers: [MtHealthController],
  providers: [MtSystemHealthService, MongoVmsRepo],
})
export class MtHealthModule {}
