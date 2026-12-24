import { Module } from '@nestjs/common';
import { OrgModule } from '../org/org.module';
import { AzureModule } from '../azure/azure.module';
import { CryptoModule } from '../crypto/crypto.module';
import { MongoService } from '../mongo/mongo.service';
import { MongoVmsRepo } from '../org/repos/vms.repo';
import { MongoAuditRepo } from '../org/repos/audit.repo';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import { MtAzureCredentialFactory } from '../org/mt-reconcile/mt-azure-credential.factory';
import { IngestDeliveryRepo } from './ingest-delivery.repo';
import { IngestRejectionObserver } from './ingest-rejection.observer';
import { INBOUND_REJECTION_OBSERVERS } from '../common/inbound-rejection.port';
import {
  EVENT_SOURCE_REGISTRY, DEDUPE_BARRIER, EVENT_RECORDS_REPO,
  MongoEventSourceRegistry, MongoDedupeBarrier, MongoEventRecordsRepo,
} from './event-store';
import { MtEventsService } from './mt-events.service';
import { MtEventDrainService } from './mt-event-drain.service';
import { EventSourcesService } from './event-sources.service';
import {
  AZURE_RESOURCE_PROVIDERS, AzureResourceProviders, EventSourcePrereqService,
} from './provider-registration';
import { EventIngestController } from './event-ingest.controller';
import { EventSourcesController } from './event-sources.controller';
import { StopRuntimeModule } from './stop-runtime/stop-runtime.module';

/**
 * M5 — lifecycle event ingestion (agentless eviction detection). The session-less ingest edge + the org-scoped
 * EventSource management surface. The three M5-owned stores (global event_sources registry, global hash-only
 * event_dedupe barrier, per-org event_records work-queue) are bound to their seam tokens here. M5 WRITES the VM
 * mirror + audit ONLY through the org's published repo seams (MongoVmsRepo / MongoAuditRepo) inside a system
 * org context derived from the resolved source (never a session) — see design §2.2 / §6.3.
 *
 * AzureModule = the getManagedVm ARM-read seam (MOCKED in tests; live ARM read is GATE-D). CryptoModule = the
 * AES-256-GCM seam for the per-source ingest secret at rest. The Mongo store impls inject MongoService (the
 * TenantDbProvider the OrgStore also uses) — the global registry/dedupe sit outside per-org isolation by design
 * (an inbound webhook has no org context until the endpoint resolves to one), the per-org records are isolated.
 */
@Module({
  imports: [OrgModule, AzureModule, CryptoModule, StopRuntimeModule],
  controllers: [EventIngestController, EventSourcesController],
  providers: [
    MtEventsService,
    // F03. The work-queue backstop. Registered HERE for the reason this module has now recorded three times: a
    // provider the graph does not supply makes the WHOLE app fail to boot, and a unit test that builds the object
    // by hand cannot see it. It also carries per-INSTANCE pass state, so a second registration elsewhere would
    // report its own empty status forever — healthy-looking precisely because it is measuring nothing.
    MtEventDrainService,
    EventSourcesService,
    // evt-4c. The port is bound HERE for the same reason the delivery log is: a provider the controller's service
    // injects but no module supplies makes the WHOLE app fail to boot, and only an e2e that builds the real Nest
    // graph catches it (the DI regression of 2026-07-27).
    EventSourcePrereqService,
    { provide: AZURE_RESOURCE_PROVIDERS, useClass: AzureResourceProviders },
    // The inbound-delivery log. Registered HERE and not only imported: a repo the ingest controller injects but no
    // module provides makes the WHOLE app fail to boot, and unit tests that construct the controller by hand cannot
    // catch it — only an e2e that actually builds the Nest graph can (the DI regression of 2026-07-27).
    IngestDeliveryRepo,
    // The delivery log's "every delivery" promise had a hole: a body the framework cannot parse never reaches the
    // ingest handler. The global filter publishes that rejection; THIS decides it is ours (2026-08-31).
    IngestRejectionObserver,
    { provide: INBOUND_REJECTION_OBSERVERS, useFactory: (o: IngestRejectionObserver) => [o], inject: [IngestRejectionObserver] },
    MongoVmsRepo,
    MongoAuditRepo,
    MongoAccountsRepo,
    MtAzureCredentialFactory,
    { provide: EVENT_SOURCE_REGISTRY, useFactory: (m: MongoService) => new MongoEventSourceRegistry(m), inject: [MongoService] },
    { provide: DEDUPE_BARRIER, useFactory: (m: MongoService) => new MongoDedupeBarrier(m), inject: [MongoService] },
    { provide: EVENT_RECORDS_REPO, useFactory: (m: MongoService) => new MongoEventRecordsRepo(m), inject: [MongoService] },
  ],
  /**
   * `IngestDeliveryRepo` is exported so the platform health snapshot can read its index-backstop counters.
   *
   * EXPORTED rather than re-provided there, and the difference is not cosmetic: those counters are per-INSTANCE
   * process state, so a second registration would give the health surface its own repo reporting zeros forever —
   * a reading that looks healthy precisely because nothing is happening in it. This module's own note about
   * re-instantiation applies with a sharper edge here (2026-08-31).
   */
  exports: [
    MtEventsService, EventSourcesService, IngestDeliveryRepo,
    // Exported, not re-provided: its pass counters are per-instance, so a health surface must read THIS one.
    MtEventDrainService,
    // The global exception filter is constructed in AppModule, so the token has to be VISIBLE there — providing
    // it here and not exporting it makes the observer silently never run, which is the same DI lesson this repo
    // has now recorded four times: a provider the consumer cannot see is a feature that quietly does nothing.
    INBOUND_REJECTION_OBSERVERS,
  ],
})
export class MtEventsModule {}
