import { Module } from '@nestjs/common';
import { MongoModule } from '../../mongo/mongo.module';
import { OrgModule } from '../org.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { RegionRefusalsRepo } from '../repos/region-refusals.repo';
import { MtRegionRefusalsController } from './mt-region-refusals.controller';

/**
 * LIVE-F2's own module (plan v7 §5.4). It EXPORTS the store so the create path can record answers into the same
 * provider when that wiring lands (it waits on `packages/api/src/azure/azure-error.ts`). Both repos are stateless —
 * every call resolves the caller's org collection — so a local `MongoAccountsRepo` holds no per-instance state that
 * could diverge from another module's copy.
 */
@Module({
  imports: [MongoModule, OrgModule], // OrgStore is the repos' isolation choke point — it comes from OrgModule
  controllers: [MtRegionRefusalsController],
  providers: [MongoAccountsRepo, RegionRefusalsRepo],
  exports: [RegionRefusalsRepo],
})
export class MtRegionRefusalsModule {}
