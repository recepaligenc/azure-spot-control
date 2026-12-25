// events-move.cjs — the message part of scripts/idlezero-move (OSS-P2-005, wave 3, plan section 5 step 6).
//
// Runs inside the product's own API image (it needs the product's message client) on the private network the move
// tool creates. The OLD broker runs on a scratch COPY of its volume; the NEW broker on an empty volume. Event
// contents are never printed: positions, counts and checksums only. The last line of output is `RESULT <json>`.
//
// Commands (env CMD): wait · positions · export · import
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Kafka, logLevel } = require('kafkajs');

const BEFORE = { topic: 'spot.domain-events.v1', group: 'spot.m6.domain-projection.v1' }; // rename-keep
const AFTER = { topic: 'idlezero.domain-events.v1', group: 'idlezero.m6.domain-projection.v1' };
// OLD is the side that is read, NEW the side that is written. `reverse` (REVERSE=1) reads the new names.
const [OLD, NEW] = process.env.REVERSE === '1' ? [AFTER, BEFORE] : [BEFORE, AFTER];
const EXPORT = '/export/events.ndjson';

class Refusal extends Error {}
const refuse = (why) => { throw new Refusal(why); };
const kafka = (broker) => new Kafka({ clientId: 'idlezero-move', brokers: [broker], logLevel: logLevel.NOTHING, retry: { retries: 8 } });
const b64 = (value) => (value === null || value === undefined ? null : Buffer.from(value).toString('base64'));
/** One record's identity for the comparison: key, headers (names sorted) and value. Position and time are not part of it. */
const fingerprint = (record) => crypto.createHash('sha256')
  .update(JSON.stringify([record.key, Object.keys(record.headers).sort().map((name) => [name, record.headers[name]]), record.value]))
  .digest('hex');
const sequenceChecksum = (fingerprints) => crypto.createHash('sha256').update(fingerprints.join('\n')).digest('hex');

async function positions(admin) {
  const topics = await admin.listTopics();
  if (!topics.includes(OLD.topic)) return null;
  const ends = await admin.fetchTopicOffsets(OLD.topic);
  const confirmed = (await admin.fetchOffsets({ groupId: OLD.group, topics: [OLD.topic] }))[0]?.partitions ?? [];
  return ends.map((p) => {
    const mine = confirmed.find((c) => c.partition === p.partition);
    const committed = mine && mine.offset !== '-1' && mine.offset !== null ? BigInt(mine.offset) : null;
    return { partition: p.partition, earliest: BigInt(p.low), confirmed: committed, end: BigInt(p.high) };
  }).sort((a, b) => a.partition - b.partition);
}
const printable = (list) => list.map((p) => ({ partition: p.partition, earliest: String(p.earliest), confirmed: p.confirmed === null ? null : String(p.confirmed), end: String(p.end), start: p.start === undefined ? undefined : String(p.start) }));

/** Where the reader would continue. No confirmed position: the earliest kept record, which is what the reader does
 *  on a first start. A confirmed position outside what the broker still keeps is not guessed around. */
function withStart(list) {
  return list.map((p) => {
    if (p.confirmed === null) return { ...p, start: p.earliest };
    if (p.confirmed < p.earliest || p.confirmed > p.end) {
      refuse(`partition ${p.partition}: the reader's confirmed position ${p.confirmed} is outside what the broker keeps (earliest ${p.earliest}, end ${p.end}). ` +
        'Records were lost to retention, or the copy is damaged. Nothing was moved; decide with these numbers in hand');
    }
    return { ...p, start: p.confirmed };
  });
}

/** Every record of one topic from the given start positions to the end positions, per partition, in order. */
async function readRange(broker, topic, ranges) {
  const wanted = ranges.filter((r) => r.start < r.end);
  const out = new Map(ranges.map((r) => [r.partition, []]));
  if (!wanted.length) return out;
  const consumer = kafka(broker).consumer({ groupId: `idlezero-move-${crypto.randomBytes(6).toString('hex')}` });
  await consumer.connect();
  await consumer.subscribe({ topic, fromBeginning: true });
  const open = new Set(wanted.map((r) => r.partition));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`reading ${topic} did not reach the end within ten minutes`)), 600_000);
    consumer.run({
      autoCommit: false,
      eachMessage: async ({ partition, message }) => {
        const range = wanted.find((r) => r.partition === partition);
        const offset = BigInt(message.offset);
        if (!range || offset < range.start || offset >= range.end) return;
        const headers = Object.fromEntries(Object.entries(message.headers ?? {}).map(([name, value]) => [name, b64(value)]));
        out.get(partition).push({ partition, offset: String(offset), timestamp: message.timestamp, key: b64(message.key), headers, value: b64(message.value) });
        if (offset === range.end - 1n) { open.delete(partition); if (!open.size) { clearTimeout(timer); resolve(); } }
      },
    }).catch(reject);
    for (const range of wanted) consumer.seek({ topic, partition: range.partition, offset: String(range.start) });
  });
  await consumer.disconnect();
  return out;
}

const commands = {
  async wait() {
    for (let i = 0; i < 90; i += 1) {
      const admin = kafka(process.env.BROKER).admin();
      try {
        // Answering is not enough: right after a start a partition may have no leader yet, and a read would fail.
        await admin.connect();
        const topics = (await admin.listTopics()).filter((t) => !t.startsWith('__'));
        const metadata = topics.length ? (await admin.fetchTopicMetadata({ topics })).topics : [];
        const leaderless = metadata.flatMap((t) => t.partitions).filter((p) => p.leader < 0).length;
        if (leaderless) throw new Error('a partition has no leader yet');
        for (const topic of topics) await admin.fetchTopicOffsets(topic);
        await admin.disconnect();
        return { ready: true, seconds: i * 2, topics: topics.length };
      } catch { await admin.disconnect().catch(() => undefined); }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error('the broker did not answer within three minutes');
  },

  /** Read-only: the three positions per partition and where the export will start. */
  async positions() {
    const admin = kafka(process.env.BROKER).admin();
    await admin.connect();
    const list = await positions(admin);
    await admin.disconnect();
    if (list === null) return { topic: false };
    return { topic: true, partitions: printable(withStart(list)) };
  },

  async export() {
    const admin = kafka(process.env.BROKER).admin();
    await admin.connect();
    const list = withStart(await positions(admin));
    await admin.disconnect();
    const records = await readRange(process.env.BROKER, OLD.topic, list);
    const handle = fs.openSync(EXPORT, 'w', 0o600);
    const perPartition = {};
    for (const p of list) {
      const rows = records.get(p.partition);
      for (const row of rows) fs.writeSync(handle, `${JSON.stringify(row)}\n`);
      perPartition[p.partition] = { records: rows.length, checksum: sequenceChecksum(rows.map(fingerprint)) };
    }
    fs.closeSync(handle);
    return { partitions: printable(list), exported: perPartition, total: Object.values(perPartition).reduce((n, p) => n + p.records, 0) };
  },

  /** The new topic gets the same number of partitions and the exported records, partition by partition, in order.
   *  Then the new topic is read back from its beginning and compared record by record. */
  async import() {
    const partitions = Number(process.env.PARTITIONS);
    const rows = fs.readFileSync(EXPORT, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const admin = kafka(process.env.BROKER).admin();
    await admin.connect();
    if ((await admin.listTopics()).includes(NEW.topic)) refuse(`the new broker already has a topic ${NEW.topic}`);
    await admin.createTopics({ waitForLeaders: true, topics: [{ topic: NEW.topic, numPartitions: partitions, replicationFactor: 1 }] });
    const producer = kafka(process.env.BROKER).producer({ allowAutoTopicCreation: false, idempotent: true, maxInFlightRequests: 1 });
    await producer.connect();
    const decode = (value) => (value === null ? null : Buffer.from(value, 'base64'));
    for (let partition = 0; partition < partitions; partition += 1) {
      const mine = rows.filter((r) => r.partition === partition);
      for (let i = 0; i < mine.length; i += 200) {
        await producer.send({
          topic: NEW.topic, acks: -1,
          messages: mine.slice(i, i + 200).map((r) => ({ partition, key: decode(r.key), value: decode(r.value), timestamp: r.timestamp, headers: Object.fromEntries(Object.entries(r.headers).map(([name, value]) => [name, decode(value)])) })),
        });
      }
    }
    await producer.disconnect();
    const ends = (await admin.fetchTopicOffsets(NEW.topic)).sort((a, b) => a.partition - b.partition);
    await admin.disconnect();
    const back = await readRange(process.env.BROKER, NEW.topic, ends.map((p) => ({ partition: p.partition, start: BigInt(p.low), end: BigInt(p.high) })));
    const written = {};
    for (const p of ends) {
      const expected = rows.filter((r) => r.partition === p.partition).map(fingerprint);
      const got = back.get(p.partition).map(fingerprint);
      if (expected.length !== got.length || expected.some((f, i) => f !== got[i])) {
        throw new Error(`partition ${p.partition}: the records read back from the new topic are not the exported records, in order (${got.length} read, ${expected.length} exported)`);
      }
      written[p.partition] = { records: got.length, checksum: sequenceChecksum(got) };
    }
    return { topic: NEW.topic, partitions, written, total: rows.length };
  },
};

(async () => {
  try {
    const run = commands[process.env.CMD];
    if (!run) throw new Error(`unknown command ${process.env.CMD}`);
    console.log(`RESULT ${JSON.stringify({ ok: true, ...(await run()) })}`);
    process.exit(0);
  } catch (e) {
    console.log(`RESULT ${JSON.stringify({ ok: false, refused: e instanceof Refusal, why: String(e.message ?? e) })}`);
    process.exit(e instanceof Refusal ? 3 : 1);
  }
})();
