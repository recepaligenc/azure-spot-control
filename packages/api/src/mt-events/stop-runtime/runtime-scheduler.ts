import { ConflictException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore, type TenantCollection } from '../../org/org-store';
import { OrgService, type OrgContext } from '../../org/org.service';
import { InFlight } from '../../common/in-flight';
import { MongoEventRecordsRepo } from '../event-store';
import { StopRuntimeMode } from './runtime-mode';
import { StopRuntimeWorker } from './runtime-worker';
import { StopEffectWorker } from './effect-worker';
import { StopRetentionHorizon } from './retention-horizon';
import { StopRetentionReclaim } from './retention-reclaim';

const INTERVAL = 'stop-runtime-v1';
@Injectable()
export class StopRuntimeScheduler implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(StopRuntimeScheduler.name);
  private readonly inFlight = new InFlight();
  private readonly owner = `stop:${randomUUID()}`;
  private afterOrg?: string;
  private running = false;
  private armed = false;
  private lastRunAt: string | null = null;
  private lastOutcome: 'idle' | 'progress' | 'backlog' | 'blocked' | 'error' = 'idle';
  constructor(private readonly mode: StopRuntimeMode, private readonly mongo: MongoService,
    private readonly store: OrgStore, private readonly orgs: OrgService, private readonly scheduler: SchedulerRegistry) {}
  getStatus() { return { enabled: this.mode.enabled, armed: this.armed, running: this.running, lastRunAt: this.lastRunAt, lastOutcome: this.lastOutcome }; }
  async onModuleInit() {
    // Fixture suites create/drop namespaces after app.init; enabled integration tests explicitly exercise this same preflight.
    if (process.env.NODE_ENV !== 'test') await this.validateActivation();
  }
  async validateActivation(): Promise<void> {
    if (!this.mongo.isConnected()) {
      if (this.mode.enabled) throw new Error('Durable stop mode requires Mongo');
      return;
    }
    let after: string | undefined;
    for (;;) {
      const ids = await this.orgs.listOrgIdsPage(after, 32, 5000); if (!ids.length) return;
      for (const orgId of ids) {
        const tenant = this.store.for(orgId);
        const records = new MongoEventRecordsRepo(this.mongo);
        if (!this.mode.enabled) {
          if (await tenant.collection('stop_publications').findOne({}, { maxTimeMS: 5000 }) ||
            await tenant.collection('stop_evidence').findOne({}, { maxTimeMS: 5000 }) ||
            await records.hasAnyStopCapturePending(orgId)) throw new Error('Durable stop data requires a reviewed rollback migration before legacy mode');
        } else {
          if (await tenant.collection('stop_publications').findOne({ revisionIdentityVersion: { $ne: 1 } }, { maxTimeMS: 5000 }) ||
            await tenant.collection('stop_effect_manifests').findOne({ retractionSchema: { $ne: 1 } }, { maxTimeMS: 5000 }) ||
            await tenant.collection('stop_evidence').findOne({ assignmentSchema: { $ne: 1 } }, { maxTimeMS: 5000 })) throw new Error('Durable stop activation requires explicit legacy schema migration');
          if (await records.hasLegacyAzureStopWork(orgId)) throw new Error('Finish or explicitly migrate legacy Azure event work before durable activation');
        }
      }
      after = ids[ids.length - 1];
    }
  }
  onApplicationBootstrap() {
    if (!this.mode.enabled || process.env.NODE_ENV === 'test') return;
    this.scheduler.addInterval(INTERVAL, setInterval(() => void this.runOnce(), 5000));
    this.armed = true; void this.runOnce();
  }
  async onModuleDestroy() {
    if (this.scheduler.doesExist('interval', INTERVAL)) this.scheduler.deleteInterval(INTERVAL);
    this.armed = false; await this.inFlight.stopAndDrain();
  }
  private async next(ctx: OrgContext, name: TenantCollection, cursorId: string, filter: Document) {
    const tenant = this.store.for(ctx.orgId), cursors = tenant.collection<Document & { _id: string }>('stop_runtime_cursors');
    const cursor = await cursors.findOne({ _id: cursorId });
    if (cursor && cursor.orgId !== ctx.orgId) throw new Error('Stop scheduler cursor integrity failure');
    const collection = tenant.collection<Document & { _id: string; orgId: string }>(name);
    let row = await collection.find({ ...filter, ...(typeof cursor?.after === 'string' ? { _id: { $gt: cursor.after } } : {}) }, { maxTimeMS: 5000 }).sort({ _id: 1 }).limit(1).next();
    if (!row && cursor?.after) row = await collection.find(filter, { maxTimeMS: 5000 }).sort({ _id: 1 }).limit(1).next();
    if (row) {
      if (row.orgId !== ctx.orgId) throw new Error('Stop scheduler work integrity failure');
      await cursors.updateOne({ _id: cursorId }, { $set: { orgId: ctx.orgId, after: row._id } }, { upsert: true });
    }
    return row;
  }
  /** One organization and bounded phases per pass; no cloud calls or paid operations. */
  async runOnce(): Promise<void> {
    if (!this.mode.enabled || this.running || !this.mongo.isConnected()) return;
    const end = this.inFlight.begin(); if (!end) return;
    this.running = true;
    let phase: 'organizations' | 'provision' | 'projection' | 'effects' | 'reclamation' | 'retention' = 'organizations';
    try {
      let ids = await this.orgs.listOrgIdsPage(this.afterOrg, 1, 5000);
      if (!ids.length && this.afterOrg) ids = await this.orgs.listOrgIdsPage(undefined, 1, 5000);
      if (!ids.length) { this.lastOutcome = 'idle'; return; }
      const orgId = ids[0]; this.afterOrg = orgId;
      const ctx: OrgContext = { orgId, userId: 'system:stop-runtime', role: 'system:stop-runtime', subtreeIds: [orgId] };
      phase = 'provision'; await this.store.ensureProvisioned(orgId);
      phase = 'projection';
      const runtime = await new StopRuntimeWorker(this.store, this.mongo).drain(ctx, this.owner, { maxSteps: 16, maxDurationMs: 2500 });
      this.lastOutcome = runtime.outcome === 'idle' ? 'idle' : runtime.outcome === 'blocked' ? 'blocked' : 'backlog';
      phase = 'effects';
      const effect = await this.next(ctx, 'stop_groups', 'scheduler-effect', {
        $expr: { $lt: [{ $ifNull: ['$appliedEffectSequence', 0] }, { $ifNull: ['$nextEffectSequence', 0] }] },
      });
      if (effect) {
        const outcome = await new StopEffectWorker(this.store, this.mongo).step(ctx, effect._id, this.owner);
        this.lastOutcome = outcome === 'applied' ? 'backlog' : outcome === 'blocked' ? 'blocked' : 'backlog';
      }
      phase = 'reclamation';
      const reclaim = await this.next(ctx, 'stop_groups', 'scheduler-reclaim', { retentionGeneration: { $exists: true },
        $expr: { $ne: [{ $ifNull: ['$reclaimedHorizon', null] }, '$retentionHorizon'] } });
      if (reclaim) {
        const outcome = await new StopRetentionReclaim(this.store, this.mongo).step(ctx, reclaim._id);
        this.lastOutcome = outcome === 'blocked' ? 'blocked' : 'backlog';
      }
      phase = 'retention';
      const resource = await this.next(ctx, 'stop_resource_heads', 'scheduler-retention', { accountId: { $type: 'string' }, resourceId: { $type: 'string' } });
      if (resource) {
        try {
          const outcome = await new StopRetentionHorizon(this.store, this.mongo).begin(ctx, String(resource.accountId), String(resource.resourceId));
          if (outcome !== 'idle') this.lastOutcome = 'backlog';
        } catch (error) {
          if (!(error instanceof ConflictException)) throw error;
          this.lastOutcome = 'blocked'; // prerequisite work remains discoverable; never reported complete
        }
      }
    } catch {
      this.lastOutcome = 'error'; this.log.error(`Durable stop pass failed in ${phase}; pending work retained`);
    } finally { this.lastRunAt = new Date().toISOString(); this.running = false; end(); }
  }
}
