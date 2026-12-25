import { ForbiddenException } from '@nestjs/common';
import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgService, type OrgContext } from '../src/org/org.service';
import { OrgStore } from '../src/org/org-store';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';

// Live Mongo REPLICA SET (single-node) — `docker run -d --name spotctl-mongo -p 27018:27017 mongo:7 --replSet rs0`
// then `rs.initiate(...)`. Proves the PHYSICAL per-org isolation end-to-end (real transactions + per-org
// collections + the choke point), not just with mocks. Skips cleanly if Mongo isn't reachable.
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_mt_test?replicaSet=rs0&directConnection=true';

describe('Mongo per-org PHYSICAL isolation (live replica set)', () => {
  let mongo: MongoService;
  let orgs: OrgService;
  let accounts: MongoAccountsRepo;
  let available = true;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // Derived, not fixed — see mt-reconcile-isolation.e2e-spec.ts for why a shared name broke this.
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_mt`;
    mongo = new MongoService();
    try {
      await mongo.onModuleInit();
      if (!mongo.isConnected()) available = false;
    } catch {
      available = false;
    }
    // required-but-disconnected ⇒ fail LOUDLY here, never silent-skip to a false-green (requiredness = pristine
    // operator intent, snapshot at guard-module load BEFORE this beforeAll self-set process.env.MONGO_URI above).
    assertMongoIfRequired(available);
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('Mongo replica set not reachable — skipping live isolation e2e (start spotctl-mongo to run)');
      return;
    }
    orgs = new OrgService(mongo);
    accounts = new MongoAccountsRepo(new OrgStore(mongo));
    // fresh state — drop the whole dedicated test DB so per-org o_* collections never accumulate (codex MAJOR)
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes(); // re-create the registry indexes the drop removed
  });

  afterAll(async () => {
    if (available) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  const ctxFor = (orgId: string, userId: string): OrgContext => ({ userId, orgId, role: 'org-admin', subtreeIds: [orgId] });
  const acct = (name: string) => ({ name, subscriptionId: 's', azureTenantId: 't', source: 'sp-cert' as const, spCertEnc: 'enc', isDefault: false });

  it('two orgs created (atomic txn) + accounts are PHYSICALLY isolated across their collections', async () => {
    if (!available) return;
    const orgA = await orgs.createOrg({ name: 'Org A' }, 'userA');
    const orgB = await orgs.createOrg({ name: 'Org B' }, 'userB');
    expect(orgA._id).not.toBe(orgB._id);

    const a1 = await accounts.create(ctxFor(orgA._id, 'userA'), acct('a-acct'), 1);
    await accounts.create(ctxFor(orgB._id, 'userB'), acct('b-acct'), 1);

    // each org sees ONLY its own account
    expect((await accounts.list(ctxFor(orgA._id, 'userA'))).map((x) => x.name)).toEqual(['a-acct']);
    expect((await accounts.list(ctxFor(orgB._id, 'userB'))).map((x) => x.name)).toEqual(['b-acct']);
    // org B cannot fetch org A's account by id — it's in a different physical collection
    expect(await accounts.get(ctxFor(orgB._id, 'userB'), a1._id)).toBeNull();
    expect((await accounts.get(ctxFor(orgA._id, 'userA'), a1._id))?.name).toBe('a-acct');

    // the collections are physically separate, named from the org ids
    const names = (await mongo.tenantDbForOrgStore().listCollections().toArray()).map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining([`o_${orgA._id}_accounts`, `o_${orgB._id}_accounts`]));
  });

  it('per-org tenant indexes enforce WITHIN the org (unique account name, ONE default, unique azureId — codex)', async () => {
    if (!available) return;
    const store = new OrgStore(mongo);
    const org = await orgs.createOrg({ name: 'IdxOrg' }, 'iu');
    // NO explicit provision — the repo's first write self-heals the indexes (codex NEEDS-WORK fix)
    const a = new MongoAccountsRepo(store);
    const ctx = ctxFor(org._id, 'iu');
    await a.create(ctx, { ...acct('dup-name'), isDefault: true }, 1);
    // duplicate account NAME within the org → rejected
    await expect(a.create(ctx, acct('dup-name'), 1)).rejects.toThrow(/E11000|duplicate key/i);
    // a SECOND default account within the org → rejected (partial unique on isDefault:true)
    await expect(a.create(ctx, { ...acct('other'), isDefault: true }, 1)).rejects.toThrow(/E11000|duplicate key/i);
    // a different org may reuse the same name (separate collection; self-healed on its own first write)
    const org2 = await orgs.createOrg({ name: 'IdxOrg2' }, 'iu2');
    await expect(a.create(ctxFor(org2._id, 'iu2'), acct('dup-name'), 1)).resolves.toBeTruthy();
  });

  it('resolveContext: a member resolves; a NON-member of an org is refused (403) — cross-org access blocked', async () => {
    if (!available) return;
    const orgA = await orgs.createOrg({ name: 'Org A2' }, 'alice');
    // alice is a member of orgA (creator → org-admin); bob is not
    const ctx = await orgs.resolveContext('alice', orgA._id);
    expect(ctx).toMatchObject({ userId: 'alice', orgId: orgA._id, role: 'org-admin' });
    await expect(orgs.resolveContext('bob', orgA._id)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('createOrg closure is correct against live Mongo: a sub-org admin sees its subtree, NOT the parent or siblings', async () => {
    if (!available) return;
    const root = await orgs.createOrg({ name: 'Root' }, 'rootAdmin');
    const eng = await orgs.createOrg({ name: 'Eng', parentId: root._id }, 'rootAdmin'); // rootAdmin admins root → allowed
    const sales = await orgs.createOrg({ name: 'Sales', parentId: root._id }, 'rootAdmin'); // a SIBLING of eng
    // root's subtree includes both children; eng's subtree excludes root AND the sibling
    expect(await orgs.subtreeIds(root._id)).toEqual(expect.arrayContaining([root._id, eng._id, sales._id]));
    const engSubtree = await orgs.subtreeIds(eng._id);
    expect(engSubtree).toContain(eng._id);
    expect(engSubtree).not.toContain(root._id); // not the parent
    expect(engSubtree).not.toContain(sales._id); // not the sibling
  });

  it('the integrity check flags a doc misrouted into the wrong org collection (§4.5 defense-in-depth)', async () => {
    if (!available) return;
    const store = new OrgStore(mongo);
    const org = await orgs.createOrg({ name: 'IntegOrg' }, 'ig');
    const a = new MongoAccountsRepo(store);
    await a.create(ctxFor(org._id, 'ig'), acct('clean'), 1); // correctly stamped → clean
    expect(await store.checkIntegrity(org._id)).toEqual([]);
    // simulate a coding misroute: a doc whose orgId ≠ its collection's org
    await mongo.tenantDbForOrgStore().collection(`o_${org._id}_accounts`).insertOne({ _id: 'bad', orgId: 'oOTHER', name: 'evil' } as never);
    const v = await store.checkIntegrity(org._id);
    expect(v).toEqual([{ collection: `o_${org._id}_accounts`, misplaced: 1 }]);
  });

  it('the UNIQUE (userId,orgId) membership index is enforced live (codex MAJOR-1 — deterministic role resolution)', async () => {
    if (!available) return;
    const org = await orgs.createOrg({ name: 'Idx' }, 'idxUser'); // creates one membership for idxUser
    // a second membership for the same (userId, orgId) must be rejected by the unique index
    await expect(
      mongo.registryCollection('memberships').insertOne({ _id: 'dup', userId: 'idxUser', orgId: org._id, role: 'auditor', createdAt: new Date() } as never),
    ).rejects.toThrow(/duplicate key|E11000/i);
  });

  it('a SUSPENDED descendant is excluded from the parent subtree live (codex — only platform-operator touches it)', async () => {
    if (!available) return;
    const root = await orgs.createOrg({ name: 'RootS' }, 'ra');
    const child = await orgs.createOrg({ name: 'ChildS', parentId: root._id }, 'ra');
    expect(await orgs.subtreeIds(root._id)).toContain(child._id); // in scope before suspension
    // platform-operator suspends the child (simulated by stamping suspendedAt)
    await mongo.registryCollection('orgs').updateOne({ _id: child._id } as never, { $set: { suspendedAt: new Date() } });
    const after = await orgs.subtreeIds(root._id);
    expect(after).toContain(root._id);
    expect(after).not.toContain(child._id); // excluded once suspended
  });
});
