import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { OrgStore, tenantCollectionName } from '../src/org/org-store';
import { OrgService } from '../src/org/org.service';
import { ReleaseResidueSweeperService } from '../src/org/mt-domains/release-residue-sweeper.service';

/**
 * What a released domain leaves behind, against the real replica set (2026-09-19).
 *
 *  · Re-registration. `release` keeps the domain document as a tombstone, and each org's `domains` collection carried a
 *    UNIQUE index on `domain` over every document — so an org could never register a domain it had released (a
 *    duplicate-key 500). The in-memory fake enforces only `_id`, which is why no unit test ever saw it.
 *  · The index migration existing orgs need, and the register race the live-only index settles.
 *  · A release that crashed after its tombstone, finished later by the release-residue sweeper (U6-R7 residue).
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'rereg-admin', password: PW };

describe('Domain release lifecycle (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
  }, 60000);
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  async function signedInOrg() {
    const agent = request.agent(app.getHttpServer());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Rereg Org' }).expect(201)).body.orgId as string;
    const accountId = (
      await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send({
        name: 'azure-1', subscriptionId: '11111111-2222-3333-4444-555555555555',
        azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555',
        clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
      }).expect(201)
    ).body.id as string;
    return { agent, csrf, orgId, accountId };
  }

  it('register → release → register again gives a NEW live domain, and the list shows exactly one', async () => {
    if (!mongoOn) return;
    const { agent, csrf, accountId } = await signedInOrg();
    const first = (await agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain: 'again.dev', accountId }).expect(201)).body;
    await agent.delete(`/api/v1/mt/domains/${first.id}`).set('x-csrf-token', csrf).expect((r) => expect([200, 204]).toContain(r.status));

    const second = await agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain: 'again.dev', accountId });
    expect(second.status).toBe(201);
    expect(second.body.id).not.toBe(first.id);

    // …and registering once more is idempotent: the live one comes back, no third document.
    const third = (await agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain: 'again.dev', accountId }).expect(201)).body;
    expect(third.id).toBe(second.body.id);
    const listed = (await agent.get('/api/v1/mt/domains').expect(200)).body as { id: string; domain: string; boxes?: unknown[] }[];
    expect(listed.filter((d) => d.domain === 'again.dev').map((d) => d.id)).toEqual([second.body.id]);
    // UI-F-009: the list read carries each domain's mapped hosts — none mapped here, so an empty list (never a made-up host).
    expect(listed.find((d) => d.id === second.body.id)?.boxes).toEqual([]);
  });

  it('two registrations of the same new domain at once both succeed with ONE document', async () => {
    if (!mongoOn) return;
    const { agent, csrf, accountId } = await signedInOrg();
    const both = await Promise.all([1, 2].map(() => agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain: 'twice.dev', accountId })));
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(both[0].body.id).toBe(both[1].body.id);
  });

  it('a release that crashed after its tombstone is FINISHED by the sweeper, and the name can then be used again', async () => {
    // The state a crash between the tombstone commit and the cascade leaves: a released domain whose mapping, host
    // claim, challenge, certificate order and global slot are all still there, and no `releaseCleanedAt`.
    if (!mongoOn) return;
    const { agent, csrf, orgId, accountId } = await signedInOrg();
    const mongo = app.get(MongoService);
    const t = (c: Parameters<typeof tenantCollectionName>[1]) => mongo.tenantDbForOrgStore().collection(tenantCollectionName(orgId, c));
    const longAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
    await t('domains').insertOne({ _id: 'crashed', orgId, domain: 'crashed.dev', accountId, ownership: 'released', ownershipEpoch: 3, releasedAt: longAgo } as never);
    await t('box_mappings').insertOne({ _id: 'box.crashed.dev', orgId, domainId: 'crashed', sub: 'box', boxAzureId: 'vm', accountId, enabled: true, mappingRevision: 4, createdAt: longAgo, claimToken: 'htok' } as never);
    await t('domain_challenges').insertOne({ _id: 'ch1', orgId, domainId: 'crashed', state: 'pending' } as never);
    await t('cert_orders').insertOne({ _id: 'co1', orgId, domainId: 'crashed', accountId, certName: 'c', state: 'installed' } as never);
    const hostsColl = mongo.registryCollection('host_registry_global');
    const slotsColl = mongo.registryCollection('domain_registry');
    await hostsColl.insertOne({ _id: 'box.crashed.dev', orgId, domainId: 'crashed', token: 'htok', claimedAt: longAgo } as never);
    await slotsColl.insertOne({ _id: 'crashed.dev', orgId, accountId, state: 'verified', verifiedAt: longAgo, token: 'dtok' } as never);

    const sweeper = app.get(ReleaseResidueSweeperService);
    let result = await sweeper.runOnce();
    for (let i = 0; i < 20 && result.completed === 0; i++) result = await sweeper.runOnce(); // the org may sit on a later page
    expect(result.completed).toBeGreaterThanOrEqual(1);

    expect(await t('box_mappings').findOne({ _id: 'box.crashed.dev' } as never)).toBeNull();
    expect(await hostsColl.findOne({ _id: 'box.crashed.dev' } as never)).toBeNull();
    expect(await t('domain_challenges').countDocuments({ domainId: 'crashed' })).toBe(0);
    expect((await t('cert_orders').findOne({ _id: 'co1' } as never))?.state).toBe('superseded');
    expect(await slotsColl.findOne({ _id: 'crashed.dev' } as never)).toBeNull(); // no longer blocking every other org
    expect((await t('domains').findOne({ _id: 'crashed' } as never))?.releaseCleanedAt).toBeTruthy();

    await agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain: 'crashed.dev', accountId }).expect(201);
  });

  it('the sweeper\'s org list includes SUSPENDED orgs — their residue in a global registry blocks everyone else', async () => {
    if (!mongoOn) return;
    const { orgId } = await signedInOrg();
    await app.get(MongoService).registryCollection('orgs').updateOne({ _id: orgId } as never, { $set: { suspendedAt: new Date() } });
    const all: string[] = [];
    for (let after: string | undefined, page: string[]; (page = await app.get(OrgService).listOrgIdsPage(after, 2)).length; after = page[page.length - 1]) all.push(...page);
    expect(all).toContain(orgId);
    expect(new Set(all).size).toBe(all.length); // each org once
    expect(await app.get(OrgService).listActiveOrgIds()).not.toContain(orgId); // unlike the reconcile worker's list
  });

  it('an org provisioned under the OLD index is migrated: the full index is replaced by the live-only one', async () => {
    // Existing orgs were provisioned with `{domain:1}` unique over EVERY document; provisioning again (the next process
    // start) must leave the live-only index and remove the old one — else the old rule keeps refusing re-registration.
    if (!mongoOn) return;
    const mongo = app.get(MongoService);
    const orgId = 'legacyidx';
    const coll = mongo.tenantDbForOrgStore().collection(tenantCollectionName(orgId, 'domains'));
    await coll.createIndex({ domain: 1 }, { unique: true }); // the pre-2026-09-19 definition, default name `domain_1`
    await coll.insertOne({ _id: 'old', domain: 'kept.dev', ownership: 'released' } as never);

    await new OrgStore(mongo).provision(orgId); // a fresh store: `provision` is memoised per process

    const names = (await coll.indexes()).map((i) => i.name);
    expect(names).toContain('domain_live_unique');
    expect(names).not.toContain('domain_1');
    await coll.insertOne({ _id: 'new', domain: 'kept.dev', ownership: 'verifying' } as never); // beside its tombstone
    await expect(coll.insertOne({ _id: 'dup', domain: 'kept.dev', ownership: 'verified' } as never)).rejects.toMatchObject({ code: 11000 });
    await new OrgStore(mongo).provision(orgId); // and running it again is harmless
  });
});
