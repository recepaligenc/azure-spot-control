import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore, REGION_REFUSAL_RETENTION_SECONDS, tenantCollectionName } from '../src/org/org-store';
import { RegionRefusalsRepo } from '../src/org/repos/region-refusals.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * LIVE-F2 mark store against REAL Mongo (plan v7 AC3 isolation, AC4 latest-recorded-answer; global §5.5): one org never
 * sees or changes another org's record, even for the same subscription id; the database's clock stamps every answer;
 * the latest recorded answer wins; a success never creates a record; nothing returned carries the attempt id; and the
 * 180-day TTL index exists.
 */
describe('RegionRefusalsRepo — isolation and the latest recorded answer (e2e, real Mongo)', () => {
  let app: INestApplication;
  let mongoOn = false;
  let repo: RegionRefusalsRepo;
  let store: OrgStore;
  let n = 0;
  const SUB = '0A0A0A01-1111-4111-8111-0A0A0A0A0A01'; // upper case on purpose: the key is lower case
  const SUB2 = '11111111-2222-3333-4444-555555555555';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) await mongo.tenantDbForOrgStore().dropDatabase();
    store = app.get(OrgStore);
    repo = new RegionRefusalsRepo(store); // not wired into a module yet: the create path's wiring waits (plan v7 §8)
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  async function freshOrg(): Promise<OrgContext> {
    const orgId = `oregion${++n}`;
    await store.provision(orgId);
    return { orgId, userId: 'u1' } as OrgContext;
  }
  const refusal = (attemptId = 'att-1', region = 'westeurope', subscriptionId = SUB) => ({ subscriptionId, region, outcome: 'refused' as const, attemptId });
  const success = (attemptId = 'att-2', region = 'westeurope', subscriptionId = SUB) => ({ subscriptionId, region, outcome: 'succeeded' as const, attemptId });

  it('a refusal is shown for its org only; the same subscription id in another org is independent', async () => {
    if (!mongoOn) return;
    const a = await freshOrg();
    const b = await freshOrg();
    await repo.record(a, refusal());
    expect((await repo.refusedFor(a, [SUB])).map((v) => [v.subscriptionId, v.region])).toEqual([[SUB.toLowerCase(), 'westeurope']]);
    expect(await repo.refusedFor(b, [SUB])).toEqual([]); // org B never sees org A's record
    await repo.record(b, success()); // org B's success cannot clear org A's mark
    expect(await repo.refusedFor(a, [SUB])).toHaveLength(1);
    expect(await store.for(b.orgId).collection('region_refusals').countDocuments({})).toBe(0); // and wrote nothing for B
  });

  it('a read naming another org\'s subscription returns only what the CALLER holds', async () => {
    if (!mongoOn) return;
    const a = await freshOrg();
    const b = await freshOrg();
    await repo.record(a, refusal('att-1', 'westeurope', SUB2));
    expect(await repo.refusedFor(b, [SUB2])).toEqual([]);
  });

  it('the latest recorded answer wins: refusal → success clears, success → refusal shows', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    await repo.record(ctx, refusal('att-1'));
    const doc = await store.for(ctx.orgId).collection('region_refusals').findOne({});
    expect(doc?.lastOutcomeAt).toBeInstanceOf(Date); // a BSON Date, so the TTL index applies (which clock: next test)
    await repo.record(ctx, success('att-2'));
    expect(await repo.refusedFor(ctx, [SUB])).toEqual([]);
    await repo.record(ctx, refusal('att-3'));
    expect(await repo.refusedFor(ctx, [SUB])).toHaveLength(1);
    expect(await store.for(ctx.orgId).collection('region_refusals').countDocuments({})).toBe(1); // one record per key
  });

  it('a success never CREATES a record (nothing to clear), and the same refusal twice stays one record', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    await repo.record(ctx, success('att-1', 'eastus'));
    expect(await store.for(ctx.orgId).collection('region_refusals').countDocuments({})).toBe(0);
    await repo.record(ctx, refusal('att-2'));
    await repo.record(ctx, refusal('att-2'));
    expect(await store.for(ctx.orgId).collection('region_refusals').countDocuments({})).toBe(1);
  });

  it('two simultaneous FIRST refusals make one record (the losing upsert retries as an update)', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    await Promise.all(Array.from({ length: 8 }, (_, i) => repo.record(ctx, refusal(`att-${i}`))));
    expect(await store.for(ctx.orgId).collection('region_refusals').countDocuments({})).toBe(1);
    expect(await repo.refusedFor(ctx, [SUB])).toHaveLength(1);
  });

  it('nothing returned carries the attempt id; regions are normalized; the key is case-insensitive on the subscription', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    await repo.record(ctx, refusal('att-secretish', 'West Europe'));
    const views = await repo.refusedFor(ctx, [SUB.toLowerCase()]);
    expect(views).toHaveLength(1);
    expect(Object.keys(views[0]).sort()).toEqual(['refusedAt', 'region', 'subscriptionId']);
    expect(JSON.stringify(views)).not.toContain('att-secretish');
    expect(views[0].region).toBe('westeurope');
  });

  it('forged or malformed input is refused before any write', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    const bad = [
      { ...refusal(), subscriptionId: 'not-a-guid' },
      { ...refusal(), subscriptionId: { $ne: '' } as unknown as string },
      { ...refusal(), region: '../--' }, // normalizes to nothing
      { ...refusal(), region: 'x'.repeat(41) },
      { ...refusal(), region: 42 as unknown as string },
      { ...refusal(), attemptId: 'a b' },
      { ...refusal(), outcome: 'maybe' as unknown as 'refused' },
    ];
    for (const input of bad) await expect(repo.record(ctx, input)).rejects.toThrow(/Invalid/);
    await expect(repo.refusedFor(ctx, [{ $gt: '' } as unknown as string])).rejects.toThrow(/Invalid/);
    expect(await store.for(ctx.orgId).collection('region_refusals').countDocuments({})).toBe(0);
    // The ONE region rule (normalizeRegion, shared with the price service) keeps letters and digits only, so a
    // path-like spelling can only ever land on an ordinary region key, never on anything else.
    await repo.record(ctx, refusal('att-1', '../west europe'));
    const keys = (await store.for(ctx.orgId).collection('region_refusals').find({}).toArray()).map((d) => d._id);
    expect(keys).toEqual([`${SUB.toLowerCase()}|westeurope`]);
  });

  it('a doc misfiled into the caller\'s collection with another org\'s stamp is never returned', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    await store.for(ctx.orgId).collection('region_refusals').insertOne({
      _id: `${SUB.toLowerCase()}|westeurope`, orgId: 'someoneelse', subscriptionId: SUB.toLowerCase(), region: 'westeurope',
      lastOutcome: 'refused', lastOutcomeAt: new Date(), attemptId: 'x',
    } as never);
    await expect(repo.refusedFor(ctx, [SUB])).rejects.toThrow(/org-isolation invariant violated/);
  });

  // Review round 1, R1-01 (made portable in round 2, R2-02): the DATABASE's clock stamps the answer, not the api's.
  // Only the api's Date is faked (to 2001); times are compared with the database's OWN clock, and "refreshed" is
  // shown by seeding a day-old time before each answer, not by wall-clock ordering.
  it('the time comes from the database even when the api clock is wrong, and every answer refreshes it', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    const coll = store.for(ctx.orgId).collection('region_refusals');
    const dbNow = async () => ((await app.get(MongoService).tenantDbForOrgStore().admin().command({ hello: 1 })).localTime as Date).getTime();
    const stamped = async () => ((await coll.findOne({}))?.lastOutcomeAt as Date).getTime();
    // One day older than the database's own now — inside the 180-day retention, so the TTL monitor cannot delete it
    // mid-test (review round 3, R3-02).
    const age = async () => coll.updateOne({}, { $set: { lastOutcomeAt: new Date((await dbNow()) - 24 * 60 * 60_000) } });
    jest.useFakeTimers({ now: new Date('2001-01-01T00:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask', 'performance', 'hrtime'] });
    try {
      expect(new Date().getUTCFullYear()).toBe(2001); // the api's clock is now wrong by decades
      for (const answer of [refusal('att-1'), success('att-2'), refusal('att-3')]) {
        if ((await coll.countDocuments({})) > 0) await age(); // a deliberately old time first
        const before = await dbNow();
        await repo.record(ctx, answer);
        const after = await dbNow();
        const t = await stamped();
        expect(t).toBeGreaterThanOrEqual(before - 1_000); // stamped by the database during this write…
        expect(t).toBeLessThanOrEqual(after + 1_000); // …not 2001, and not the seeded day-old time
      }
    } finally {
      jest.useRealTimers();
    }
  });

  // Review round 1, R1-02: a refusal that meets a misfiled record must fail loud, never vanish.
  it('a refusal whose key is held by a record stamped with another org is an error, not a silent drop', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    await store.for(ctx.orgId).collection('region_refusals').insertOne({
      _id: `${SUB.toLowerCase()}|westeurope`, orgId: 'someoneelse', subscriptionId: SUB.toLowerCase(), region: 'westeurope',
      lastOutcome: 'succeeded', lastOutcomeAt: new Date(), attemptId: 'x',
    } as never);
    await expect(repo.record(ctx, refusal('att-1'))).rejects.toThrow(/org-isolation invariant violated/);
  });

  // Review round 1, R1-04 (plan v7 AC6): only the fixed fields are ever stored — extra input is ignored.
  it('the stored record holds exactly the fixed fields, whatever else the caller passes', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    const hostile = { ...refusal('att-1'), message: '<script>x</script> /subscriptions/x https://evil.example', raw: { a: 1 } };
    await repo.record(ctx, hostile as unknown as Parameters<RegionRefusalsRepo['record']>[1]);
    const doc = await store.for(ctx.orgId).collection('region_refusals').findOne({});
    expect(Object.keys(doc ?? {}).sort()).toEqual(['_id', 'attemptId', 'lastOutcome', 'lastOutcomeAt', 'orgId', 'region', 'subscriptionId']);
    expect(JSON.stringify(doc)).not.toMatch(/<script|evil\.example/); // ("subscriptionId" itself contains "script")
  });

  it('the 180-day TTL index and the read index exist on the tenant collection', async () => {
    if (!mongoOn) return;
    const ctx = await freshOrg();
    const indexes = await app.get(MongoService).tenantDbForOrgStore()
      .collection(tenantCollectionName(ctx.orgId, 'region_refusals')).indexes();
    const ttl = indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ lastOutcomeAt: 1 }));
    expect(ttl?.expireAfterSeconds).toBe(REGION_REFUSAL_RETENTION_SECONDS);
    expect(REGION_REFUSAL_RETENTION_SECONDS).toBe(180 * 24 * 60 * 60);
    expect(indexes.some((i) => JSON.stringify(i.key) === JSON.stringify({ subscriptionId: 1, lastOutcome: 1 }))).toBe(true);
  });
});
