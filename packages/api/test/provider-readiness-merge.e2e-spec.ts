import { localTestMongoPort } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService, type OrgContext } from '../src/org/org.service';
import { MongoAccountsRepo, type AccountDoc } from '../src/org/repos/accounts.repo';
import type { ExpressProviderResultV1 } from '../../contracts/src/m7-express-connect';
import { providerNeedsAction } from '../../contracts/src/express-provider-readiness';

/**
 * GRANT-1 build review R18A2-B1 against a REAL replica set: two account re-checks of one account, in one credential
 * generation, merge their provider readings into what is STORED — never into their own stale snapshot — so the one
 * that finishes last cannot erase the other's newer evidence. Mongo's own write serialisation is what the revision
 * guard relies on, so it is exercised here rather than mocked.
 */
function isIsolatedTestDatabase(env: NodeJS.ProcessEnv): boolean {
  try {
    const uri = new URL(env.MONGO_URI ?? '');
    if (env.NODE_ENV !== 'test' || uri.protocol !== 'mongodb:' || uri.username || uri.password ||
        !['localhost', '127.0.0.1'].includes(uri.hostname)) return false;
    return (uri.port === localTestMongoPort(env) && /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(env.MONGO_DB ?? '')) ||
      (env.CI === 'true' && uri.port === '27017' && /^idlezero_test_w\d+$/.test(env.MONGO_DB ?? ''));
  } catch { return false; }
}

const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';
const reading = (over: Partial<ExpressProviderResultV1>): ExpressProviderResultV1 => ({ namespace: 'Microsoft.Network', subscriptionId: SUB,
  observedState: 'Registered', outcome: 'registered', dispatch: 'none', observedAt: '2026-10-08T12:00:00.000Z', observedBy: 'app',
  asOf: '2026-10-08T12:00:00.000Z', ...over });

describe('provider readiness merges into what is stored, under concurrency (R18A2-B1)', () => {
  let mongo: MongoService;
  let store: OrgStore;
  let ctx: OrgContext;

  beforeAll(async () => {
    if (!isIsolatedTestDatabase(process.env)) {
      throw new Error('This suite drops its database: run it through scripts/e2e.sh (isolated Mongo) or the explicit CI worker database');
    }
    mongo = new MongoService();
    await mongo.onModuleInit();
    if (!mongo.isConnected()) throw new Error('A real Mongo replica set is required');
  }, 60_000);

  beforeEach(async () => {
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo);
    const org = await new OrgService(mongo).createOrg({ name: 'readiness test' }, 'readiness-admin');
    ctx = { orgId: org._id, userId: 'readiness-admin', role: 'org-admin', subtreeIds: [org._id] };
    await store.for(ctx.orgId).collection<AccountDoc>('accounts').insertOne({ _id: 'acc', orgId: ctx.orgId, name: 'Express', source: 'express-app',
      connectRoute: 'express', subscriptionId: SUB, scopeRg: 'rg', isDefault: false, credentialGeneration: 4, spOrgNonce: 'naaaaaaaaaaaaaaaaaaaaaaaa',
      createdAt: new Date() } as AccountDoc);
  });

  afterAll(async () => {
    if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  const stored = async () => (await store.for(ctx.orgId).collection<AccountDoc>('accounts').findOne({ _id: 'acc' } as never))!;

  it('the re-check that finishes LAST does not erase the newer evidence the other one stored first', async () => {
    // A reads the stored readiness, then pauses; B merges a NEWER reading and stores it; then A writes.
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let reachedGate!: () => void; const atGate = new Promise<void>((r) => { reachedGate = r; });
    let reads = 0;
    class PausingRepo extends MongoAccountsRepo {
      protected override async readProviderReadiness(c: OrgContext, id: string, g: number | null) {
        const read = await super.readProviderReadiness(c, id, g);
        if (++reads === 1) { reachedGate(); await gate; }
        return read;
      }
    }
    const a = new PausingRepo(store); const b = new MongoAccountsRepo(store);
    const older = reading({ observedState: 'Registered', outcome: 'registered', observedAt: '2026-10-08T12:00:00.000Z', asOf: '2026-10-08T12:00:00.000Z' });
    const newer = reading({ observedState: 'NotRegistered', outcome: 'not-registered', observedAt: '2026-10-08T12:00:05.000Z', asOf: '2026-10-08T12:00:05.000Z' });
    const first = a.mergeProviderReadiness(ctx, 'acc', 4, [older]);
    await atGate;
    await expect(b.mergeProviderReadiness(ctx, 'acc', 4, [newer])).resolves.toMatchObject({ 'Microsoft.Network': { outcome: 'not-registered' } });
    release();
    await first;
    const row = await stored();
    // Both readings were merged; the newer one is the current state, and the account still asks for action.
    expect(row.providerReadiness!['Microsoft.Network']).toMatchObject({ outcome: 'not-registered', observedState: 'NotRegistered',
      observedAt: '2026-10-08T12:00:05.000Z', progressAt: '2026-10-08T12:00:00.000Z' });
    expect(providerNeedsAction(row.providerReadiness!['Microsoft.Network'])).toBe(true);
    expect(row.providerReadinessRev).toBe(2);
    expect(reads).toBeGreaterThanOrEqual(2); // A really re-read after B's write
  });

  it('a merge for an older credential generation writes nothing', async () => {
    await expect(new MongoAccountsRepo(store).mergeProviderReadiness(ctx, 'acc', 3, [reading({})])).resolves.toBeNull();
    expect((await stored()).providerReadiness).toBeUndefined();
  });

  it('merges are order-independent at the store: the same readings in either order leave the same readiness', async () => {
    const repo = new MongoAccountsRepo(store);
    const x = reading({ outcome: 'refused-forbidden', observedState: 'unreadable', dispatch: 'sent', observedAt: '2026-10-08T12:00:01.000Z', asOf: '2026-10-08T12:00:01.000Z' });
    const y = reading({ outcome: 'registering', observedState: 'Registering', observedAt: '2026-10-08T12:00:02.000Z', asOf: '2026-10-08T12:00:02.000Z' });
    await repo.mergeProviderReadiness(ctx, 'acc', 4, [x]); await repo.mergeProviderReadiness(ctx, 'acc', 4, [y]);
    const forward = (await stored()).providerReadiness;
    await store.for(ctx.orgId).collection<AccountDoc>('accounts').updateOne({ _id: 'acc' } as never, { $unset: { providerReadiness: '', providerReadinessRev: '' } });
    await repo.mergeProviderReadiness(ctx, 'acc', 4, [y]); await repo.mergeProviderReadiness(ctx, 'acc', 4, [x]);
    expect((await stored()).providerReadiness).toEqual(forward);
  });
});
