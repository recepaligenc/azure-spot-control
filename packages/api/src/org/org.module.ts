import { AzureConnectionMetricsRepo } from './repos/azure-connection-metrics.repo';
import { Module } from '@nestjs/common';
import { MongoService } from '../mongo/mongo.service';
import { OrgService } from './org.service';
import { OrgStore } from './org-store';
import { OrgContextGuard } from './org-context.guard';
import { OrgRolesGuard } from './org-roles.guard';
import { OrgController } from './org.controller';
import { OrgSecurityController } from './org-security.controller';

/**
 * The multi-tenant org layer (P0). OrgStore is built from MongoService (it resolves the tenant Db lazily, so it
 * exists even when Mongo is off during coexistence). Exports OrgService + OrgStore + the guards so the
 * re-platformed services (accounts/vms/... — later) can scope through them.
 */
@Module({
  controllers: [OrgController, OrgSecurityController],
  providers: [
    AzureConnectionMetricsRepo,
    OrgService,
    OrgContextGuard,
    OrgRolesGuard,
    { provide: OrgStore, useFactory: (mongo: MongoService) => new OrgStore(mongo), inject: [MongoService] },
  ],
  exports: [AzureConnectionMetricsRepo, OrgService, OrgStore, OrgContextGuard, OrgRolesGuard],
})
export class OrgModule {}
