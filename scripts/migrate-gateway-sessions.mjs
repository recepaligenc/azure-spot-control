import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

/** Metadata-only preflight by default; collMod is permitted only by an explicitly authorized --apply. */
export async function migrateGatewayLogoutIndex(db, targetSeconds, { apply = false } = {}) {
  const rows = db.collection('gw_kc_sessions');
  const read = () => rows.listIndexes().toArray().catch(error => { if (error.code === 26) return []; throw error; });
  const find = indexes => indexes.find(index => Object.keys(index.key).length === 1 && index.key.createdAt === 1);
  const index = find(await read());
  const currentSeconds = index?.expireAfterSeconds ?? null;
  const action = !index ? 'create' : currentSeconds === targetSeconds ? 'none' : 'update';
  const result = { currentSeconds, targetSeconds, action, written: false };
  if (apply && action !== 'none') {
    if (index) await db.command({ collMod: 'gw_kc_sessions', index: { name: index.name, expireAfterSeconds: targetSeconds } });
    else await rows.createIndex({ createdAt: 1 }, { expireAfterSeconds: targetSeconds });
    if (find(await read())?.expireAfterSeconds !== targetSeconds) throw new Error('logout index verification failed');
    result.written = true;
  }
  return result;
}

/** Offline, compare-and-set migration. The codec comes from the SAME built gateway used for rollout. */
export async function migrateGatewaySessions(collection, codec, { apply = false, rotate = false } = {}) {
  const result = { inspected: 0, plaintext: 0, encrypted: 0, planned: 0, written: 0, conflicts: 0, invalid: 0, apply };
  const plans = [];
  for await (const row of collection.find({})) {
    result.inspected++;
    try {
      if (typeof row._id !== 'string' || !(row.expires instanceof Date) || !Number.isFinite(row.expires.getTime())) throw new Error();
      let session;
      if (codec.isCiphertext(row.session)) {
        session = codec.deserialize(row._id, await codec.crypto.decrypt(row.session));
        result.encrypted++;
        if (!rotate || row.session.startsWith(`gw-session:v1:${codec.activeKid}:`)) continue;
      } else {
        session = typeof row.session === 'string' ? JSON.parse(row.session) : row.session;
        if (!session || typeof session !== 'object' || !session.cookie) throw new Error();
        result.plaintext++;
      }
      const encrypted = await codec.crypto.encrypt(codec.serialize(row._id, session));
      // Preflight every row before writing ANY. No raw session/token appears in output or an error.
      plans.push({ id: row._id, original: row.session, expires: row.expires, encrypted });
      result.planned++;
    } catch { result.invalid++; }
  }
  if (apply && result.invalid === 0) {
    for (const row of plans) {
      const changed = await collection.updateOne(
        { _id: row.id, session: row.original, expires: row.expires },
        { $set: { session: row.encrypted } },
      );
      if (changed.matchedCount === 1) result.written++; else result.conflicts++;
    }
  }
  return result;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help')) {
    console.log('Usage: node scripts/migrate-gateway-sessions.mjs [--apply] [--rotate]\nDefault: dry-run (no database writes). Requires GATEWAY_SESSION_MIGRATION_URI, GATEWAY_SESSION_MIGRATION_DB, GATEWAY_SESSION_KEYRING_JSON and a built @idlezero/gateway. Output contains counts and index metadata only. --rotate rewrites old encrypted keys using activeKid; --apply performs compare-and-set updates AND updates the logout join TTL to eight days (collMod maintenance privilege required on an existing index).');
    return;
  }
  if ([...args].some(arg => !['--apply', '--rotate'].includes(arg))) throw new Error('unsupported option');
  const uri = process.env.GATEWAY_SESSION_MIGRATION_URI;
  const dbName = process.env.GATEWAY_SESSION_MIGRATION_DB;
  if (!uri || !dbName) throw new Error('explicit migration database configuration required');
  const require = createRequire(import.meta.url);
  const { MongoClient } = require('mongodb');
  const { parseSessionKeyring, createSessionCrypto, isSessionCiphertext } = require('../packages/gateway/dist/gateway/src/session-crypto.js');
  const { serializeGatewaySession, deserializeGatewaySession, GATEWAY_LOGOUT_RETENTION_SECONDS } = require('../packages/gateway/dist/gateway/src/session-store.js');
  const keys = parseSessionKeyring(process.env.GATEWAY_SESSION_KEYRING_JSON);
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db(dbName);
    // Inspect metadata before touching session rows, including when insufficient maintenance permissions fail.
    let logoutIndex = await migrateGatewayLogoutIndex(db, GATEWAY_LOGOUT_RETENTION_SECONDS);
    const result = await migrateGatewaySessions(db.collection('gw_sessions'), {
      crypto: createSessionCrypto(keys), activeKid: keys.activeKid,
      isCiphertext: isSessionCiphertext, serialize: serializeGatewaySession, deserialize: deserializeGatewaySession,
    }, { apply: args.has('--apply'), rotate: args.has('--rotate') });
    if (args.has('--apply') && !result.invalid && !result.conflicts) logoutIndex = await migrateGatewayLogoutIndex(db, GATEWAY_LOGOUT_RETENTION_SECONDS, { apply: true });
    console.log(JSON.stringify({ ...result, logoutIndex }));
    if (result.invalid || result.conflicts) process.exitCode = 2;
  } finally { await client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('Gateway session migration failed; check the explicit database, built gateway and keyring configuration. No credentials or session data were printed.'); process.exitCode = 1; });
}
