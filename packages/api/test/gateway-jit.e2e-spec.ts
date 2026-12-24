import { isIsolatedTestMongo } from './mongo-guard';
import { MongoClient, type Db, type Document, type Collection } from 'mongodb';
import { OrgDirectory } from '../../gateway/src/org-directory';

/** Requires scripts/e2e.sh's isolated local replica-set database. No identity provider or live DB. */
describe('Gateway JIT transaction in Mongo', () => {
  let client: MongoClient, db: Db;
  const names = ['users', 'orgs', 'org_closure', 'memberships', 'idp_identities'];
  const idp = { iss: 'https://local.test/realm', sub: 'subject-1' };
  beforeAll(async () => {
    if (!isIsolatedTestMongo()) throw new Error('Use an isolated local or explicit CI Mongo worker');
    client = await MongoClient.connect(process.env.MONGO_URI!); db = client.db(process.env.MONGO_DB);
    await new OrgDirectory(db).ensureIndexes();
  });
  beforeEach(async () => { for (const name of names) await db.collection(name).deleteMany({}); });
  afterAll(async () => { await client?.close(); });
  it.each(['operator', 'admin'])('cannot claim an existing unlinked %s username', async role => {
    await db.collection<Document & { _id: string }>('users').insertOne({ _id: 'local-existing', username: 'owner', role, passwordHash: 'unchanged' });
    await expect(new OrgDirectory(db).provisionFirstLogin(idp, { username: 'owner' })).rejects.toMatchObject({ code: 'identity_not_linked' });
    expect(await db.collection('users').findOne({ username: 'owner' })).toMatchObject({ _id: 'local-existing', role, passwordHash: 'unchanged' });
    for (const name of names.slice(1)) expect(await db.collection(name).countDocuments()).toBe(0);
  });
  it('concurrent callbacks for the same issuer/subject commit one complete account', async () => {
    const dir = new OrgDirectory(db);
    const links = await Promise.all(Array.from({ length: 6 }, () => dir.provisionFirstLogin(idp, { username: 'first' })));
    expect(new Set(links.map(l => l.userId)).size).toBe(1);
    for (const name of names) expect(await db.collection(name).countDocuments()).toBe(1);
    const retry = await dir.provisionFirstLogin(idp, { username: 'changed-display-name' });
    expect(retry.userId).toBe(links[0].userId);
    expect(await db.collection('users').findOne({ username: 'first' })).toMatchObject({ role: 'operator' });
  });
  it('different subjects racing for one username never link to each other', async () => {
    const dir = new OrgDirectory(db);
    const results = await Promise.allSettled(['one', 'two'].map(sub => dir.provisionFirstLogin({ ...idp, sub }, { username: 'shared' })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    for (const name of names) expect(await db.collection(name).countDocuments()).toBe(1);
  });
  it.each(names)('a failure writing %s leaves no partial account rows', async failedCollection => {
    // Keep the real Mongo transaction; inject only a deterministic write error at the selected boundary.
    const collections = new Map<string, Collection>();
    const wrapped = { client: db.client, collection(name: string) {
      if (!collections.has(name)) {
        const col = db.collection(name);
        if (name === failedCollection) jest.spyOn(col, 'insertOne').mockRejectedValueOnce(new Error('injected write failure'));
        collections.set(name, col);
      }
      return collections.get(name);
    } } as unknown as Db;
    await expect(new OrgDirectory(wrapped).provisionFirstLogin(idp, { username: 'rollback' })).rejects.toThrow('injected write failure');
    for (const name of names) expect(await db.collection(name).countDocuments()).toBe(0);
  });
});
