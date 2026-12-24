import { Kafka, logLevel } from 'kafkajs';
import { randomUUID } from 'node:crypto';
import { KafkaOutboxPublisher } from '../src/org/mt-domains/kafka-outbox.publisher';

const brokers = (process.env.KAFKA_TEST_BROKERS ?? '').split(',').filter(Boolean);
(brokers.length ? describe : describe.skip)('real KafkaJS protocol, broker ack and stable identity', () => {
  it('publishes synthetic record to a unique temporary topic, verifies contents and removes topic', async () => {
    const topic = 'spot-relay-test-' + randomUUID();
    const kafka = new Kafka({ clientId: 'spot-relay-acceptance', brokers, logLevel: logLevel.NOTHING, retry: { retries: 0 } });
    const admin = kafka.admin(); const producer = new KafkaOutboxPublisher(brokers, topic);
    const consumer = kafka.consumer({ groupId: 'spot-relay-test-' + randomUUID(), allowAutoTopicCreation: false });
    await admin.connect();
    try {
      await admin.createTopics({ waitForLeaders: true, topics: [{ topic, numPartitions: 1, replicationFactor: 1,
        configEntries: [{ name: 'retention.ms', value: '3600000' }, { name: 'retention.bytes', value: '1048576' }] }] });
      const ack = await producer.publish('oacceptance', 'event1', '{"synthetic":true}');
      expect(ack).toMatchObject({ topic, partition: 0, offset: '0' });
      await consumer.connect(); await consumer.subscribe({ topic, fromBeginning: true });
      let received!: (value: unknown) => void;
      const seen = new Promise(r => { received = r; });
      await consumer.run({ autoCommit: false, eachMessage: async ({ message }) => received({ key: message.key?.toString(), value: message.value?.toString(), id: message.headers?.eventId?.toString() }) });
      let timer!: NodeJS.Timeout;
      try { expect(await Promise.race([seen, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Kafka record missing')), 15000); })])).toEqual({ key: 'oacceptance', value: '{"synthetic":true}', id: 'event1' }); }
      finally { clearTimeout(timer); }
    } finally {
      await consumer.disconnect(); await producer.close(); await admin.deleteTopics({ topics: [topic] });
      expect(await admin.listTopics()).not.toContain(topic); await admin.disconnect();
    }
  }, 60000);
});
