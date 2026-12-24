import { isIsolatedTestMongo } from './mongo-guard';
import { MongoClient, type Db } from 'mongodb';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { SessionData } from 'express-session';
import { createSessionCrypto } from '../../gateway/src/session-crypto';
import { createGatewaySessionStore, ensureGatewayLogoutIndexes, type GatewaySessionStore, type GatewaySessionDocument } from '../../gateway/src/session-store';

describe('Gateway encrypted session persistence in Mongo', () => {
  let client: MongoClient, db: Db;
  const first = Buffer.alloc(32, 21).toString('base64'), second = Buffer.alloc(32, 22).toString('base64');
  const keys = { activeKid: 'first', keys: { first } };
  const set = (store: GatewaySessionStore, sid: string, data: SessionData) => new Promise<void>((resolve, reject) => store.set(sid, data, err => err ? reject(err) : resolve()));
  const get = (store: GatewaySessionStore, sid: string) => new Promise<SessionData | null | undefined>((resolve, reject) => store.get(sid, (err, data) => err ? reject(err) : resolve(data)));
  beforeAll(async () => {
    if (!isIsolatedTestMongo()) throw new Error('Use an isolated local or explicit CI Mongo worker');
    client = await MongoClient.connect(process.env.MONGO_URI!); db = client.db(process.env.MONGO_DB);
  });
  beforeEach(async () => { await db.collection('gw_sessions').deleteMany({}); });
  afterAll(async () => { await client?.close(); });
  const data = () => ({ cookie: { originalMaxAge: 28_800_000, expires: new Date(Date.now() + 28_800_000) }, userId: 'encrypted-user', createdAt: Date.now(), refreshToken: 'sensitive-refresh-token', oidcVerifier: 'sensitive-pkce-verifier' } as SessionData);
  it('persists only encrypted payload and restores it with a new store/keyring instance', async () => {
    const store = await createGatewaySessionStore(db, createSessionCrypto(keys));
    await set(store, 'one', data());
    const row = await db.collection<GatewaySessionDocument>('gw_sessions').findOne({ _id: 'one' });
    expect(row?.session).toMatch(/^gw-session:v1:first:/);
    expect(JSON.stringify(row)).not.toMatch(/sensitive-refresh-token|sensitive-pkce-verifier|encrypted-user/);
    const restarted = await createGatewaySessionStore(db, createSessionCrypto(keys));
    expect(await get(restarted, 'one')).toMatchObject({ userId: 'encrypted-user', refreshToken: 'sensitive-refresh-token' });
  });
  it('old key remains readable during rotation; removed/wrong keys never restore a session', async () => {
    const old = await createGatewaySessionStore(db, createSessionCrypto(keys));
    await set(old, 'old', data());
    const rotated = await createGatewaySessionStore(db, createSessionCrypto({ activeKid: 'second', keys: { first, second } }));
    expect(await get(rotated, 'old')).toMatchObject({ userId: 'encrypted-user' });
    await set(rotated, 'new', data());
    expect((await db.collection<GatewaySessionDocument>('gw_sessions').findOne({ _id: 'new' }))?.session).toMatch(/^gw-session:v1:second:/);
    const removed = await createGatewaySessionStore(db, createSessionCrypto({ activeKid: 'second', keys: { second } }));
    await expect(get(removed, 'old')).resolves.toBeNull();
  });
  it('refuses legacy plaintext without modifying it and prevents ciphertext substitution between session ids', async () => {
    const store = await createGatewaySessionStore(db, createSessionCrypto(keys));
    const legacy = data();
    await db.collection<GatewaySessionDocument>('gw_sessions').insertOne({ _id: 'legacy', session: legacy, expires: new Date(Date.now() + 10000) });
    expect(await get(store, 'legacy')).toBeNull();
    expect((await db.collection<GatewaySessionDocument>('gw_sessions').findOne({ _id: 'legacy' }))?.session).toEqual(legacy);
    await set(store, 'one', data());
    const row = await db.collection<GatewaySessionDocument>('gw_sessions').findOne({ _id: 'one' });
    await db.collection<GatewaySessionDocument>('gw_sessions').insertOne({ ...row!, _id: 'copied' });
    await expect(get(store, 'copied')).resolves.toBeNull();
  });
  it('expires a seven-day session immediately and touch does not resurrect a deleted row', async () => {
    const store = await createGatewaySessionStore(db, createSessionCrypto(keys));
    const expired = data(); expired.createdAt = Date.now() - 8 * 86400_000;
    await set(store, 'expired', expired); expect(await get(store, 'expired')).toBeNull();
    await set(store, 'live', data());
    await new Promise<void>((resolve, reject) => store.destroy('live', err => err ? reject(err) : resolve()));
    await new Promise<void>((resolve, reject) => store.touch('live', data(), err => err ? reject(err) : resolve()));
    expect(await db.collection('gw_sessions').countDocuments({ _id: 'live' } as never)).toBe(0);
  });
  it('offline CLI dry-run is read-only; authorized test-only apply migrates payload/index and compatible rollback remains readable', async () => {
    const payload = data(), expires = new Date(Date.now() + 60_000);
    await db.collection<GatewaySessionDocument>('gw_sessions').insertOne({ _id: 'legacy-cli', session: payload, expires });
    const joins = db.collection('gw_kc_sessions');
    await joins.dropIndex('createdAt_1').catch((error: { code?: number }) => { if (![26, 27].includes(error.code ?? 0)) throw error; });
    await joins.createIndex({ createdAt: 1 }, { expireAfterSeconds: 28800 });
    const run = (args: string[] = [], keyring = keys) => JSON.parse(execFileSync(process.execPath, [resolve(__dirname, '../../../scripts/migrate-gateway-sessions.mjs'), ...args], {
      encoding: 'utf8', env: { ...process.env, GATEWAY_SESSION_MIGRATION_URI: process.env.MONGO_URI!, GATEWAY_SESSION_MIGRATION_DB: process.env.MONGO_DB!, GATEWAY_SESSION_KEYRING_JSON: JSON.stringify(keyring) },
    }));
    const dry = run();
    expect(dry).toMatchObject({ plaintext: 1, written: 0, logoutIndex: { currentSeconds: 28800, targetSeconds: 691200, written: false } });
    expect(JSON.stringify(dry)).not.toContain('sensitive-refresh-token');
    expect((await db.collection<GatewaySessionDocument>('gw_sessions').findOne({ _id: 'legacy-cli' }))?.session).toEqual(payload);
    await expect(ensureGatewayLogoutIndexes(db)).rejects.toThrow('offline migration');
    expect(run(['--apply'])).toMatchObject({ written: 1, invalid: 0, conflicts: 0, logoutIndex: { written: true } });
    await ensureGatewayLogoutIndexes(db);
    expect(run(['--apply'])).toMatchObject({ written: 0, logoutIndex: { action: 'none', written: false } });
    const rotatedKeys = { activeKid: 'second', keys: { first, second } };
    expect(run(['--rotate'], rotatedKeys)).toMatchObject({ planned: 1, written: 0 });
    expect(run(['--apply', '--rotate'], rotatedKeys)).toMatchObject({ written: 1 });
    const compatibleRollback = await createGatewaySessionStore(db, createSessionCrypto({ activeKid: 'first', keys: { first, second } }));
    expect(await get(compatibleRollback, 'legacy-cli')).toMatchObject({ refreshToken: 'sensitive-refresh-token' });
    expect((await db.collection<GatewaySessionDocument>('gw_sessions').findOne({ _id: 'legacy-cli' }))?.expires).toEqual(expires);
  });
});
