import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgStore } from '../src/org/org-store';
import { MongoVmsRepo, type VmDoc } from '../src/org/repos/vms.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * The eviction marker has TWO writers on DIFFERENT clocks, and until now whoever wrote last won.
 *
 * The event drain applies a provider event's `occurredAt`, which can arrive late or be replayed; the reconcile
 * worker applies what the box looks like right now. Nothing compared the two, so a `started` that happened at
 * 12:00 but arrived at 12:05 would clear an eviction that happened at 12:03 — the mirror left describing a moment
 * that had already been superseded, with nothing in the row to notice.
 *
 * This suite runs against REAL Mongo on purpose: the guard IS the query filter, so a fake that ignored the filter
 * would pass every assertion below while the database refused none of them.
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_test?directConnection=true';
const ORG = 'oEvictOrder';
const ctx = { orgId: ORG } as OrgContext;
const VM = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';

const T = {
  early: new Date('2026-06-29T12:00:00Z'),
  mid: new Date('2026-06-29T12:03:00Z'),
  late: new Date('2026-06-29T12:05:00Z'),
};

function doc(): Omit<VmDoc, 'orgId'> {
  return {
    _id: 'v-1', accountId: 'acc', azureId: VM, name: 'box', resourceGroup: 'rg',
    region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot', maxPrice: -1, powerState: 'running',
    desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date(), lastActionAt: null,
  } as Omit<VmDoc, 'orgId'>;
}

describe('the eviction marker refuses a write describing an EARLIER moment', () => {
  let mongo: MongoService;
  let repo: MongoVmsRepo;
  let available = true;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    // Derived, never fixed: e2e.sh gives each RUN its own database and jest-e2e.setup.ts each WORKER its own.
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_evorder`;
    mongo = new MongoService();
    try {
      await mongo.onModuleInit();
      if (!mongo.isConnected()) available = false;
    } catch {
      available = false;
    }
    assertMongoIfRequired(available);
    if (!available) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
  }, 60_000);

  afterAll(async () => {
    if (available) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.onApplicationShutdown?.();
    }
  });

  beforeEach(async () => {
    if (!available) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
    // A FRESH store per test: OrgStore memoises which orgs it provisioned, so a reused one would skip index
    // creation after the drop and every test but the first would run against a different database shape.
    repo = new MongoVmsRepo(new OrgStore(mongo));
    await repo.upsertByAzureId(ctx, VM, doc());
  });

  const maybe = () => (available ? it : it.skip);
  const read = async () => repo.getByAzureId(ctx, VM);

  maybe()('a LATE-ARRIVING recovery does not clear an eviction that happened after it', async () => {
    // The eviction happened at 12:03 and was applied.
    await repo.setEvicted(ctx, VM, T.mid, T.mid);
    expect((await read())?.evictedAt).toEqual(T.mid);

    // A `started` that HAPPENED at 12:00 now arrives. It describes an earlier moment, so it must not win.
    await repo.setEvicted(ctx, VM, null, T.early);

    expect((await read())?.evictedAt).toEqual(T.mid);
  });

  maybe()('a LATE-ARRIVING eviction does not reinstate a marker cleared after it', async () => {
    await repo.setEvicted(ctx, VM, T.mid, T.mid);
    await repo.setEvicted(ctx, VM, null, T.late); // recovered at 12:05
    expect((await read())?.evictedAt).toBeNull();

    // An eviction from 12:03 arriving now must not undo the newer recovery.
    await repo.setEvicted(ctx, VM, T.mid, T.mid);

    expect((await read())?.evictedAt).toBeNull();
  });

  maybe()('a NEWER fact still applies — the guard orders writes, it does not freeze the marker', async () => {
    await repo.setEvicted(ctx, VM, T.early, T.early);
    await repo.setEvicted(ctx, VM, null, T.late);
    expect((await read())?.evictedAt).toBeNull();
  });

  maybe()('a genuinely fresher observation wins', async () => {
    await repo.setEvicted(ctx, VM, T.late, T.late);
    // The reconcile worker passes the instant it READ the box. Here that read is newer than the recorded fact.
    await repo.setEvicted(ctx, VM, null, new Date(T.late.getTime() + 1_000));
    expect((await read())?.evictedAt).toBeNull();
  });

  /**
   * ...and a worker whose observation is OLDER than the recorded fact does not win just because it wrote later.
   * That was a real defect: the worker read the box, did a pass of work, and stamped the write with `now` — so a
   * lifecycle event recorded in that gap was overwritten by a snapshot taken before it.
   */
  maybe()('a worker whose READ predates the recorded fact loses, however late it writes', async () => {
    // The worker reads the box at 12:00 and sees it running.
    const workerRead = T.early;
    // While the pass runs, an eviction at 12:03 is recorded by the event drain.
    await repo.setEvicted(ctx, VM, T.mid, T.mid);
    // The worker finally gets round to clearing the marker, carrying the instant it actually looked.
    await repo.setEvicted(ctx, VM, null, workerRead);

    expect((await read())?.evictedAt).toEqual(T.mid);
  });

  maybe()('a replay of the SAME fact converges — the refused write had nothing to change', async () => {
    await repo.setEvicted(ctx, VM, T.mid, T.mid);
    await repo.setEvicted(ctx, VM, T.mid, T.mid); // the same event, drained twice
    expect((await read())?.evictedAt).toEqual(T.mid);
  });

  /**
   * The test above CANNOT tell `$lt` from `$lte`, which the reviewer pointed out: refusing the replay leaves the
   * row holding exactly the asserted value either way. This one can, and it is the case that matters — an
   * eviction and a recovery bearing the IDENTICAL instant are genuinely unorderable, so admitting the second
   * would let the later ARRIVAL win, which is the whole thing this guard exists to stop.
   */
  maybe()('a CONFLICTING fact at the identical instant is refused — arrival order must not decide it', async () => {
    await repo.setEvicted(ctx, VM, T.mid, T.mid);

    // Same instant, opposite fact. It arrived second; that is not a reason to believe it.
    await repo.setEvicted(ctx, VM, null, T.mid);

    expect((await read())?.evictedAt).toEqual(T.mid);
  });

  maybe()('a row predating the field yields, rather than blocking every later write', async () => {
    // Rows written before `evictionObservedAt` existed carry no claim on any instant. If an absent field did not
    // match, the FIRST write after the upgrade would be refused on every legacy row in the estate.
    await mongo.tenantDbForOrgStore().collection(`o_${ORG}_vms`)
      .updateOne({ azureId: VM }, { $unset: { evictionObservedAt: '' } });

    await repo.setEvicted(ctx, VM, T.mid, T.mid);

    expect((await read())?.evictedAt).toEqual(T.mid);
  });
});
