import { Module } from '@nestjs/common';
import { OrgModule } from '../../org/org.module';
import { OrgStore } from '../../org/org-store';
import { OwnershipModule } from '../../org/ownership/ownership.module';
import { OwnershipRepo } from '../../org/ownership/ownership.repo';
import { MongoService } from '../../mongo/mongo.service';
import { MongoAccountsRepo } from '../../org/repos/accounts.repo';
import { MongoVmsRepo } from '../../org/repos/vms.repo';
import { MongoAuditRepo } from '../../org/repos/audit.repo';
import { MongoEventRecordsRepo, MongoEventSourceRegistry } from '../event-store';
import { DurableCauseStore } from './evidence-store';
import { StopPowerObservationStore } from './power-observation';
import { TrustedStopHistory } from './trusted-history';
import { WorkerStopObservation } from './worker-observation';
import { ProviderStopCapture } from './provider-capture';
import { StopCauseReadStore } from './read-store';
import { StopRuntimeMode } from './runtime-mode';
import { StopRuntimeScheduler } from './runtime-scheduler';

@Module({
  imports: [OrgModule, OwnershipModule],
  providers: [StopRuntimeMode, StopRuntimeScheduler, MongoAccountsRepo, MongoVmsRepo, MongoAuditRepo,
    { provide: DurableCauseStore, useFactory: (s: OrgStore, m: MongoService) => new DurableCauseStore(s, m), inject: [OrgStore, MongoService] },
    { provide: StopPowerObservationStore, useFactory: (s: OrgStore, m: MongoService, c: DurableCauseStore) => new StopPowerObservationStore(s, m, c),
      inject: [OrgStore, MongoService, DurableCauseStore] },
    { provide: TrustedStopHistory, useFactory: (m: MongoService, p: StopPowerObservationStore, a: MongoAccountsRepo, v: MongoVmsRepo) => new TrustedStopHistory(m, p, a, v),
      inject: [MongoService, StopPowerObservationStore, MongoAccountsRepo, MongoVmsRepo] },
    { provide: WorkerStopObservation,
      useFactory: (mode: StopRuntimeMode, p: StopPowerObservationStore, v: MongoVmsRepo, o: OwnershipRepo, a: MongoAuditRepo, h: TrustedStopHistory) =>
        mode.enabled ? new WorkerStopObservation(p, v, o, a, h) : undefined,
      inject: [StopRuntimeMode, StopPowerObservationStore, MongoVmsRepo, OwnershipRepo, MongoAuditRepo, TrustedStopHistory] },
    { provide: ProviderStopCapture,
      useFactory: (mode: StopRuntimeMode, m: MongoService, a: MongoAccountsRepo, c: DurableCauseStore, v: MongoVmsRepo, p: StopPowerObservationStore, h: TrustedStopHistory) =>
        mode.enabled ? new ProviderStopCapture(m, new MongoEventRecordsRepo(m), new MongoEventSourceRegistry(m), a, c, { vms: v, power: p, trusted: h }) : undefined,
      inject: [StopRuntimeMode, MongoService, MongoAccountsRepo, DurableCauseStore, MongoVmsRepo, StopPowerObservationStore, TrustedStopHistory] },
    { provide: StopCauseReadStore, useFactory: (s: OrgStore, m: MongoService) => new StopCauseReadStore(s, m), inject: [OrgStore, MongoService] },
  ],
  exports: [StopRuntimeMode, StopRuntimeScheduler, WorkerStopObservation, ProviderStopCapture, StopCauseReadStore],
})
export class StopRuntimeModule {}
