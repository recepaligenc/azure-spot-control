import type { Collection } from 'mongodb';
import type { SessionData } from 'express-session';
import { createSessionCrypto } from './session-crypto';
import { GatewaySessionStore, type GatewaySessionDocument, ensureGatewayLogoutIndexes, GATEWAY_LOGOUT_RETENTION_SECONDS } from './session-store';
import type { Db } from 'mongodb';

function fixture() {
  const rows = new Map<string, GatewaySessionDocument>();
  const collection = {
    createIndex: jest.fn(async () => 'expires_1'),
    findOne: jest.fn(async (q: { _id: string; expires?: { $gt: Date } }) => {
      const row = rows.get(q._id);
      return row && (!q.expires || row.expires > q.expires.$gt) ? structuredClone(row) : null;
    }),
    updateOne: jest.fn(async (q: { _id: string; expires?: { $gt: Date } }, u: { $set: Partial<GatewaySessionDocument> }, opts?: { upsert?: boolean }) => {
      const row = rows.get(q._id);
      if ((!row && !opts?.upsert) || (row && q.expires && row.expires <= q.expires.$gt)) return { matchedCount: 0 };
      rows.set(q._id, { ...row, ...u.$set, _id: q._id } as GatewaySessionDocument);
      return { matchedCount: 1 };
    }),
    deleteOne: jest.fn(async (q: { _id: string }) => { rows.delete(q._id); }),
  };
  const crypto = createSessionCrypto({ activeKid: 'test', keys: { test: Buffer.alloc(32, 3).toString('base64') } });
  const store = new GatewaySessionStore(collection as unknown as Collection<GatewaySessionDocument>, crypto);
  const data = { cookie: { expires: new Date(Date.now() + 28_800_000) }, userId: 'u1', createdAt: Date.now(), refreshToken: 'private-refresh', oidcVerifier: 'private-verifier' } as SessionData;
  return { rows, collection, crypto, store, data };
}
const set = (store: GatewaySessionStore, id: string, data: SessionData) => new Promise<void>((resolve, reject) => store.set(id, data, e => e ? reject(e) : resolve()));
const get = (store: GatewaySessionStore, id: string) => new Promise<SessionData | null | undefined>((resolve, reject) => store.get(id, (e, value) => e ? reject(e) : resolve(value)));
describe('strict encrypted gateway session store', () => {
  it('keeps all token/verifier fields encrypted and reads them on restart', async () => {
    const h = fixture();
    await set(h.store, 'one', h.data);
    const raw = JSON.stringify(h.rows.get('one'));
    expect(raw).not.toContain('private-refresh'); expect(raw).not.toContain('private-verifier');
    expect(await get(new GatewaySessionStore(h.collection as unknown as Collection<GatewaySessionDocument>, h.crypto), 'one')).toMatchObject({ userId: 'u1', refreshToken: 'private-refresh' });
  });
  it('refuses legacy object rows instead of silently retaining a plaintext path', async () => {
    const h = fixture();
    h.rows.set('one', { _id: 'one', session: h.data, expires: new Date(Date.now() + 10000) });
    await expect(get(h.store, 'one')).resolves.toBeNull();
    expect(h.rows.get('one')!.session).toEqual(h.data);
  });
  it('rejects copying an encrypted payload to another session id', async () => {
    const h = fixture(); await set(h.store, 'one', h.data);
    h.rows.set('two', { ...h.rows.get('one')!, _id: 'two' });
    await expect(get(h.store, 'two')).resolves.toBeNull();
  });
  it('bounds rolling expiry to the absolute lifetime and touch cannot resurrect a logout', async () => {
    const h = fixture(); h.data.createdAt = Date.now() - 7 * 86400_000 + 10000;
    await set(h.store, 'one', h.data);
    expect(h.rows.get('one')!.expires.getTime()).toBe(h.data.createdAt + 7 * 86400_000);
    await new Promise<void>((resolve, reject) => h.store.destroy('one', e => e ? reject(e) : resolve()));
    await new Promise<void>((resolve, reject) => h.store.touch('one', h.data, e => e ? reject(e) : resolve()));
    expect(await get(h.store, 'one')).toBeNull();
  });
  it('propagates persistence errors to logout callers', async () => {
    const h = fixture(); h.collection.deleteOne.mockRejectedValueOnce(new Error('store unavailable'));
    await expect(new Promise<void>((resolve, reject) => h.store.destroy('one', e => e ? reject(e) : resolve()))).rejects.toThrow('store unavailable');
  });
});

describe('logout join retention at startup', () => {
  it('refuses an existing eight-hour index without attempting a live index mutation', async () => {
    const col = { listIndexes: () => ({ toArray: async () => [{ key: { createdAt: 1 }, expireAfterSeconds: 28800 }] }), createIndex: jest.fn() };
    await expect(ensureGatewayLogoutIndexes({ collection: () => col } as unknown as Db)).rejects.toThrow('offline migration');
    expect(col.createIndex).not.toHaveBeenCalled();
  });
  it('creates an eight-day join index on a fresh database', async () => {
    const col = { listIndexes: () => ({ toArray: async () => { throw { code: 26 }; } }), createIndex: jest.fn(async () => 'index') };
    await ensureGatewayLogoutIndexes({ collection: () => col } as unknown as Db);
    expect(col.createIndex).toHaveBeenCalledWith({ createdAt: 1 }, { expireAfterSeconds: GATEWAY_LOGOUT_RETENTION_SECONDS });
  });
});
