import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtObserveController } from './mt-observe.controller';
import { MtObserveService } from './mt-observe.service';
import { ObservedVmsRepo } from './observed-vms.repo';
import { OBSERVE_INVENTORY, OBSERVED_COST } from './observe-ports';
import { GateDObservationInventory, GateDObservedCost } from './observe-gate-d';

/**
 * BEYOND-SPOT C2 — observe an existing VM for READ-ONLY cost tracking. OrgModule supplies the OrgStore choke point
 * (the observed_vms + accounts + audit collections all route through it → physical per-org isolation). The two
 * cloud ports are BOUND TO GATE-D STUBS here (no live creds in this environment): they throw honestly and the
 * service degrades cost to unavailable — a live wave swaps them for READER-scoped adapters. There is deliberately
 * NO power/tag/compute provider wired into this module (read-only by construction — the write capability is absent).
 */
@Module({
  imports: [OrgModule],
  controllers: [MtObserveController],
  providers: [
    MtObserveService,
    ObservedVmsRepo,
    MongoAccountsRepo,
    MongoAuditRepo,
    { provide: OBSERVE_INVENTORY, useClass: GateDObservationInventory },
    { provide: OBSERVED_COST, useClass: GateDObservedCost },
  ],
  exports: [MtObserveService],
})
export class MtObserveModule {}
