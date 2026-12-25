/**
 * The event work-queue drain worker (F03) — the second owner of a record whose first owner never finished.
 *
 * WHAT WAS BROKEN, measured 2026-09-08 before this existed. `MtEventsService.ingest` drains a record inline only
 * when it WINS the global dedupe claim. When that inline drain HELD — an ARM read the account's credential could
 * not complete — the record stayed `pending`, the dedupe row stayed `pending`, and every redelivery answered
 * `deduped`, which is a SUCCESS answer, without re-processing anything. Five deliveries of one genuine eviction
 * gave: 1 accepted + 4 deduped, ARM reads 1, applied 0, `{state: pending, attempts: 1}`, backlog 1 — permanently.
 * The customer's box is never marked evicted and nothing anywhere says so.
 *
 * The store was BUILT for this and said so: `EventRecordDoc.normalized` is documented as "the DURABLE work item",
 * `listPending` selects exactly `pending|processing`, and the lease fields carry the comment "the out-of-process
 * drain worker is a mechanical add". `listPending` had no production caller. Nothing was missing except the loop.
 *
 * WHY IT IS ITS OWN INTERVAL AND NOT A LEG OF THE RECONCILE PASS. The reconcile worker already walks every org
 * each tick, so sharing the pass looks cheaper. It is the wrong coupling: that walk ABORTS an account on an
 * auth/authz loss, and the event backstop would then stop for precisely the tenant whose events are piling up.
 * The cost of the separate walk is one INDEXED find per org per tick (the index is created by the repository —
 * `event_records` shipped with none, which cost nothing while nothing queried it), and orgs with an empty backlog
 * do no further work. It is a cold loop beside a hot one, not a second hot one.
 *
 * SAFETY, stated exactly rather than generously. Two drainers of one record are prevented by the repository's CAS
 * (`claimForDrain`), and by nothing else: of two workers that both DECIDE to claim, exactly one write matches. The
 * inline path takes no lease at all, so it is kept clear a different way — the idle window in
 * `decideDrainClaim` means a record is never touched here while its inline owner could still be mid-drain, the
 * same shape as the F04 fix. What is NOT claimed: if a drain outlives its own lease (a hung ARM call), a second
 * drainer can start beside it. That case is covered by the FSM being idempotent, not by the CAS, and the two
 * should not be conflated.
 */
import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { drainVerdict, type DrainLoopState } from './drain-health';
import type { DrainHealth } from '@idlezero/contracts';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../mongo/mongo.service';
import { OrgService } from '../org/org.service';
import { EVENT_RECORDS_REPO, type EventRecordDoc, type EventRecordsRepo } from './event-store';
import { MtEventsService } from './mt-events.service';
import { decideDrainClaim } from './event-drain-claim';
import { safeAzureMessage } from '../azure/azure-error';
import { envNumber } from '../common/env-number';
import { InFlight } from '../common/in-flight';

const INTERVAL_NAME = 'mt-event-drain-loop';
/**
 * How many per-pass error strings are kept. One pass can touch (orgs × batch) records, so an unbounded list is a
 * real accumulator during a broad outage — exactly what the u6 inventory gate exists to catch. The COUNT of orgs
 * touched stays exact; only the message list is trimmed, and the trim says so rather than silently ending.
 */
const MAX_PASS_ERRORS = 50;

/** One pass's outcome — §3.7: an operator must be able to see the backstop PROGRESSING, not merely "alive". */
export interface MtEventDrainStatus {
  lastRunAt: string | null;
  lastRunOk: boolean;
  running: boolean;
  orgs: number;
  /** Records this pass actually drained (a hold counts — the record was re-processed, which is the point). */
  drained: number;
  /** Records parked terminal because their retry budget or their routing source was gone. */
  parked: number;
  /** Claims another worker won. Expected and healthy under more than one replica; a flood means the tick is slow. */
  lostRace: number;
  /** Candidates deliberately left alone (a live lease, or too recent to presume abandoned). */
  skipped: number;
  /**
   * Records held back by a capability that is not built. They are excluded from the batch — nothing could drain
   * them — and counted here so the backlog is VISIBLE. Without this the drain would report a healthy pass with a
   * queue standing still behind it, which is the failure this worker exists to end.
   */
  awaitingCapability: number;
  /** Safe per-org messages (never raw Azure/credential detail, §5.3). */
  errors: string[];
}

@Injectable()
export class MtEventDrainService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(MtEventDrainService.name);
  private readonly intervalMs = envNumber('MT_EVENT_DRAIN_INTERVAL_MS', 60_000, { min: 1000 });
  /** How long a claim stays valid. Longer than a drain (one ARM read plus two org writes) by a wide margin. */
  private readonly leaseMs = envNumber('MT_EVENT_DRAIN_LEASE_MS', 120_000, { min: 1000 });
  /** The inline owner's grace period AND the back-off between two worker attempts — see `decideDrainClaim`. */
  private readonly idleMs = envNumber('MT_EVENT_DRAIN_IDLE_MS', 120_000, { min: 1000 });
  /** Bounds one org's share of a tick so a large backlog cannot starve the orgs after it in the walk. */
  private readonly batch = envNumber('MT_EVENT_DRAIN_BATCH', 50, { integer: true });
  /**
   * This process's lease identity. It must differ across processes AND across restarts of the same process: a
   * restarted worker that reused its id would `releaseDrainLease` a record its predecessor's ghost still owned.
   */
  private readonly owner = `drain-${process.pid.toString(36)}-${Date.now().toString(36)}`;
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)
  /** Whether — and when — this process armed its loop, and if not, why. What the health verdict is judged on. */
  private armedAt: string | null = null;
  private notArmedReason: DrainLoopState['notArmedReason'] = null;
  private status: MtEventDrainStatus = {
    lastRunAt: null, lastRunOk: false, running: false, orgs: 0,
    drained: 0, parked: 0, lostRace: 0, skipped: 0, awaitingCapability: 0, errors: [],
  };

  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    @Inject(EVENT_RECORDS_REPO) private readonly records: EventRecordsRepo,
    private readonly events: MtEventsService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    // Tests drive runOnce() explicitly — a background loop against un-mocked seams flakes unrelated suites (§1.1).
    if (process.env.NODE_ENV === 'test') { this.notArmedReason = 'test-mode'; return; }
    if (!this.mongo.isConnected()) {
      this.notArmedReason = 'no-database';
      this.log.log('Mongo not connected — event drain worker idle');
      return;
    }
    const handle = setInterval(() => void this.runOnce(), this.intervalMs);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    this.armedAt = new Date().toISOString();
    // Immediate catch-up, exactly as the reconcile loop does: a restart is precisely when a backlog exists, and
    // making the operator wait a full interval for the first pass delays the recovery this worker is FOR.
    void this.runOnce();
    this.log.log(`Event drain worker started (every ${this.intervalMs}ms, lease ${this.leaseMs}ms, idle ${this.idleMs}ms)`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  getStatus(): MtEventDrainStatus {
    return { ...this.status, running: this.running };
  }

  /**
   * The operator-facing health of this worker — the platform snapshot reads it (mt-system-health.service.ts), so the
   * backstop that finishes every event is no longer invisible when it stops (2026-09-19). See `drain-health.ts`.
   */
  getHealth(nowMs = Date.now()): DrainHealth {
    const s = this.getStatus();
    const loop: DrainLoopState = { armedAt: this.armedAt, notArmedReason: this.notArmedReason, intervalMs: this.intervalMs, lastRunAt: s.lastRunAt, lastRunOk: s.lastRunOk };
    return {
      verdict: drainVerdict(loop, nowMs),
      intervalSeconds: Math.round(this.intervalMs / 1000),
      lastRunAt: s.lastRunAt,
      ageSeconds: s.lastRunAt ? Math.round((nowMs - Date.parse(s.lastRunAt)) / 1000) : null,
      lastRunOk: s.lastRunOk,
      running: s.running,
      drained: s.drained,
      parked: s.parked,
      awaitingCapability: s.awaitingCapability,
      errors: s.errors,
    };
  }

  /** One pass over every active org's queue. Never overlaps itself; one org's failure never stops the others. */
  async runOnce(): Promise<MtEventDrainStatus> {
    if (this.running) return this.getStatus(); // a slow pass must not be re-entered by the next tick
    const end = this.inFlight.begin();
    if (!end) return this.getStatus(); // shutting down: start no new pass
    this.running = true;
    const pass: MtEventDrainStatus = {
      lastRunAt: new Date().toISOString(), lastRunOk: true, running: true, orgs: 0,
      drained: 0, parked: 0, lostRace: 0, skipped: 0, awaitingCapability: 0, errors: [],
    };
    try {
      let orgIds: string[] = [];
      try {
        orgIds = await this.orgs.listActiveOrgIds();
      } catch (err) {
        pass.lastRunOk = false;
        pushError(pass, `org-list: ${safeMessage(err)}`);
        return pass;
      }
      pass.orgs = orgIds.length;
      for (const orgId of orgIds) {
        try {
          await this.drainOrg(orgId, pass);
        } catch (err) {
          // Per-org isolation: a tenant whose queue cannot be read must not stop every tenant after it.
          pass.lastRunOk = false;
          pushError(pass, `${orgId}: ${safeMessage(err)}`);
        }
      }
      return pass;
    } finally {
      end();
      this.running = false;
      pass.running = false;
      this.status = pass;
      if (pass.drained || pass.parked || !pass.lastRunOk) {
        this.log.log(
          `event drain pass orgs=${pass.orgs} drained=${pass.drained} parked=${pass.parked} ` +
          `lost=${pass.lostRace} skipped=${pass.skipped} ok=${pass.lastRunOk}`,
        );
      }
    }
  }

  private async drainOrg(orgId: string, pass: MtEventDrainStatus): Promise<void> {
    const candidates = await this.records.listPending(orgId, this.batch);
    pass.awaitingCapability += await this.records.countAwaitingCapability(orgId).catch(() => 0);
    for (const row of candidates) {
      try {
        await this.drainOne(orgId, row, pass);
      } catch (err) {
        /**
         * ONE RECORD MUST NEVER STOP ITS ORG'S QUEUE. This worker exists because a queue stopped draining; a
         * failing claim, park or release that aborted the rest of the pass would reproduce that defect one level
         * up — and with the batch ordered oldest-first, the same record would block the same queue every tick.
         */
        pass.lastRunOk = false;
        pushError(pass, `${orgId}/${row._id}: ${safeMessage(err)}`);
      }
    }
  }

  /** One candidate: decide, CAS-claim, then drain or park. Throws only what `drainOrg` records and steps over. */
  private async drainOne(orgId: string, row: EventRecordDoc, pass: MtEventDrainStatus): Promise<void> {
    const verdict = decideDrainClaim(row, Date.now(), this.idleMs);
    if (verdict.action === 'skip') {
      pass.skipped++;
      return;
    }
    /**
     * PARKING GOES THROUGH THE CAS TOO, and this is not symmetry for its own sake.
     *
     * The candidate row is a SNAPSHOT. Between deciding "its budget is spent" and writing the terminal state,
     * another worker can claim it and begin draining — and parking it then writes a terminal state underneath a
     * live owner, destroying work in flight. That is precisely the F04 defect, in a second place. Claiming
     * first makes the park conditional on nobody else holding it.
     */
    const now = new Date();
    const claimed = await this.records.claimForDrain(
      orgId, row._id, this.owner, now, new Date(now.getTime() + this.leaseMs),
      verdict.action === 'claim' && verdict.countsAsAttempt,
    );
    if (!claimed) {
      pass.lostRace++; // another worker got there first — the CAS doing exactly its job
      return;
    }

    if (verdict.action === 'park') {
      // Its retry budget is spent. Parked terminal WITH its dedupe row settled, so the next redelivery gets a
      // real answer instead of "already in flight" forever. The lease is left on the now-terminal row: the
      // state filter excludes it from every future claim, so clearing it would buy nothing.
      await this.events.parkRecord(claimed, 'retry-exhausted');
      pass.parked++;
      return;
    }

    let returnedNormally = false;
    try {
      const outcome = await this.events.drainStoredRecord(claimed);
      returnedNormally = true;
      if (outcome === 'parked-source-gone') pass.parked++;
      else pass.drained++;
    } catch (err) {
      pass.lastRunOk = false;
      pushError(pass, `${orgId}/${row._id}: ${safeMessage(err)}`);
    }

    /**
     * THE LEASE IS RELEASED ONLY ON A NORMAL RETURN, and this is the poison-record bound.
     *
     * A drain that THREW is indistinguishable, from the queue's point of view, from a worker that died holding
     * the record: in both cases nobody gave it back. Leaving the lease to expire is what makes the next pass
     * classify it as `reclaimed-after-a-dead-drain` and CHARGE it an attempt, so a record that kills whatever
     * picks it up is parked after MAX_DRAIN_ATTEMPTS instead of being retried forever. Releasing it here would
     * look tidier and would restore the infinite loop, because a released record costs no attempt.
     */
    if (returnedNormally) await this.records.releaseDrainLease(orgId, row._id, this.owner, new Date());
  }
}

/**
 * A safe, bounded message. `safeAzureMessage` is the repo's one sanitizer for provider/credential detail (§5.3) —
 * used HERE and not only where the status is displayed, because a sanitizer applied at the render site protects
 * only the render sites somebody remembered. The truncation bounds the string; MAX_PASS_ERRORS bounds the list.
 */
function safeMessage(err: unknown): string {
  return safeAzureMessage(err).slice(0, 200);
}

/** Append an error without letting one bad pass accumulate an unbounded list. */
function pushError(pass: MtEventDrainStatus, msg: string): void {
  if (pass.errors.length < MAX_PASS_ERRORS) pass.errors.push(msg);
  else if (pass.errors.length === MAX_PASS_ERRORS) pass.errors.push(`… further errors suppressed this pass`);
}
