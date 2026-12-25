import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { Kafka, type Consumer, type EachMessagePayload } from 'kafkajs';
import { createHash } from 'node:crypto';
import { InFlight } from '../common/in-flight';
import { MongoService } from '../mongo/mongo.service';
import { DomainProjectionService } from './domain-projection.service';
import { PermanentProjectionError } from './domain-binding-materializer';

const TOPIC = 'idlezero.domain-events.v1';
const GROUP = 'idlezero.m6.domain-projection.v1';

/** Default-off local Kafka consumer. Kafka acknowledgement follows durable effects/quarantine; duplicates are expected. */
@Injectable()
export class DomainProjectionConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DomainProjectionConsumer.name);
  private readonly inFlight = new InFlight();
  private consumer: Consumer | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private connected = false;
  constructor(private readonly projection: DomainProjectionService, private readonly mongo: MongoService) {}
  onApplicationBootstrap() {
    if (process.env.DOMAIN_CONSUMER_ENABLED !== 'true') return;
    const brokers = (process.env.DOMAIN_KAFKA_BROKERS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (!brokers.length || brokers.some(s => !/^[a-zA-Z0-9.-]+:\d{1,5}$/.test(s) || Number(s.split(':')[1]) > 65535)) throw new Error('Explicit Kafka broker addresses required');
    this.consumer = new Kafka({ clientId: 'idlezero-m6-domain-projection', brokers, connectionTimeout: 3000, requestTimeout: 5000,
      enforceRequestTimeout: true, retry: { retries: 0 } }).consumer({ groupId: GROUP, allowAutoTopicCreation: false, sessionTimeout: 30000 });
    this.consumer.on(this.consumer.events.CRASH, () => { this.connected = false; });
    this.timer = setInterval(() => { void this.tick(); }, 2000);
    void this.tick();
  }
  private async tick() {
    if (this.busy || !this.consumer || !this.mongo.isConnected()) return;
    const end = this.inFlight.begin(); if (!end) return;
    this.busy = true;
    try {
      if (!this.connected) {
        await this.consumer.disconnect();
        await this.consumer.connect();
        await this.consumer.subscribe({ topic: TOPIC, fromBeginning: true });
        // run() may resolve after an emitted CRASH; never overwrite the crash handler's false.
        this.connected = true;
        await this.consumer.run({ autoCommit: false, eachMessage: async payload => {
          const done = this.inFlight.begin(); if (!done) throw new Error('Consumer stopping');
          const heartbeat = setInterval(() => { void payload.heartbeat().catch(() => undefined); }, 5000);
          try { await this.message(payload); } finally { clearInterval(heartbeat); done(); }
        } });
      }
      await this.projection.drain();
    } catch { this.connected = false; this.logger.error('Domain projection dependency unavailable; durable pending records retained'); }
    finally { this.busy = false; end(); }
  }
  /** Public for an integration harness to feed actual Kafka records without simulating business effects. */
  async message({ topic, partition, message, heartbeat }: EachMessagePayload) {
    if (!this.consumer || topic !== TOPIC) throw new Error('Consumer not active');
    try {
      const header = (key: string): string => {
        const value = message.headers?.[key];
        if (Array.isArray(value) || value === undefined) throw new PermanentProjectionError('invalid-envelope');
        return Buffer.isBuffer(value) ? value.toString('utf8') : value;
      };
      if (!message.key || !message.value || message.value.length > 128 * 1024) throw new PermanentProjectionError('invalid-envelope');
      let payload: unknown;
      try { payload = JSON.parse(message.value.toString('utf8')); } catch { throw new PermanentProjectionError('invalid-envelope'); }
      await this.projection.consume(message.key.toString('utf8'), payload, header('orgId'), header('eventId'));
    } catch (error) {
      if (!(error instanceof PermanentProjectionError)) throw error;
      // Unattributable/malformed ingress never enters a tenant namespace or stores its arbitrary raw body.
      const id = createHash('sha256').update(`${topic}\0${partition}\0${message.offset}`).digest('hex');
      await this.mongo.registryCollection('domain_projection_rejections').updateOne({ _id: id } as never,
        { $setOnInsert: { topic: TOPIC, partition, offset: message.offset, code: error.code, observedAt: new Date() } }, { upsert: true });
    }
    await heartbeat();
    await this.consumer.commitOffsets([{ topic: TOPIC, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
  }
  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    await this.inFlight.stopAndDrain();
    await this.consumer?.disconnect();
  }
}
