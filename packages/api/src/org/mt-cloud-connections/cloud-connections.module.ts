import { CloudCostService } from './cloud-cost.service';
import { CloudCostController } from './cloud-cost.controller';
import { AwsCostSdk } from '../../providers/aws/aws-cost-sdk';
import { CloudBillingService } from './cloud-billing.service';
import { CloudBillingController } from './cloud-billing.controller';
import { CloudCostBudgetRepo } from './cloud-cost-budget.repo';
import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { CloudConnectionsController } from './cloud-connections.controller';
import { CloudConnectionsService } from './cloud-connections.service';
import { CloudConnectionsRepo } from './cloud-connections.repo';
import { CloudConnectionFactory } from '../../providers/cloud-connection-factory';
import { AwsLiveSdk } from '../../providers/aws/aws-live-sdk';
import { GcpLiveTransport } from '../../providers/gcp/gcp-live-transport';
import { GcpWorkloadAssertion } from '../../providers/gcp/gcp-workload-assertion.port';
import { ConnectionArtifactsService } from '../mt-onboarding/connection-artifacts.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { AwsControlSdk } from '../../providers/aws/aws-control-sdk';
import { CloudControlService } from './cloud-control.service';
import { CloudPowerController } from './cloud-power.controller';
import { CloudPowerRepo } from './cloud-power.repo';
import { CloudPowerService } from './cloud-power.service';
import { AwsScheduleSdk } from '../../providers/aws/aws-schedule-sdk';
import { CloudScheduleAccessService } from './cloud-schedule-access.service';
import { CloudScheduleController } from './cloud-schedule.controller';
import { MtSettingsModule } from '../mt-settings/mt-settings.module';
import { CloudScheduleAuthorityService } from './cloud-schedule-authority.service';
import { CloudScheduleService } from './cloud-schedule.service';
import { CloudScheduleWorker } from './cloud-schedule.worker';
@Module({
  imports: [OrgModule, MtSettingsModule], controllers: [CloudConnectionsController, CloudPowerController, CloudBillingController, CloudCostController, CloudScheduleController],
  providers: [CloudConnectionsService, CloudConnectionsRepo, CloudConnectionFactory, AwsLiveSdk, GcpLiveTransport, GcpWorkloadAssertion, ConnectionArtifactsService, MongoAuditRepo,
    AwsControlSdk, CloudControlService, CloudPowerRepo, CloudPowerService, AwsCostSdk, CloudBillingService, CloudCostBudgetRepo, CloudCostService,
    AwsScheduleSdk, CloudScheduleAccessService, CloudScheduleAuthorityService, CloudScheduleService, CloudScheduleWorker],
  exports: [CloudConnectionsService],
})
export class CloudConnectionsModule {}
