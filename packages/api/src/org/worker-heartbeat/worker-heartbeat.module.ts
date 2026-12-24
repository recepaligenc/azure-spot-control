/**
 * Worker heartbeat module — provides the WorkerHeartbeatRepo for tracking per-org worker state.
 *
 * This module provides access to the global `worker_heartbeats` collection, which stores
 * one document per org with the worker's last run time, last success time, and failure count.
 *
 * The repo takes the NARROW `GlobalRegistryProvider`, which is an interface and so has no runtime token: it is built
 * by a factory from MongoService (the same wiring as the domains registries in mt-domains.module). Listing the class
 * as a plain provider made Nest look for a token that does not exist, and the whole app failed to boot.
 */
import { Module } from '@nestjs/common';
import { MongoService } from '../../mongo/mongo.service';
import { WorkerHeartbeatRepo } from './worker-heartbeat.repo';

@Module({
  providers: [{ provide: WorkerHeartbeatRepo, useFactory: (m: MongoService) => new WorkerHeartbeatRepo(m), inject: [MongoService] }],
  exports: [WorkerHeartbeatRepo],
})
export class WorkerHeartbeatModule {}
