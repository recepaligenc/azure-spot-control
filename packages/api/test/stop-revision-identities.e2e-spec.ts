process.env.COST_SNAPSHOT_DISABLED = '1';
process.env.DOMAIN_CONSUMER_ENABLED = 'false';
process.env.DOMAIN_RELAY_ENABLED = 'false';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { StopRevisionIdentityStore, type StopRevisionIdentity } from '../src/mt-events/stop-runtime/revision-identities';
import { causeDigest } from '../src/mt-events/stop-runtime/normalization';
import { assertMongoIfRequired } from './mongo-guard';

const groupId = causeDigest('group'), key = 'evidence-key', epoch = causeDigest('epoch');
describe('Durable stop correction identities — real Mongo fenced reservations', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, identities: StopRevisionIdentityStore, serial = 0;
  const context = (): OrgContext => { const orgId = 'revisionids' + (++serial); return { orgId, userId: 'fixture', role: 'org-admin', subtreeIds: [orgId] }; };
  async function reserve(ctx: OrgContext, value: string, publicationId: string | null = null) {
    await store.ensureProvisioned(ctx.orgId);
    return mongo.withTransaction(async session => {
      // Publication callers already hold this write fence; reproduce that contract for primitive tests.
      await store.for(ctx.orgId).collection('stop_groups').updateOne({ _id: groupId } as never,
        { $inc: { checks: 1 }, $setOnInsert: { orgId: ctx.orgId } }, { upsert: true, session });
      return identities.reserve(ctx, groupId, key, causeDigest(value), { epoch, key, revision: 1 }, session, publicationId);
    });
  }
  async function visible(ctx: OrgContext, identity: StopRevisionIdentity) {
    const publicationId = causeDigest(['publication', identity._id]);
    await store.for(ctx.orgId).collection('stop_effects').insertOne({ _id: causeDigest([publicationId, 'effect']), orgId: ctx.orgId,
      groupId, sourceId: publicationId, kind: 'stop-revision', snapshotRef: identity.snapshotRef,
      factId: identity._id, factDigest: identity.digest, durableRevision: identity.revision } as never);
    return publicationId;
  }
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    store = app.get(OrgStore); identities = new StopRevisionIdentityStore(store);
  }, 60000);
  afterAll(async () => { await app?.close(); });

  it('unchanged replay keeps one identity; A→B→A uses three immutable revisions even when local replay restarts at1', async () => {
    const ctx = context(), a = await reserve(ctx, 'a'), same = await reserve(ctx, 'a');
    expect(same).toEqual(a); expect(a.revision).toBe(1);
    const pubA = await visible(ctx, a), b = await reserve(ctx, 'b', pubA), pubB = await visible(ctx, b);
    const again = await reserve(ctx, 'a', pubB);
    expect([a.revision, b.revision, again.revision]).toEqual([1, 2, 3]);
    expect(new Set([a._id, b._id, again._id]).size).toBe(3);
    expect([a.snapshotRef.revision, b.snapshotRef.revision, again.snapshotRef.revision]).toEqual([1, 1, 1]);
    expect(await store.for(ctx.orgId).collection('stop_revision_identities').countDocuments({})).toBe(3);
  });

  it('an unpublished changed candidate cannot make an unchanged visible result produce a duplicate fact', async () => {
    const ctx = context(), a = await reserve(ctx, 'a'), pubA = await visible(ctx, a);
    const privateB = await reserve(ctx, 'b', pubA);
    expect(privateB.revision).toBe(2);
    expect(await reserve(ctx, 'a', pubA)).toEqual(a);
    expect(await reserve(ctx, 'b', pubA)).toEqual(privateB);
  });

  it('aborting after reservation restores both the head and immutable rows; a retry consumes one revision', async () => {
    const ctx = context(), a = await reserve(ctx, 'a');
    await expect(mongo.withTransaction(async session => {
      await identities.reserve(ctx, groupId, key, causeDigest('b'), { epoch, key, revision: 1 }, session);
      throw Error('after revision reservation');
    })).rejects.toThrow('after revision reservation');
    expect(await store.for(ctx.orgId).collection('stop_revision_identities').countDocuments({})).toBe(1);
    expect((await reserve(ctx, 'b')).revision).toBe(a.revision + 1);
  });

  it('concurrent fenced callers reserve one unchanged revision', async () => {
    const ctx = context(); await store.ensureProvisioned(ctx.orgId);
    await store.for(ctx.orgId).collection('stop_groups').insertOne({ _id: groupId, orgId: ctx.orgId, checks: 0 } as never);
    const result = await Promise.all([reserve(ctx, 'same'), reserve(ctx, 'same')]);
    expect(result[0]).toEqual(result[1]);
    expect(await store.for(ctx.orgId).collection('stop_revision_identities').countDocuments({})).toBe(1);
  });

  it('a missing head or immutable identity is corruption, never permission to reuse revision1', async () => {
    const ctx = context(), a = await reserve(ctx, 'a');
    await store.for(ctx.orgId).collection('stop_revision_heads').deleteMany({});
    await expect(reserve(ctx, 'b')).rejects.toThrow('Missing durable stop revision head');
    const other = context(), b = await reserve(other, 'b');
    await store.for(other.orgId).collection('stop_revision_identities').deleteOne({ _id: b._id } as never);
    await expect(reserve(other, 'b')).rejects.toThrow('Missing immutable stop revision identity');
    expect(a.revision).toBe(1);
  });

  it('separate tenants never share heads, and no transaction means no reservation', async () => {
    const a = context(), b = context(); await reserve(a, 'a'); await reserve(a, 'b');
    expect((await reserve(b, 'b')).revision).toBe(1);
    await expect(identities.reserve(a, groupId, key, causeDigest('a'), { epoch, key, revision: 1 },
      { inTransaction: () => false } as never)).rejects.toThrow('fenced transaction');
  });
});
