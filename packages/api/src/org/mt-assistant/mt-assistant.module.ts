import { Module } from '@nestjs/common';
import { AzureModule } from '../../azure/azure.module';
import { StopRuntimeModule } from '../../mt-events/stop-runtime/stop-runtime.module';
import { MtAuditModule } from '../mt-audit/mt-audit.module';
import { MtCostModule } from '../mt-cost/mt-cost.module';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { MtSaasFeedModule } from '../mt-saas-feed/mt-saas-feed.module';
import { MtVmsModule } from '../mt-vms/mt-vms.module';
import { OrgModule } from '../org.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { ASSISTANT_PROVIDER } from './assistant-provider';
import { AssistantReadPortImpl } from './assistant-read-port';
import { AssistantStore } from './assistant-store';
import { assistantProviderFromEnv } from './assistant-stub.provider';
import { ASSISTANT_READ_PORT_TOKEN } from './assistant-tools';
import { MtAssistantController } from './mt-assistant.controller';
import { MtAssistantService } from './mt-assistant.service';
import { MtVmDiagnosticsController } from './mt-vm-diagnostics.controller';
import { VmDiagnosticsService } from './vm-diagnostics.service';

/**
 * The read-only Assistant (UI-P1-003 wave 8) and the per-VM live diagnostics reads it shares with the Events side.
 *
 * Composition root (project CLAUDE.md): every service the read port calls is IMPORTED from the module that owns it —
 * MtVmsModule (MtVmsService, BoxOperationsService), MtSaasFeedModule (MtSaasFeedService), MtAuditModule
 * (MtAuditService), MtCostModule (MtCostService), StopRuntimeModule (StopCauseReadStore, StopRuntimeMode), AzureModule
 * (AzureActivityService, AzureComputeService), OrgModule (OrgStore, guards) — never re-provided here. The stateless
 * org-scoped repos and the credential seam are provided locally, the way every org module does (no module exports
 * them; they hold no per-instance state).
 *
 * The AI provider is the deterministic stub unless `ASSISTANT_PROVIDER` names another; an unknown name stops the API
 * at boot. `ASSISTANT_DEBUG=1` logs every tool call (read by the service).
 */
@Module({
  imports: [OrgModule, AzureModule, StopRuntimeModule, MtVmsModule, MtSaasFeedModule, MtAuditModule, MtCostModule],
  controllers: [MtAssistantController, MtVmDiagnosticsController],
  providers: [
    MtAssistantService,
    AssistantStore,
    AssistantReadPortImpl,
    { provide: ASSISTANT_READ_PORT_TOKEN, useExisting: AssistantReadPortImpl },
    { provide: ASSISTANT_PROVIDER, useFactory: () => assistantProviderFromEnv(process.env.ASSISTANT_PROVIDER) },
    VmDiagnosticsService,
    MongoVmsRepo,
    MongoAccountsRepo,
    MtAzureCredentialFactory,
  ],
})
export class MtAssistantModule {}
