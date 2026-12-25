import { Kafka, logLevel, type Producer } from 'kafkajs';

export interface OutboxPublisher {
  publish(orgId: string, eventId: string, value: string): Promise<{ topic: string; partition: number; offset: string }>;
  close(): Promise<void>;
}
export const OUTBOX_PUBLISHER = Symbol('OUTBOX_PUBLISHER');
export const DOMAIN_EVENTS_TOPIC = 'idlezero.domain-events.v1';

/** Stable eventId permits consumer dedup; no cross-restart exactly-once claim. */
export class KafkaOutboxPublisher implements OutboxPublisher {
  private readonly producer: Producer;
  private connected?: Promise<void>;
  constructor(brokers: string[], private readonly topic = DOMAIN_EVENTS_TOPIC) {
    const kafka = new Kafka({ clientId: 'idlezero-domain-outbox', brokers, logLevel: logLevel.NOTHING,
      connectionTimeout: 2000, requestTimeout: 5000, enforceRequestTimeout: true, retry: { retries: 0 } });
    this.producer = kafka.producer({ allowAutoTopicCreation: false, maxInFlightRequests: 1, retry: { retries: 0 } });
  }
  async publish(orgId: string, eventId: string, value: string) {
    this.connected ??= this.producer.connect().catch(e => { this.connected = undefined; throw e; });
    await this.connected;
    const [ack] = await this.producer.send({ topic: this.topic, acks: -1, timeout: 5000,
      messages: [{ key: orgId, value, headers: { eventId, orgId } }] });
    if (!ack || ack.errorCode !== 0 || typeof ack.baseOffset !== 'string' || !/^\d+$/.test(ack.baseOffset)) throw new Error('Broker acknowledgement unavailable');
    return { topic: this.topic, partition: ack.partition, offset: ack.baseOffset };
  }
  async close() { await this.producer.disconnect(); }
}
