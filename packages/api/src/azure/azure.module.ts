import { Module } from '@nestjs/common';
import { AzureComputeService } from './azure-compute.service';
import { AzureNetworkService } from './azure-network.service';
import { AzureDiskService } from './azure-disk.service';
import { AzureLockService } from './azure-lock.service';
import { AzureActivityService } from './azure-activity.service';
import { AzureMetricsService } from './azure-metrics.service';
import { AzurePolicyService } from './azure-policy.service';
import { AzurePlacementService } from './azure-placement.service';
import { AzureQuotaService } from './azure-quota.service';

const services = [
  AzureComputeService,
  AzureNetworkService,
  AzureDiskService,
  AzureLockService,
  AzureActivityService,
  AzureMetricsService,
  AzurePolicyService,
  AzurePlacementService,
  AzureQuotaService,
];

@Module({
  providers: services,
  exports: services,
})
export class AzureModule {}
