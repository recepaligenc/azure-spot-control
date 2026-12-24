import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';

/** The registry collection holding encrypted Microsoft connections between server restarts. */
export const INTERACTIVE_CONNECTION_COLLECTION = 'azure_interactive_connections';
/** Every mirror operation has a deadline, so a stuck store can delay but never hang a request or shutdown. */
const STORE_TIMEOUT_MS = 5_000;

/**
 * One Microsoft connection at rest. Tokens are CIPHERTEXT only (CryptoService), and the row lives no longer than
 * the connection's own 8-hour retention: a TTL index on `retainUntil` deletes it even if nothing else does.
 */
export interface StoredInteractiveConnection extends Document {
  _id: string;
  orgId: string;
  userId: string;
  /** The raw application session binding (`api:<sid>` or `gateway:<binding>`) the connection belongs to. */
  session: string;
  metricAttemptId: string;
  tenantId: string;
  oid: string;
  tokenEnc: string | null;
  refreshEnc: string | null;
  expiresAt: Date;
  retainUntil: Date;
  credentialVersion: number;
  name?: string;
  scope?: { subscriptionId: string; resourceGroup?: string };
  subscriptions: Array<{ id: string; name: string }>;
  tenants: Array<{ id: string; name: string }>;
  discovery?: { subscriptions: 'ok' | 'failed'; tenants: 'ok' | 'failed' };
  enrolled: string[];
  directoryHistorySaved?: boolean;
  savedAt: Date;
}

/**
 * KEEP=STORE-ENCRYPTED (owner, 2026-10-04) — Microsoft connections survive an API restart.
 *
 * Before this the connections lived only in process memory, and the API container restarted nine times between
 * 1 and 4 October 2026: every restart silently forgot every connection, so the next step asked the person to sign
 * in to Microsoft again. The in-memory map stays the working set (its object-identity fences are unchanged); this
 * store is its encrypted mirror, written after each change and read once at start.
 *
 * Scope of the boundary: rows are found only by the in-process map after hydration, which keys every lookup on
 * (user, org, session); nothing here answers a lookup by connection id alone.
 */
@Injectable()
export class AzureInteractiveConnectionStore {
  private readonly log = new Logger(AzureInteractiveConnectionStore.name);
  private indexed = false;

  constructor(@Optional() private readonly mongo?: MongoService) {}

  get available(): boolean { return !!this.mongo?.isConnected(); }

  private async coll() {
    if (!this.mongo) throw new Error('interactive connection storage is unavailable');
    const coll = this.mongo.registryCollection<StoredInteractiveConnection>(INTERACTIVE_CONNECTION_COLLECTION);
    if (!this.indexed) {
      await coll.createIndex({ retainUntil: 1 }, { expireAfterSeconds: 0, timeoutMS: STORE_TIMEOUT_MS });
      await coll.createIndex({ session: 1 }, { timeoutMS: STORE_TIMEOUT_MS });
      this.indexed = true;
    }
    return coll;
  }

  async save(row: StoredInteractiveConnection): Promise<void> {
    await (await this.coll()).replaceOne({ _id: row._id } as never, row, { upsert: true, timeoutMS: STORE_TIMEOUT_MS });
  }

  async remove(ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    await (await this.coll()).deleteMany({ _id: { $in: [...ids] } } as never, { timeoutMS: STORE_TIMEOUT_MS });
  }

  async removeSession(session: string): Promise<void> {
    await (await this.coll()).deleteMany({ session } as never, { timeoutMS: STORE_TIMEOUT_MS });
  }

  /** Rows still inside their retention, NEWEST first, so a capacity cut drops the oldest (review N7). */
  async loadLive(now = new Date(), limit = 2000): Promise<StoredInteractiveConnection[]> {
    try {
      return await (await this.coll()).find({ retainUntil: { $gt: now } } as never, { timeoutMS: STORE_TIMEOUT_MS }).sort({ savedAt: -1 }).limit(limit).toArray();
    } catch {
      this.log.warn('azure_interactive_connection_load_failed');
      return [];
    }
  }
}
