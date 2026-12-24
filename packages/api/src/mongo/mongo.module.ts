import { Global, Module } from '@nestjs/common';
import { MongoService } from './mongo.service';

// Global so the org/tenant layer (and, after cut-over, every service) shares one connection. The connection is
// optional (MONGO_URI) during coexistence — MongoService degrades gracefully when unset.
@Global()
@Module({
  providers: [MongoService],
  exports: [MongoService],
})
export class MongoModule {}
