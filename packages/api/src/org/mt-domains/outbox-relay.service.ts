import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InFlight } from '../../common/in-flight';
import { envNumber } from '../../common/env-number';
import { MongoService } from '../../mongo/mongo.service';
import { OrgService, type OrgContext } from '../org.service';
import { OutboxRelayRepo } from './outbox-relay.repo';
import { OUTBOX_PUBLISHER, type OutboxPublisher } from './kafka-outbox.publisher';
import { eventBytes, PermanentOutboxError, retryDelayMs, safeEventId } from './outbox-policy';

export interface OutboxRelayConfig { enabled: boolean; intervalMs: number; brokers: string[] }
export const OUTBOX_RELAY_CONFIG = Symbol('OUTBOX_RELAY_CONFIG');
export function outboxRelayConfig(): OutboxRelayConfig {
  const enabled = process.env.DOMAIN_RELAY_ENABLED === 'true';
  const brokers = (process.env.DOMAIN_KAFKA_BROKERS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (enabled && (!brokers.length || brokers.some(s => !/^[a-zA-Z0-9.-]+:\d{1,5}$/.test(s)))) throw new Error('DOMAIN_KAFKA_BROKERS must contain explicit host:port addresses');
  return { enabled, brokers, intervalMs: envNumber('DOMAIN_RELAY_INTERVAL_MS', 2000, { integer: true, min: 100, max: 60_000 }) };
}
const TIMER = 'mt-domain-outbox-relay';
@Injectable()
export class OutboxRelayService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private readonly inFlight = new InFlight();
  private running = false;
  private cursor = 0;
  constructor(private readonly repo: OutboxRelayRepo, private readonly mongo: MongoService,
    private readonly orgs: OrgService, private readonly scheduler: SchedulerRegistry,
    @Inject(OUTBOX_PUBLISHER) private readonly publisher: OutboxPublisher,
    @Inject(OUTBOX_RELAY_CONFIG) private readonly config: OutboxRelayConfig) {}
  onApplicationBootstrap() {
    if (!this.config.enabled) return;
    const timer = setInterval(() => { void this.runOnce().catch(() => this.logger.error('Outbox directory pass failed')); }, this.config.intervalMs);
    this.scheduler.addInterval(TIMER, timer);
  }
  async onModuleDestroy() {
    if (this.scheduler.doesExist('interval', TIMER)) this.scheduler.deleteInterval(TIMER);
    await this.inFlight.stopAndDrain();
    await this.publisher.close();
  }
  async runOnce(): Promise<string[]> {
    if (!this.config.enabled || this.running || !this.mongo.isConnected()) return [];
    const end = this.inFlight.begin();
    if (!end) return [];
    this.running = true;
    const outcomes: string[] = [];
    try {
      const ids = (await this.orgs.listActiveOrgIds()).sort();
      const count = Math.min(ids.length, 20);
      const chosen = Array.from({ length: count }, (_, i) => ids[(this.cursor + i) % ids.length]);
      this.cursor = ids.length ? (this.cursor + count) % ids.length : 0;
      for (const orgId of chosen) {
        if (this.inFlight.stopping) break;
        try {
          const row = await this.repo.claim(orgId);
          if (!row) continue;
          try {
            const value = eventBytes(orgId, row);
            const ack = await this.publisher.publish(orgId, row._id, value);
            outcomes.push(await this.repo.acknowledge(orgId, row, ack) ? 'dispatched' : 'stale-lease');
          } catch (err) {
            if (err instanceof PermanentOutboxError) {
              outcomes.push(await this.repo.quarantine(orgId, row, err.code) ? 'quarantined' : 'stale-lease');
            } else {
              outcomes.push(await this.repo.defer(orgId, row, retryDelayMs(row.relay!.attempts)) ? 'retry-scheduled' : 'stale-lease');
            }
          }
        } catch {
          // A DB failure keeps the lease/pending row recoverable; never leak raw driver/provider diagnostics.
          this.logger.error(`Outbox delivery pass failed org=${orgId}`);
          outcomes.push('store-unavailable');
        }
      }
      return outcomes;
    } finally { this.running = false; end(); }
  }
  async status(ctx: OrgContext) {
    this.authorize(ctx);
    return { enabled: this.config.enabled, ...await this.repo.status(ctx.orgId) };
  }
  async retry(ctx: OrgContext, id: string, revision: number, reason: string): Promise<void> {
    this.authorize(ctx);
    // Repeat at the service boundary; direct callers cannot bypass controller validation.
    if (!Number.isSafeInteger(revision) || revision < 1 || !reason.trim() || reason.length > 500 || !safeEventId(id)) throw new BadRequestException('Invalid replay request');
    await this.repo.retry(ctx, id, revision, reason.trim());
  }
  private authorize(ctx: OrgContext) {
    if (!['org-admin', 'operator'].includes(ctx.role)) throw new ForbiddenException('Operator role required');
  }
}
