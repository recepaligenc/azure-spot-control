import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import MongoStore from 'connect-mongo';
// VALUE import stays RELATIVE (repo convention — see secrets/vault-secrets.ts).
import { mongoAuthOptions } from '../../../vault-boot/src/index';

/** Owns the legacy cookie-session connection separately from MongoService's platform client.
 * Application shutdown runs after HTTP disposal. Await the store's real client close so an
 * app.close() also releases its driver sockets, including apps that served no requests.
 */
@Injectable()
export class ApiSessionStore implements OnModuleInit, OnApplicationShutdown {
  private store?: MongoStore;
  private initialized?: Promise<void>;
  private initializationFailed = false;
  private closing?: Promise<void>;
  private stopped = false;

  getStore(): MongoStore {
    if (this.stopped) throw new Error('API session store is shutting down');
    if (this.store) return this.store;
    this.store = MongoStore.create({
      mongoUrl: process.env.MONGO_URI as string,
      // SEC-P1-006: the same database login as MongoService, as driver options (never in the URI).
      mongoOptions: mongoAuthOptions(),
      dbName: process.env.MONGO_DB ?? 'spotctl',
      collectionName: 'sessions',
      // Cookie expiry remains authoritative; this is only the existing fallback TTL.
      ttl: 7 * 24 * 60 * 60,
    });
    // Observe the background TTL-index initialization immediately. The init hook reports
    // failure, and disposal waits for it so closing Mongo cannot strand that background task.
    this.initialized = this.store.collectionP.then(() => undefined, () => { this.initializationFailed = true; });
    return this.store;
  }

  async onModuleInit(): Promise<void> {
    await this.initialized;
    if (this.initializationFailed) {
      // Nest can reject init before app.close reaches shutdown hooks; clean our own client here.
      try { await this.onApplicationShutdown(); }
      catch { throw new Error('API session store initialization and shutdown failed'); }
      throw new Error('API session store initialization failed');
    }
  }

  onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    this.closing ??= Promise.resolve().then(async () => {
      await this.initialized;
      await this.store?.close();
    });
    return this.closing;
  }
}
