/**
 * The host-claim sweeper — the other half of the claim lease (U6-R10-open, closed 2026-07-27).
 *
 * WHAT IT REPAIRS. A global host claim can outlive the mapping it was taken for. The claim is released AFTER the
 * tenant transaction commits, so a crash in that window leaves one; and when two callers both fail — one having
 * created the claim, the other having adopted and rotated it — neither is entitled to compensate, so the slot
 * survives with nothing behind it. An orphan blocks every future `mapBox` of that host with a generic `HOST_TAKEN`,
 * which is indistinguishable from a legitimate conflict, so nobody can tell it is a bug.
 *
 * WHY THIS COULD NOT BE FIXED IN BAND. An earlier version repaired it inside `unmapBox`: read the claim, confirm no
 * mapping, release. That destroys live state to tidy dead state — a concurrent `mapBox` rotates the claim between the
 * read and the release, so the "repair" deletes the claim its mapping is about to depend on. Nothing on the request
 * path can know a claim is dead; only elapsed time can suggest it, and only if the producer agrees to be bound by the
 * same clock.
 *
 * THE PROTOCOL (see `CLAIM_LEASE_MS`). The producer refuses to commit a mapping once its claim is older than the
 * lease; this sweeper reclaims only claims older than the lease PLUS a skew, and only when the owning org holds no
 * mapping for that host. The skew covers the gap between a producer's last check and its commit landing.
 *
 * WHAT IT DELIBERATELY WILL NOT DO:
 *  · touch a claim with no `claimedAt` — its age is unknown and this whole mechanism is an argument about age;
 *  · touch a claim whose org still has a mapping for that host — that is a live route, not an orphan;
 *  · touch the DOMAIN registry — domain slots have their own `reclaimableAfter` grace model (design §4.6) and a
 *    different reclaim rule; conflating them would apply the wrong policy to one of them.
 *
 * THE RESIDUAL, stated exactly (this wording is the reviewer's, because three earlier attempts of mine were wrong —
 * "both sides use one clock", "only under a minute-long freeze", and "the next unmap/release clears it"):
 *
 *   Safety is conditional on the maximum positive sweeper-to-producer clock offset, INCLUDING clock steps and drift,
 *   plus the worst-case elapsed time from `mapBox`'s final claim check to transaction commit, being less than
 *   `CLAIM_LEASE_SKEW_MS`. If that bound is exceeded, the sweeper can observe no committed mapping and delete the
 *   checked claim before `mapBox` commits, leaving a mapping without a global host claim. Cleanup is NOT guaranteed:
 *   this sweeper finds claims without mappings, not mappings without claims, and a later unmap/release may never run
 *   or may fail.
 *
 * And do NOT describe that state as harmless: a mapping without its global uniqueness barrier permits conflicting
 * ownership. Whether it becomes an exposure depends on downstream routing and tenant enforcement (the ownershipEpoch
 * ordering rule and the release cascade), which is defence this protocol has stopped contributing to — not a
 * guarantee it still provides.
 */
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../../mongo/mongo.service';
import {
  DOMAINS_STORE, HOST_REGISTRY_GLOBAL, CLAIM_LEASE_MS, CLAIM_LEASE_SKEW_MS,
  type DomainsStore, type HostRegistryGlobal,
} from './domains-store';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

const INTERVAL_NAME = 'mt-domains-host-claim-sweeper';
/** A bound per pass, so one sweep can never become a long-running scan of a large registry. */
const MAX_PER_PASS = 200;

export interface HostClaimSweepResult {
  examined: number;
  reclaimed: number;
  /** Claims old enough but still backed by a live mapping — the case the sweeper must NOT touch. */
  skippedLive: number;
  /** Claims whose compare-and-delete lost to a concurrent re-claim; correct, and worth counting. */
  skippedRotated: number;
}

@Injectable()
export class HostClaimSweeperService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(HostClaimSweeperService.name);
  private readonly intervalMs = envNumber('MT_HOST_CLAIM_SWEEP_INTERVAL_MS', 10 * 60_000, { min: 1000 });
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)
  /**
   * Where the last pass stopped. A bounded pass with no cursor re-reads the same page forever — and because every
   * long-lived MAPPED claim is "stale" by age and then skipped, that page can be entirely live claims while real
   * orphans further down are never examined (codex). Carrying the cursor bounds the time to reach ANY claim at
   * ceil(total / MAX_PER_PASS) passes; it wraps to the start when a pass returns nothing.
   */
  private cursor: string | undefined;

  constructor(
    private readonly mongo: MongoService,
    @Inject(HOST_REGISTRY_GLOBAL) private readonly hosts: HostRegistryGlobal,
    @Inject(DOMAINS_STORE) private readonly store: DomainsStore,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    // Tests drive it explicitly — a background loop against un-mocked seams flakes unrelated suites (§1.1).
    if (process.env.NODE_ENV === 'test') return;
    if (!this.mongo.isConnected()) {
      this.logger.log('Mongo not connected — host-claim sweeper idle');
      return;
    }
    const handle = setInterval(() => void this.runOnce(), this.intervalMs);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    this.logger.log(
      `Host-claim sweeper started (every ${this.intervalMs}ms; reclaims claims older than ${CLAIM_LEASE_MS + CLAIM_LEASE_SKEW_MS}ms with no mapping behind them)`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One non-overlapping pass. Returns what it did so a test asserts behaviour rather than log text. */
  async runOnce(nowMs = Date.now()): Promise<HostClaimSweepResult> {
    const out: HostClaimSweepResult = { examined: 0, reclaimed: 0, skippedLive: 0, skippedRotated: 0 };
    if (this.running || !this.mongo.isConnected()) return out;
    const end = this.inFlight.begin();
    if (!end) return out; // shutting down: start no new pass
    this.running = true;
    try {
      const cutoff = new Date(nowMs - (CLAIM_LEASE_MS + CLAIM_LEASE_SKEW_MS)).toISOString();
      let page = await this.hosts.listStale(cutoff, MAX_PER_PASS, this.cursor);
      if (page.length === 0 && this.cursor !== undefined) {
        this.cursor = undefined; // reached the end — wrap, so the next pass starts over rather than idling forever
        page = await this.hosts.listStale(cutoff, MAX_PER_PASS, undefined);
      }
      this.cursor = page.length > 0 ? page[page.length - 1]._id : undefined;
      for (const claim of page) {
        out.examined += 1;
        try {
          // A live mapping means this is a route, not an orphan. Read it through the OWNING org's store — the claim
          // carries the org, and the store is the only way to reach a tenant collection (the isolation choke point).
          const mapping = await this.store.for(claim.orgId).boxMappings().findOne({ _id: claim._id });
          if (mapping) {
            out.skippedLive += 1;
            continue;
          }
          if (!claim.token) {
            // Nothing safe to compare against; leave it rather than delete on age alone.
            this.logger.warn(`host claim ${claim._id} is stale but carries no token — left in place`);
            continue;
          }
          // Compare-and-delete: if anything re-claimed this host since `listStale` read it, the token has rotated and
          // this is a no-op. That is what makes the read→delete gap safe rather than merely narrow.
          const gone = await this.hosts.release(claim._id, claim.orgId, claim.token);
          if (gone) {
            out.reclaimed += 1;
            this.logger.warn(`reclaimed an orphan host claim org=${claim.orgId} host=${claim._id} (no mapping, claimed ${claim.claimedAt})`);
          } else {
            out.skippedRotated += 1;
          }
        } catch (err) {
          // One claim's failure must never stop the sweep, and it is logged rather than swallowed (§1.2/§3.7).
          this.logger.error(`host-claim sweep failed for ${claim._id}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
      end();
    }
    return out;
  }
}
