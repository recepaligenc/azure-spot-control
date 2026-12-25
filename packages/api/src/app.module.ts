import { CloudConnectionsModule } from './org/mt-cloud-connections/cloud-connections.module';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { validateEnv } from './config/configuration';
import { CryptoModule } from './crypto/crypto.module';
import { VaultModule } from './secrets/vault.module';
import { ProvisionModule } from './provision/provision.module';
import { AuthModule } from './auth/auth.module';
import { ApiSessionStore } from './auth/api-session-store.service';
import { OboModule } from './auth/obo/obo.module';
import { AzureModule } from './azure/azure.module';
import { MongoModule } from './mongo/mongo.module';
import { OrgModule } from './org/org.module';
import { MtAccountsModule } from './org/mt-accounts/mt-accounts.module';
import { MtVmsModule } from './org/mt-vms/mt-vms.module';
import { MtBoxTemplatesModule } from './org/mt-box-templates/mt-box-templates.module';
import { MtReconcileModule } from './org/mt-reconcile/mt-reconcile.module';
import { MtAuditModule } from './org/mt-audit/mt-audit.module';
import { MtSshKeysModule } from './org/mt-ssh-keys/mt-ssh-keys.module';
import { MtCostModule } from './org/mt-cost/mt-cost.module';
import { MtBudgetModule } from './org/mt-budget/mt-budget.module';
import { MtGovernanceModule } from './org/mt-governance/mt-governance.module';
import { MtMetricsModule } from './org/mt-metrics/mt-metrics.module';
import { MtFinanceModule } from './org/mt-finance/mt-finance.module';
import { MtDashboardModule } from './org/mt-dashboard/mt-dashboard.module';
import { MtSaasFeedModule } from './org/mt-saas-feed/mt-saas-feed.module';
import { MtAlertsModule } from './org/mt-alerts/mt-alerts.module';
import { MtMembersModule } from './org/mt-members/mt-members.module';
import { MtSettingsModule } from './org/mt-settings/mt-settings.module';
import { MtBillingModule } from './org/mt-billing/mt-billing.module';
import { MtPermissionsModule } from './org/mt-permissions/mt-permissions.module';
import { MtEventsModule } from './mt-events/mt-events.module';
import { MtActivatorModule } from './mt-activator/mt-activator.module';
import { MtIdleModule } from './org/mt-idle/mt-idle.module';
import { MtAgentModule } from './mt-agent/mt-agent.module';
import { MtOnboardingModule } from './org/mt-onboarding/mt-onboarding.module';
import { MtDomainsModule } from './org/mt-domains/mt-domains.module';
import { MtBoxAddressModule } from './org/mt-domains/mt-box-address.module';
import { MtAccessModule } from './org/mt-access/mt-access.module';
import { MtObservabilityModule } from './org/mt-observability/mt-observability.module';
import { MtHealthModule } from './org/mt-health/mt-health.module';
import { MtObserveModule } from './org/mt-observe/mt-observe.module';
import { BillingModule } from './billing/billing.module';
import { UsersModule } from './users/users.module';
import { APP_FILTER } from '@nestjs/core';
import { AllExceptionsFilter } from './common/all-exceptions.filter';

import { CapabilitiesModule } from './org/capabilities/capabilities.module';
import { MtRegionRefusalsModule } from './org/mt-region-refusals/mt-region-refusals.module';
import { MtAssistantModule } from './org/mt-assistant/mt-assistant.module';

import { NewNamesModule } from './org/new-names/new-names.module';

@Module({
  imports: [
    CapabilitiesModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    ScheduleModule.forRoot(),
    CryptoModule,
    VaultModule, // @Global — the runtime Vault KV-v2 seam (per-account credentials, org+user-scoped)
    CloudConnectionsModule,
    OboModule, // @Global — the W4 OBO layer (delegated-token cache + service) shared by the auth/oidc + mt-vms slices
    AuthModule,
    AzureModule,
    UsersModule,
    ProvisionModule,
    MongoModule,
    NewNamesModule, // @Global — the check before a new connection or domain gets the IdleZero names
    OrgModule,
    MtAccountsModule,
    MtVmsModule,
    // REQ-BOX-TEMPLATE: the template routes (mt/box-templates) and the create-attempt status route (mt/vms/attempts/:requestId).
    // The same instance MtVmsModule imports and re-exports — Nest builds a module once, so nothing is provided twice.
    MtBoxTemplatesModule,
    MtReconcileModule,
    MtAuditModule,
    MtSshKeysModule,
    MtCostModule,
    MtBudgetModule,
    MtGovernanceModule,
    MtMetricsModule,
    MtFinanceModule,
    MtDashboardModule,
    MtSaasFeedModule,
    MtAlertsModule,
    MtMembersModule,
    MtSettingsModule,
    MtBillingModule,
    MtPermissionsModule,
    MtEventsModule,
    MtActivatorModule,
    MtIdleModule,
    MtAgentModule,
    MtOnboardingModule,
    MtDomainsModule,
    MtBoxAddressModule, // UI-F-008: @Global — the create maps its wake address through BOX_ADDRESS_PORT (no MtVmsModule → MtDomainsModule loop)
    MtAccessModule,
    MtObservabilityModule,
    MtHealthModule,
    MtObserveModule,
    MtRegionRefusalsModule, // LIVE-F2: the create screen's read of regions Azure refused
    MtAssistantModule, // UI-P1-003 W8: the read-only assistant + the per-VM activity-log / boot-log reads
    BillingModule,
  ],
  providers: [
    ApiSessionStore,
    // Global: stamp the correlation/request id into every error response + log (§3.7).
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
