import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore, tenantCollectionName } from '../src/org/org-store';
import { MtDomainsService } from '../src/org/mt-domains/mt-domains.service';
import { DOMAINS_STORE, type DomainsStore } from '../src/org/mt-domains/domains-store';
import type { OrgContext } from '../src/org/org.service';

/**
 * U6-R7 (b): map/release write-conflict contention, MEASURED against the replica set (2026-09-19).
 *
 * Every `mapBox` on a domain `$inc`s the same domain document inside its transaction — that write is what makes a
 * racing `release` lose or wait (U6-O1c). The cost was only ever described: "write-conflict starvation under sustained
 * contention on one domain document — surfaces as a retryable error, belongs in a load test". This measures it.
 *
 * What it can and cannot say, stated up front: one host, one local single-node replica set, and concurrency from ONE
 * process. It measures how the driver's transaction retry absorbs conflicts at these levels; it is not a capacity
 * figure for a shared production cluster. The numbers are printed (one JSON line per level) and recorded where the
 * finding is closed; the assertions are the correctness invariants, which must hold at every level.
 */
describe('mapBox contention on one domain (e2e measurement)', () => {
  let app: INestApplication;
  let mongoOn = false;
  let svc: MtDomainsService;
  let attempts = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    svc = app.get(MtDomainsService);
    // Count transaction ATTEMPTS: the driver re-runs the callback on every transient write conflict, so attempts minus
    // commits is the number of conflicts the retry absorbed — invisible from the outcome alone.
    const store = app.get<DomainsStore>(DOMAINS_STORE);
    const transact = store.transact.bind(store);
    store.transact = <T>(fn: (session: unknown) => Promise<T>) => transact((session) => { attempts += 1; return fn(session); });
  }, 60000);
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  async function seedOrg(orgId: string, boxes: number) {
    const mongo = app.get(MongoService);
    await app.get(OrgStore).ensureProvisioned(orgId);
    const t = (c: Parameters<typeof tenantCollectionName>[1]) => mongo.tenantDbForOrgStore().collection(tenantCollectionName(orgId, c));
    const now = new Date().toISOString();
    await t('domains').insertOne({
      _id: 'dom', orgId, domain: `${orgId}.dev`, accountId: 'acc', ownership: 'verified', ownershipEpoch: 1, apexKind: 'apex',
      dns: { wildcardRecord: 'pending', recordType: 'ALIAS', target: 'x' }, tls: { status: 'none' }, reverifyEpoch: 1,
      reverifyMode: 'automated', reverifyFailureCount: 0, createdAt: now,
    } as never);
    await t('vms').insertMany(Array.from({ length: boxes }, (_, i) => ({ _id: `v${i}`, azureId: `/sub/x/vm${i}`, accountId: 'acc', name: `vm${i}` })) as never);
    const ctx: OrgContext = { userId: 'u-bench', orgId, role: 'org-admin', subtreeIds: [orgId] };
    return { ctx, t };
  }

  const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

  for (const k of [5, 20, 50]) {
    it(`${k} concurrent maps on one domain: every call ends as a mapping or a named refusal, and the counts reconcile`, async () => {
      if (!mongoOn) return;
      const orgId = `contend${k}`;
      const { ctx, t } = await seedOrg(orgId, k);
      attempts = 0;
      const t0 = Date.now();
      const results = await Promise.all(Array.from({ length: k }, async (_, i) => {
        const s = Date.now();
        try {
          await svc.mapBox(ctx, 'dom', { sub: `b${i}`, boxAzureId: `/sub/x/vm${i}` });
          return { ok: true as const, ms: Date.now() - s };
        } catch (err) {
          return { ok: false as const, ms: Date.now() - s, category: (err as { category?: string }).category ?? (err as Error).message };
        }
      }));
      const wallMs = Date.now() - t0;
      const ok = results.filter((r) => r.ok).length;
      const refusals: Record<string, number> = {};
      for (const r of results) if (!r.ok) refusals[r.category] = (refusals[r.category] ?? 0) + 1;
      const ms = results.map((r) => r.ms);
      // eslint-disable-next-line no-console
      console.log(`CONTENTION ${JSON.stringify({ k, committed: ok, refusals, attempts, conflictsAbsorbed: attempts - ok, p50ms: pct(ms, 50), p95ms: pct(ms, 95), maxMs: Math.max(...ms), wallMs })}`);

      // The invariants — at every level, whatever the timing:
      expect(ok + Object.values(refusals).reduce((a, b) => a + b, 0)).toBe(k);
      expect(await t('box_mappings').countDocuments({ domainId: 'dom' })).toBe(ok); // one mapping per success
      expect((await t('domains').findOne({ _id: 'dom' } as never))?.mapGuardSeq).toBe(ok); // aborted attempts left no trace
      expect(await t('outbox').countDocuments({ type: 'domain.box-mapped.v1' })).toBe(ok); // one event per commit
      const claims = await app.get(MongoService).registryCollection('host_registry_global').countDocuments({ orgId } as never);
      expect(claims).toBe(ok); // no global claim left without its mapping
      expect(ok).toBe(k); // distinct hosts do not conflict in meaning — the retry must absorb every write conflict
    }, 120000);
  }

  /**
   * Both orders, forced — one timing would prove only the order it happened to produce. `early` releases before any
   * map can commit, so every map must lose its guard; `afterFirstCommit` waits until a map HAS committed, so the release
   * cascade must remove committed mappings and their claims while the rest are still retrying.
   */
  for (const when of ['early', 'afterFirstCommit'] as const) {
    it(`a release racing 20 maps (${when}) leaves NO mapping and NO host claim behind`, async () => {
      if (!mongoOn) return;
      const orgId = `racerel${when.toLowerCase()}`;
      const { ctx, t } = await seedOrg(orgId, 20);
      attempts = 0;
      let firstCommit!: () => void;
      const committed = new Promise<void>((r) => (firstCommit = r));
      const maps = Array.from({ length: 20 }, (_, i) =>
        svc.mapBox(ctx, 'dom', { sub: `r${i}`, boxAzureId: `/sub/x/vm${i}` }).then(
          () => { firstCommit(); return 'mapped'; },
          (e: { category?: string }) => e.category ?? 'error',
        ));
      const rel = (when === 'early' ? Promise.resolve() : committed).then(() => svc.release(ctx, 'dom'));
      const outcomes = await Promise.all(maps);
      await rel;
      const tally: Record<string, number> = {};
      for (const o of outcomes) tally[o] = (tally[o] ?? 0) + 1;
      // eslint-disable-next-line no-console
      console.log(`CONTENTION-RELEASE ${JSON.stringify({ when, maps: 20, outcomes: tally, attempts })}`);
      expect(Object.keys(tally).every((o) => ['mapped', 'not_verified', 'claim_lease_expired'].includes(o))).toBe(true);
      if (when === 'afterFirstCommit') expect(tally.mapped ?? 0).toBeGreaterThanOrEqual(1); // the cascade path WAS exercised
      expect(await t('box_mappings').countDocuments({ domainId: 'dom' })).toBe(0); // the cascade removed every committed one
      expect(await app.get(MongoService).registryCollection('host_registry_global').countDocuments({ orgId } as never)).toBe(0);
      expect((await t('domains').findOne({ _id: 'dom' } as never))?.releaseCleanedAt).toBeTruthy();
    }, 120000);
  }
});
