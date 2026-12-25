import { Global, Module } from '@nestjs/common';
import { MongoService } from '../../mongo/mongo.service';
import { AwsAdapterClient } from '../../providers/aws/aws-adapter-client';
import { NEW_NAMES_EVIDENCE, NewNamesGuard, type NewNamesEvidence } from './new-names.guard';

/**
 * Provides the ONE `NewNamesGuard`. Global, because the four modules that create connections and domains need it and none
 * of them owns it. Imported once, in app.module.ts. The adapter client holds no state, so it is made here.
 */
@Global()
@Module({
  providers: [
    {
      provide: NEW_NAMES_EVIDENCE,
      inject: [MongoService],
      useFactory: (mongo: MongoService): NewNamesEvidence => {
        const adapter = new AwsAdapterClient();
        return { database: () => mongo.loginEvidence(), awsNamesTables: () => adapter.namesTables() };
      },
    },
    NewNamesGuard,
  ],
  exports: [NewNamesGuard],
})
export class NewNamesModule {}
