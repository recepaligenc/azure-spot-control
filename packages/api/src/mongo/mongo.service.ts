import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { MongoClient, type ClientSession, type Collection, type Db, type Document, type TransactionOptions } from 'mongodb';
import { apiMongoAuth } from './api-login';

/** The `vm_claims` indexes of the ownership protocol (design §13.6.3); kept test: `ownership-indexes.spec.ts`, AC13. */
export const VM_CLAIMS_INDEX_NAMES = {
  opTargetMirror: 'vm_claims_org_op_target_mirror',
  receiptsMirror: 'vm_claims_org_receipts_mirror',
  settlementScan: 'vm_claims_org_state_cursor',
} as const;

/**
 * The MongoDB connection (multi-tenant store). Production AND tests run a REPLICA SET (design §4b/§9 — required
 * for multi-document transactions). The URI + db name come from env; the connection is established at boot and
 * shared. Tenant collections are reached ONLY via OrgStore (never `db.collection()` on a tenant namespace in
 * app code) — this service just owns the `Db` handle.
 */
@Injectable()
export class MongoService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(MongoService.name);
  private client?: MongoClient;
  private database?: Db;
  private closing?: Promise<void>;

  async onModuleInit(): Promise<void> {
    const uri = process.env.MONGO_URI;
    if (!uri) {
      // Mongo is the platform database now (users + auth + tenant data). In production a missing URI must FAIL
      // BOOT loudly (codex) — silently starting with broken auth is worse than not starting. Non-prod warns
      // (so a unit-level boot without Mongo is still possible; auth/tenant routes will error clearly at runtime).
      if (process.env.NODE_ENV === 'production') {
        throw new Error('MONGO_URI is required — MongoDB is the platform database (users/auth/tenant data)');
      }
      this.logger.warn('MONGO_URI not set — Mongo unconnected; auth + tenant routes will be unavailable until set');
      return;
    }
    // SEC-P1-006: the login travels as driver options (password from Vault), never in the URI.
    if (process.env.VAULT_ADDR && !process.env.MONGO_PASSWORD) {
      this.logger.warn('Vault is configured but gave no database password (MONGO_PASSWORD) — connecting without a login');
    }
    this.client = new MongoClient(uri, apiMongoAuth());
    await this.client.connect();
    this.database = this.client.db(process.env.MONGO_DB ?? 'idlezero');
    await this.reconcileRegistryIndexes();
    this.logger.log(`Mongo connected (db=${this.database.databaseName})`);
  }

  /**
   * Reconcile the GLOBAL-registry indexes at connect (codex MAJOR-1): a UNIQUE `(userId, orgId)` so a user has
   * at most one membership per org (makes role re-resolution deterministic), and a UNIQUE closure edge so the
   * org tree can't get duplicate/contradictory rows. Idempotent (createIndex is a no-op if present). Per-org
   * tenant-collection indexes are reconciled separately as each collection is provisioned.
   */
  async reconcileRegistryIndexes(): Promise<void> {
    const db = this.database!;
    await db.collection('memberships').createIndex({ userId: 1, orgId: 1 }, { unique: true });
    await db.collection('memberships').createIndex({ orgId: 1 });
    await db.collection('express_guest_sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db.collection('billing_admission_roots').createIndex({ 'cancel.subscriptionId': 1 });
    await db.collection('billing_admission_roots').createIndex({ 'pending.orgId': 1 });
    await db.collection('org_closure').createIndex({ ancestorId: 1, descendantId: 1 }, { unique: true });
    await db.collection('org_closure').createIndex({ descendantId: 1 });
    await db.collection('users').createIndex({ username: 1 }, { unique: true }); // platform users (Postgres→Mongo cut-over)
    // W3 SSO (AUTH-ARCHITECTURE §4.3): the Entra-identity link is UNIQUE on (tid, oid) — the ONLY join key (T5:
    // never an email auto-link). The unique index makes a duplicate/hijacked link impossible even under a race.
    await db.collection('oidc_identities').createIndex({ tid: 1, oid: 1 }, { unique: true });
    // M13 personal SSH keys (owner GATE-B 2026-07-10): dedupe by fingerprint per owner — the unique index makes
    // a duplicate impossible even under a concurrent double-POST (codex: findOne+insert is racy without it).
    await db.collection('user_ssh_keys').createIndex({ scope: 1, ownerId: 1, fingerprint: 1 }, { unique: true });
    // W2 possession challenges (design 2026-07-19 rev 6): TTL cleanup + the delete-cascade's lookup key.
    // challengeId is the _id (unique by construction); slots use the fully-qualified subject as _id.
    await db.collection('ssh_verify_challenges').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db.collection('ssh_verify_challenges').createIndex({ scope: 1, orgId: 1, keyId: 1 });
    // Ownership operations (design §13.6.3, AC13): a release retry that names the mirror row finds its registry document
    // by `op.target.mirrorId` (operation running) or `receipts.mirrorId` (operation finished), always within ONE
    // organization — hence `orgId` first. Created here, before any transaction uses them (§13.5).
    await db.collection('vm_claims').createIndex({ orgId: 1, 'op.target.mirrorId': 1 }, { name: VM_CLAIMS_INDEX_NAMES.opTargetMirror });
    await db.collection('vm_claims').createIndex({ orgId: 1, 'receipts.mirrorId': 1 }, { name: VM_CLAIMS_INDEX_NAMES.receiptsMirror });
    await db.collection('vm_claims').createIndex({ orgId: 1, state: 1, _id: 1 }, { name: VM_CLAIMS_INDEX_NAMES.settlementScan });
    await db.collection('vm_claim_receipts').createIndex({ orgId: 1, azureId: 1 }, { unique: true });
    await db.collection('vm_claim_receipts').createIndex({ orgId: 1, 'receipts.opId': 1 });
  }

  /**
   * Closes the platform client in `onApplicationShutdown`, NOT `onModuleDestroy`. `app.close()` runs every
   * onModuleDestroy hook → beforeApplicationShutdown → dispose (the HTTP server closes and waits for in-flight
   * requests) → onApplicationShutdown (@nestjs/core nest-application-context.js:126-131, nest-application.js:48-51).
   * Nest does not order destroy hooks by who uses what, so a close in onModuleDestroy can land before the HTTP server
   * has drained and before another module's destroy hook that still writes (e.g. mt-reconcile awaiting its in-flight
   * pass). This hook runs after all of them, so in-flight HTTP requests and the background passes finish against an
   * open client. Every background worker that clears a timer in onModuleDestroy now also stops admitting passes and
   * awaits the one already running (MtReconcileService via its own `currentRun`; the other twelve through
   * `common/in-flight`), so none of those thirteen can still be running a pass when this close runs; `main.ts`'s
   * process-wide budget bounds how long that wait may take. Not covered: a pass still running when that budget forces
   * the exit, and a worker added later that forgets the drain (`worker-shutdown-drain.spec.ts` pins the twelve;
   * nothing enumerates future workers). Outside this list by design: AzureInteractiveConnectService drains its own
   * queue in its destroy hook, VaultClient's renew timer never touches Mongo, and MtCostService's boot price warm-up
   * is a one-shot read of the public price list.
   * Idempotent: every call
   * returns the one close promise, so a repeat call neither throws nor closes twice (same pattern as ApiSessionStore).
   */
  onApplicationShutdown(): Promise<void> {
    this.closing ??= (async () => {
      await this.client?.close();
    })();
    return this.closing;
  }

  /** Whether the multi-tenant Mongo store is available (MONGO_URI set + connected). Lets the single-tenant
   *  Postgres path degrade gracefully when Mongo is off (coexistence, §9.1) instead of breaking login/boot. */
  isConnected(): boolean {
    return !!this.database;
  }

  /**
   * As whom this process is logged in, and the login generation db-init recorded in the installation mark. Read by
   * `NewNamesGuard`; `login` is null on a server or a connection without exactly one login.
   */
  async loginEvidence(): Promise<{ login: string | null; loginGeneration: unknown }> {
    const status = await this.db.command({ connectionStatus: 1 }, { timeoutMS: 5_000 });
    const users: unknown = status.authInfo?.authenticatedUsers;
    const only: unknown = Array.isArray(users) && users.length === 1 ? users[0]?.user : null;
    const mark = await this.db.collection<{ _id: string; loginGeneration?: unknown }>('installation')
      .findOne({ _id: 'installation' }, { maxTimeMS: 5_000 });
    return { login: typeof only === 'string' ? only : null, loginGeneration: mark?.loginGeneration ?? null };
  }

  private get db(): Db {
    if (!this.database) throw new Error('Mongo is not connected (set MONGO_URI) — tenant store unavailable');
    return this.database;
  }

  /**
   * A GLOBAL-REGISTRY collection (orgs · org_closure · memberships · users · platform_operators). REFUSES any
   * tenant namespace (`o_*`) — so registry/app code physically cannot reach another org's tenant data through
   * this path (codex BLOCKER-1: the structural wrap). Tenant data is reachable ONLY via OrgStore.
   */
  registryCollection<T extends Document = Document>(name: string): Collection<T> {
    if (name.startsWith('o_')) {
      throw new Error(`registry path may not access a tenant (o_*) namespace — use OrgStore`);
    }
    return this.db.collection<T>(name);
  }

  /**
   * The RAW tenant-capable Db. Consumers are the stores that BUILD `o_<orgId>_*` names: `OrgStore` plus the two
   * parallel ones the X0b audit surfaced — `mt-activator/wake-store.ts` and `mt-events/event-store.ts`. (The earlier
   * "OrgStore ONLY / no other consumer" wording was inaccurate — codex G1-R2-5.) A kept gate in
   * `org/shared-collection-contracts.spec.ts` fails the build on any OTHER caller.
   */
  tenantDbForOrgStore(): Db {
    return this.db;
  }

  /** Run `fn` inside a multi-document transaction (replica set required, design §4b). Atomic org create, etc. */
  async withTransaction<T>(fn: (session: ClientSession) => Promise<T>, options?: TransactionOptions & { timeoutMS?: number }): Promise<T> {
    if (!this.client) throw new Error('Mongo is not connected — transaction unavailable');
    const session = this.client.startSession();
    try {
      let result!: T;
      await session.withTransaction(async () => {
        result = await fn(session);
      }, options);
      return result;
    } finally {
      await session.endSession();
    }
  }
}
