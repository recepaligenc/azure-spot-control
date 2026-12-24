/**
 * The release-residue sweeper — finishes release cascades that did not finish (U6-R7 residue, 2026-09-19).
 *
 * WHAT IT REPAIRS. `release` commits a tombstone, then cleans every other store: the box mappings and their global
 * host claims, the challenges, the certificate orders, and the global domain slot. That cleanup is best-effort across
 * several stores (§3.2), so a crash part-way — or one step that fails — leaves the rest behind. Until now nothing ever
 * came back for it: a mapping under a released domain stayed forever, and a global slot kept the name from every other
 * organization with no way to tell that from a legitimate claim.
 *
 * HOW IT FINDS THEM. The cascade stamps `releaseCleanedAt` on the tombstone only when every step succeeded. A tombstone
 * without the stamp still has residue, and this sweeper runs the SAME cascade (`MtDomainsService.completeRelease`)
 * again — one implementation, so the repair can never drift from the thing it repairs. The cascade is idempotent and
 * every write in it is conditional on the state it read, so running it twice, concurrently, or after a partial earlier
 * run is safe.
 *
 * WHAT IT DELIBERATELY WILL NOT DO:
 *  · touch a tombstone released less than `RELEASE_SWEEP_GRACE_MS` ago — the request that released it is normally
 *    still running the same cascade, and doing it twice at once would be correct but noisy. A tombstone written before
 *    `releasedAt` existed has no age and is eligible at once: it is old by definition;
 *  · decide anything the cascade does not already decide — whether a slot may be freed, whether a claim is still this
 *    mapping's generation. Those rules live in `completeRelease`, and only there;
 *  · skip suspended organizations — their residue in a GLOBAL registry blocks everyone else just the same.
 *
 * NOT covered, stated so it is not assumed: a host claim whose mapping WAS deleted before a crash is found by
 * `HostClaimSweeperService` (a claim without a mapping), not by this sweeper — which is exactly why the cascade now
 * deletes the mapping before releasing its claim.
 */
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../../mongo/mongo.service';
import { OrgService } from '../org.service';
import { DOMAINS_STORE, type DomainsStore } from './domains-store';
import { MtDomainsService } from './mt-domains.service';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

const INTERVAL_NAME = 'mt-domains-release-residue-sweeper';
/** How long after a release the sweeper leaves it to the request that performed it. */
export const RELEASE_SWEEP_GRACE_MS = 10 * 60_000;
/** Orgs per pass — bounded, with a rotating cursor, so one pass never becomes a scan of every tenant. */
const MAX_ORGS_PER_PASS = 100;

export interface ReleaseSweepResult {
  orgsExamined: number;
  /** Tombstones without `releaseCleanedAt` and past the grace — the ones the cascade was run for. */
  pending: number;
  completed: number;
  /** Cascade run, a step still failing; the tombstone stays unmarked and is tried again next pass. */
  stillIncomplete: number;
}

@Injectable()
export class ReleaseResidueSweeperService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReleaseResidueSweeperService.name);
  private readonly intervalMs = envNumber('MT_RELEASE_SWEEP_INTERVAL_MS', 15 * 60_000, { min: 1000 });
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)
  /** Where the last pass stopped in the org list; wraps to the start when a page comes back empty. */
  private cursor: string | undefined;

  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    @Inject(DOMAINS_STORE) private readonly store: DomainsStore,
    private readonly domains: MtDomainsService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    // Tests drive it explicitly — a background loop against un-mocked seams flakes unrelated suites (§1.1).
    if (process.env.NODE_ENV === 'test') return;
    if (!this.mongo.isConnected()) {
      this.logger.log('Mongo not connected — release-residue sweeper idle');
      return;
    }
    const handle = setInterval(() => void this.runOnce(), this.intervalMs);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    this.logger.log(`Release-residue sweeper started (every ${this.intervalMs}ms; finishes release cascades older than ${RELEASE_SWEEP_GRACE_MS}ms)`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One non-overlapping pass. Returns what it did so a test asserts behaviour rather than log text. */
  async runOnce(nowMs = Date.now()): Promise<ReleaseSweepResult> {
    const out: ReleaseSweepResult = { orgsExamined: 0, pending: 0, completed: 0, stillIncomplete: 0 };
    if (this.running || !this.mongo.isConnected()) return out;
    const end = this.inFlight.begin();
    if (!end) return out; // shutting down: start no new pass
    this.running = true;
    try {
      let page = await this.orgs.listOrgIdsPage(this.cursor, MAX_ORGS_PER_PASS);
      if (page.length === 0 && this.cursor !== undefined) {
        this.cursor = undefined;
        page = await this.orgs.listOrgIdsPage(undefined, MAX_ORGS_PER_PASS);
      }
      this.cursor = page.length > 0 ? page[page.length - 1] : undefined;
      const cutoff = nowMs - RELEASE_SWEEP_GRACE_MS;
      for (const orgId of page) {
        out.orgsExamined += 1;
        try {
          const tombstones = await this.store.for(orgId).domains().find({ ownership: 'released' }).toArray();
          for (const dom of tombstones) {
            if (dom.releaseCleanedAt) continue;
            if (dom.releasedAt && Date.parse(dom.releasedAt) > cutoff) continue; // still the releasing request's
            out.pending += 1;
            if (await this.domains.completeRelease(orgId, dom)) {
              out.completed += 1;
              this.logger.warn(`finished an incomplete release cascade org=${orgId} domain=${dom.domain} (released ${dom.releasedAt ?? 'before releasedAt existed'})`);
            } else {
              out.stillIncomplete += 1;
            }
          }
        } catch (err) {
          // One org's failure must never stop the sweep, and it is logged rather than swallowed (§1.2/§3.7).
          this.logger.error(`release-residue sweep failed for org ${orgId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
      end();
    }
    return out;
  }
}
