import { localTestMongoPort } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { MongoAccountsRepo, type AccountDoc } from '../src/org/repos/accounts.repo';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { MtAuditService } from '../src/org/mt-audit/mt-audit.service';
import { MtSaasFeedService } from '../src/org/mt-saas-feed/mt-saas-feed.module';
import { MtAccountsService } from '../src/org/mt-accounts/mt-accounts.service';

/** No provider transport is used. Claims, probe markers, CAS, transactions and audit rows use real Mongo. */
function safeDatabase(): boolean {
  try {
    const u = new URL(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || u.protocol !== 'mongodb:' || u.username || u.password ||
        !['localhost', '127.0.0.1'].includes(u.hostname)) return false;
    return (u.port === localTestMongoPort() && /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(process.env.MONGO_DB ?? '')) ||
      (process.env.CI === 'true' && u.port === '27017' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? ''));
  } catch { return false; }
}
const ORG = 'oWatchConcurrency';
const ctx: OrgContext = { orgId: ORG, userId: 'system:access-watch', role: 'org-admin', subtreeIds: [ORG] };
const oldAt = new Date('2026-01-01T00:00:00Z');
const refused = () => Promise.reject(Object.assign(new Error('invalid_client'), { statusCode: 401 }));
const allowed = async () => ({ token: 'isolated-probe-token', expiresOnTimestamp: Date.now() + 60_000 });
function barrier() {
  let open!: () => void, entered!: () => void;
  const waiting = new Promise<void>((r) => { open = r; });
  const started = new Promise<void>((r) => { entered = r; });
  return { open, started, wait: async () => { entered(); await waiting; } };
}

describe('access-watch durable lease and atomic fact', () => {
  let mongo: MongoService, store: OrgStore, repo: MongoAccountsRepo, audit: MongoAuditRepo;
  const accounts = () => store.for(ORG).collection<AccountDoc>('accounts');
  const facts = () => store.for(ORG).collection('audit');
  const create = (id = 'a1', patch: Partial<AccountDoc> = {}, orgCtx = ctx) => repo.create(orgCtx, {
    _id: id, name: id, subscriptionId: '11111111-2222-3333-4444-555555555555',
    azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', spClientId: '99999999-8888-7777-6666-555555555555',
    source: 'sp-secret', isDefault: false, credentialGeneration: 1, scopeRg: null,
    lastTokenOkAt: oldAt, lastError: null,
    accessWatch: { state: { 'sign-in': 'ok' }, at: oldAt, generation: 1, scopeRg: null }, ...patch,
  }, 1);
  const service = (getToken: jest.Mock = jest.fn(refused), repository = repo, auditRepo = audit) => new MtAccountsService(
    repository, auditRepo, {} as never, { configured: false } as never,
    { forContext: () => ({
      identity: { credentialFor: async () => ({ provider: 'azure', tokenCredential: { getToken }, expiresAt: null }) },
      inventory: { listManagedBoxes: async () => [], checkAccess: async (_ref: unknown, actions: string[]) =>
        actions.map((actionId) => ({ actionId, accessDecision: 'Allowed' })) },
      cost: { managedSliceMtd: async () => ({ status: 'ok', actual: 0, currency: 'USD' }) },
    }) } as never, undefined, mongo,
  );
  const expire = (id = 'a1') => accounts().updateOne({ _id: id } as never,
    { $set: { 'accessWatchLease.expiresAt': new Date(0) } });
  const commit = async (claim: AccountDoc, patch: Partial<NonNullable<AccountDoc['accessWatch']>> = {}) =>
    mongo.withTransaction((session) => repo.setAccessWatch(ctx, claim._id, {
      state: { 'sign-in': 'refused' }, at: new Date(), generation: claim.accessWatchLease!.generation,
      scopeRg: claim.accessWatchLease!.scopeRg, ...patch,
    }, { lease: claim.accessWatchLease!, prior: claim.accessWatch }, session));

  beforeAll(async () => {
    if (!safeDatabase()) throw new Error('Access-watch concurrency requires the isolated local test or explicit CI worker database');
    mongo = new MongoService(); await mongo.onModuleInit();
    if (!mongo.isConnected()) throw new Error('Access-watch concurrency requires a real Mongo replica set');
  }, 60_000);
  beforeEach(async () => {
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); await store.provision(ORG);
    repo = new MongoAccountsRepo(store); audit = new MongoAuditRepo(store);
    await create();
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  it('two replicas select the same due account but only one probes and commits one fact', async () => {
    const blocked = barrier(), token = jest.fn(async () => { await blocked.wait(); return refused(); });
    const a = service(token), bToken = jest.fn(refused), b = service(bToken, new MongoAccountsRepo(store), new MongoAuditRepo(store));
    const now = new Date(), dueBefore = new Date(now.getTime() - 6 * 3600_000);
    const first = a.watchAccess(ctx, 'a1', now, dueBefore);
    await blocked.started;
    try {
      expect(await b.watchAccess(ctx, 'a1', now, dueBefore)).toEqual({ changes: [], recorded: false });
      expect(bToken).not.toHaveBeenCalled();
    } finally { blocked.open(); }
    expect((await first).changes).toEqual([{ dimension: 'sign-in', from: 'ok', to: 'refused' }]);
    expect(token).toHaveBeenCalledTimes(1);
    expect(await facts().countDocuments({ action: 'account-access-changed' })).toBe(1);
    // A replica that retained the same due-list snapshot also skips after the first released its claim.
    expect(await b.watchAccess(ctx, 'a1', now, dueBefore)).toEqual({ changes: [], recorded: false });
    expect(bToken).not.toHaveBeenCalled();
  });

  it('expired slow owner cannot overwrite the successor probe markers, baseline or audit', async () => {
    const blocked = barrier(), slow = service(jest.fn(async () => { await blocked.wait(); return refused(); }));
    const first = slow.watchAccess(ctx, 'a1'); await blocked.started;
    await expire();
    const successor = service(jest.fn(allowed), new MongoAccountsRepo(store), new MongoAuditRepo(store));
    try { expect((await successor.watchAccess(ctx, 'a1')).recorded).toBe(true); }
    finally { blocked.open(); }
    expect(await first).toEqual({ changes: [], recorded: false });
    const doc = await repo.get(ctx, 'a1');
    expect(doc?.lastError).toBeNull();
    expect(doc?.writeCheckAt?.power).toBeInstanceOf(Date);
    expect(doc?.accessWatch?.state['sign-in']).toBe('ok');
    expect(await facts().countDocuments()).toBe(0);
  });

  it('a dead process leaves a reclaimable lease; a stale owner cannot release the successor', async () => {
    const dead = await repo.claimAccessWatch(ctx, 'a1', new Date());
    expect(dead).not.toBeNull();
    expect(await repo.claimAccessWatch(ctx, 'a1', new Date())).toBeNull();
    await expire();
    const fresh = await new MongoAccountsRepo(store).claimAccessWatch(ctx, 'a1', new Date());
    expect(fresh?.accessWatchLease?.owner).not.toBe(dead?.accessWatchLease?.owner);
    await repo.releaseAccessWatch(ctx, 'a1', dead!.accessWatchLease!.owner);
    expect((await repo.get(ctx, 'a1'))?.accessWatchLease?.owner).toBe(fresh!.accessWatchLease!.owner);
    expect(await commit(dead!)).toBe(false);
    expect(await commit(fresh!)).toBe(true);
  });

  it('an expired lease cannot commit even before anyone claims its replacement', async () => {
    const claim = (await repo.claimAccessWatch(ctx, 'a1', new Date()))!;
    await expire(); expect(await commit(claim)).toBe(false);
    expect((await repo.get(ctx, 'a1'))?.accessWatch?.at).toEqual(oldAt);
  });

  it('prior-state CAS rejects another committed state even with the same owner and identity', async () => {
    const claim = (await repo.claimAccessWatch(ctx, 'a1', new Date()))!;
    await accounts().updateOne({ _id: 'a1' } as never, { $set: { 'accessWatch.state.sign-in': 'refused' } });
    expect(await commit(claim, { state: { 'sign-in': 'ok' } })).toBe(false);
    expect((await repo.get(ctx, 'a1'))?.accessWatch?.state['sign-in']).toBe('refused');
  });

  it.each(['generation', 'scope', 'delete'] as const)('%s change fences the old claim before commit', async (change) => {
    const claim = (await repo.claimAccessWatch(ctx, 'a1', new Date()))!;
    if (change === 'delete') await repo.remove(ctx, 'a1');
    else await accounts().updateOne({ _id: 'a1' } as never, change === 'generation'
      ? { $inc: { credentialGeneration: 1 } } : { $set: { scopeRg: 'rg-new' } });
    expect(await commit(claim)).toBe(false);
    expect(await facts().countDocuments()).toBe(0);
  });

  it('an audit insert failure rolls back the baseline; a fresh service recovers one fact', async () => {
    const failure = jest.spyOn(audit, 'appendAccessWatchChange').mockRejectedValueOnce(new Error('simulated audit write failure'));
    await expect(service().watchAccess(ctx, 'a1')).rejects.toThrow('simulated audit write failure');
    expect((await repo.get(ctx, 'a1'))?.accessWatch?.state['sign-in']).toBe('ok');
    expect(await facts().countDocuments()).toBe(0);
    failure.mockRestore();
    expect((await service().watchAccess(ctx, 'a1')).changes).toHaveLength(1);
    expect(await facts().countDocuments({ action: 'account-access-changed' })).toBe(1);
  });

  it('a failure after inserting the fact but before commit rolls back BOTH writes', async () => {
    const original = audit.appendAccessWatchChange.bind(audit);
    jest.spyOn(audit, 'appendAccessWatchChange').mockImplementationOnce(async (...args) => {
      await original(...args); throw new Error('simulated crash before commit');
    });
    await expect(service().watchAccess(ctx, 'a1')).rejects.toThrow('simulated crash before commit');
    expect((await repo.get(ctx, 'a1'))?.accessWatch?.state['sign-in']).toBe('ok');
    expect(await facts().countDocuments()).toBe(0);
    expect((await service().watchAccess(ctx, 'a1')).changes).toHaveLength(1);
    expect(await facts().countDocuments()).toBe(1);
  });

  it('an acknowledged DB commit followed by response loss does not duplicate the fact on retry', async () => {
    const original = mongo.withTransaction.bind(mongo);
    const lost = jest.spyOn(mongo, 'withTransaction').mockImplementationOnce(async (fn) => {
      await original(fn); throw new Error('simulated response loss after commit');
    });
    await expect(service().watchAccess(ctx, 'a1')).rejects.toThrow('response loss after commit');
    lost.mockRestore();
    expect((await service().watchAccess(ctx, 'a1')).changes).toEqual([]);
    expect(await facts().countDocuments({ action: 'account-access-changed' })).toBe(1);
  });

  it('accounts and tenant namespaces are independent, while cross-org IDs never probe', async () => {
    await create('a2');
    const other: OrgContext = { ...ctx, orgId: 'oOtherWatch', subtreeIds: ['oOtherWatch'] };
    await create('a1', {}, other);
    const claims = await Promise.all([
      repo.claimAccessWatch(ctx, 'a1', new Date()), repo.claimAccessWatch(ctx, 'a2', new Date()),
      repo.claimAccessWatch(other, 'a1', new Date()),
    ]);
    expect(claims.every(Boolean)).toBe(true);
    expect(new Set(claims.map((d) => d!.accessWatchLease!.owner)).size).toBe(3);
    const token = jest.fn(refused);
    expect(await service(token).watchAccess(other, 'a2')).toEqual({ changes: [], recorded: false });
    expect(token).not.toHaveBeenCalled();
  });

  it('first baseline and transient failures remain silent; audit rows contain no claim token', async () => {
    await create('fresh', { accessWatch: null });
    expect((await service().watchAccess(ctx, 'fresh')).changes).toEqual([]);
    expect((await service(jest.fn(async () => { throw new Error('network timeout'); })).watchAccess(ctx, 'a1')).changes).toEqual([]);
    expect(await facts().countDocuments()).toBe(0);
    await service().watchAccess(ctx, 'a1');
    const row = await facts().findOne({ action: 'account-access-changed' });
    expect(row?._id).toMatch(/^aw[a-f0-9]{64}$/);
    expect(Object.keys(row!)).toEqual(expect.arrayContaining(['_id', 'orgId', 'actorUserId', 'action', 'detail', 'createdAt']));
    expect(row).not.toHaveProperty('owner'); expect(row).not.toHaveProperty('accessWatchLease');
    // The feed names the machine an event is about from the caller's own machine list (since 2026-12-05); this
    // organisation has no machines, and an access-change notice is not about one.
    const feed = new MtSaasFeedService(audit, { list: async () => [] } as never, { usernamesByIds: async () => new Map() } as never);
    expect((await feed.notifications(ctx))[0]).toMatchObject({ id: row!._id, kind: 'health' });
    expect((await feed.activity(ctx))[0]).toMatchObject({ id: row!._id, action: 'account-access-changed' });
    expect((await new MtAuditService(audit).list(ctx))[0]).toMatchObject({ id: row!._id });
  });
});
