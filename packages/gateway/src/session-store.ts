import { Store, type SessionData } from 'express-session';
import type { Collection, Db, Document } from 'mongodb';
import type { CryptoAdapter } from 'connect-mongo';
import type { GatewayWork } from './shutdown';
import { isSessionCiphertext } from './session-crypto';

export interface GatewaySessionDocument extends Document { _id: string; session: unknown; expires: Date }
type Callback = (err?: unknown) => void;
const MAX_IDLE_MS = 8 * 60 * 60 * 1000;
const MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** A seven-day session plus a day for logout delivery/retry. Never expire its join at the idle horizon. */
export const GATEWAY_LOGOUT_RETENTION_SECONDS = 8 * 24 * 60 * 60;

export async function ensureGatewayLogoutIndexes(db: Db): Promise<void> {
  const rows = db.collection('gw_kc_sessions');
  const indexes = await rows.listIndexes().toArray().catch((err: { code?: number }) => {
    if (err.code === 26) return []; // new database, collection not created yet
    throw err;
  });
  const expiry = indexes.find(index => Object.keys(index.key).length === 1 && index.key.createdAt === 1);
  if (expiry && expiry.expireAfterSeconds !== GATEWAY_LOGOUT_RETENTION_SECONDS) {
    throw new Error('gateway logout index retention requires offline migration: run scripts/migrate-gateway-sessions.mjs dry-run, then authorize its explicit --apply before starting this gateway');
  }
  await rows.createIndex({ kcSid: 1 });
  await rows.createIndex({ iss: 1, sub: 1 });
  await rows.createIndex({ createdAt: 1 }, { expireAfterSeconds: GATEWAY_LOGOUT_RETENTION_SECONDS });
}

/** These helpers are shared with the offline migration. Bind ciphertext to the stored session id. */
export function serializeGatewaySession(sessionId: string, session: SessionData): string {
  return JSON.stringify({ v: 1, sessionId, session });
}
export function deserializeGatewaySession(sessionId: string, raw: string): SessionData {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object') throw new Error('invalid gateway session payload');
  const body = value as { v?: unknown; sessionId?: unknown; session?: SessionData };
  if (body.v !== 1 || body.sessionId !== sessionId || !body.session || typeof body.session !== 'object' || !body.session.cookie) throw new Error('invalid gateway session payload');
  return body.session;
}

/** A narrow Mongo store using the library's crypto adapter, with strict encrypted reads. connect-mongo's
 * default decrypt skips legacy OBJECT rows, silently leaving a plaintext read path; this store refuses them. */
export class GatewaySessionStore extends Store {
  constructor(private readonly rows: Collection<GatewaySessionDocument>, private readonly crypto: CryptoAdapter, private readonly work?: GatewayWork) { super(); }
  async ensureIndexes(): Promise<void> { await this.rows.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }); }
  private expires(session: SessionData): Date {
    const now = Date.now();
    const cookieExpiry = session.cookie.expires ? new Date(session.cookie.expires).getTime() : now + MAX_IDLE_MS;
    const absolute = session.createdAt === undefined ? Infinity : session.createdAt + MAX_LIFETIME_MS;
    if (!Number.isFinite(cookieExpiry) || (session.createdAt !== undefined && !Number.isFinite(absolute))) throw new Error('invalid gateway session expiry');
    return new Date(Math.min(cookieExpiry, now + MAX_IDLE_MS, absolute));
  }
  /** Include callback dispatch: express-session may synchronously start the next async handler there. */
  private perform<T>(operation: () => Promise<T>, callback: (error: unknown, value?: T) => void): void {
    const perform = async () => {
      let value: T;
      try { value = await operation(); }
      catch (error) { callback(error); return; }
      callback(null, value);
    };
    void (this.work ? this.work.run(perform) : perform());
  }
  override get(sid: string, callback: (err: unknown, session?: SessionData | null) => void): void {
    this.perform(async () => {
      const row = await this.rows.findOne({ _id: sid, expires: { $gt: new Date() } });
      if (!row) return null;
      // Legacy rows are never restored. Treat their cookie as logged out so /session/login
      // can issue a new encrypted session; leave the old record intact for offline migration.
      if (!isSessionCiphertext(row.session)) return null;
      try { return deserializeGatewaySession(sid, await this.crypto.decrypt(row.session)); }
      catch {
        // Unreadable sessions never authenticate. Re-login must remain possible after key loss or corruption;
        // do not expose ciphertext, tokens, ids or crypto diagnostics. Database failures still propagate.
        console.warn(JSON.stringify({ at: 'gw.session', code: 'encrypted_session_refused' }));
        return null;
      }
    }, callback);
  }
  override set(sid: string, session: SessionData, callback: Callback = () => undefined): void {
    this.perform(async () => {
      const expires = this.expires(session);
      const encrypted = await this.crypto.encrypt(serializeGatewaySession(sid, session));
      await this.rows.updateOne({ _id: sid }, { $set: { session: encrypted, expires } }, { upsert: true });
    }, err => callback(err));
  }
  override touch(sid: string, session: SessionData, callback: Callback = () => undefined): void {
    this.perform(async () => {
      // touch cannot resurrect a session destroyed by logout.
      await this.rows.updateOne({ _id: sid, expires: { $gt: new Date() } }, { $set: { expires: this.expires(session) } });
    }, err => callback(err));
  }
  override destroy(sid: string, callback: Callback = () => undefined): void {
    this.perform(async () => { await this.rows.deleteOne({ _id: sid }); }, err => callback(err));
  }
}

export async function createGatewaySessionStore(db: Db, crypto: CryptoAdapter, work?: GatewayWork): Promise<GatewaySessionStore> {
  const store = new GatewaySessionStore(db.collection<GatewaySessionDocument>('gw_sessions'), crypto, work);
  await store.ensureIndexes();
  return store;
}
