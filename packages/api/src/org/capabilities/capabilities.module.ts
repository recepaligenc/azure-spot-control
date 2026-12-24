/**
 * The capability gate's module.
 *
 * It exists as its own module rather than riding an existing one because the gate is consumed by MANY contexts
 * (routes, the reconcile worker, the finalizer) and importing whichever module happened to host it would drag that
 * module's other providers along with it.
 *
 * The recheck is provided as a NO-OP default (`skipped`) at this stage, and that is a deliberate, disclosed
 * position rather than an oversight: the real implementation calls Azure's checkAccess, which is owner-gated
 * (no `az login` here), so wiring a live probe now would mean a seam that cannot run in this environment and
 * cannot be tested. `skipped` is the honest outcome — §15R gives it no power to grant or deny, so the gate
 * decides on recorded evidence alone until the live probe lands, which is exactly today's truth.
 */
import { Module } from '@nestjs/common';
import { MongoModule } from '../../mongo/mongo.module';
import { OrgModule } from '../org.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { CapabilityGuardService, CAPABILITY_RECHECK, type CapabilityRecheck } from './capability-guard.service';

/** The disclosed placeholder — see the module note. It never grants and never denies. */
const NO_LIVE_RECHECK: CapabilityRecheck = {
  run: async () => 'skipped',
};

@Module({
  imports: [MongoModule, OrgModule], // OrgStore is the repos' isolation choke point — it comes from OrgModule
  providers: [
    MongoAccountsRepo,
    MongoAuditRepo,
    { provide: CAPABILITY_RECHECK, useValue: NO_LIVE_RECHECK },
    CapabilityGuardService,
  ],
  exports: [CapabilityGuardService],
})
export class CapabilitiesModule {}
