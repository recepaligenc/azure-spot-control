/**
 * The access watch — "is our access still what the customer granted?", asked on a timer (owner decision D2 = SELF,
 * 2026-09-19).
 *
 * WHAT IT DOES. Every pass it picks the accounts checked longest ago (never-checked first), runs the ordinary account
 * recheck on each quietly, and lets `MtAccountsService.watchAccess` report a CHANGE — an access the customer removed,
 * a sign-in that started failing, or either coming back. Nothing about the customer's role is widened: the recheck's
 * question is Azure's own "what may this identity do here?", which answers for our identity and nobody else's.
 *
 * WHAT IT COSTS AND WHY THAT IS ACCEPTABLE. Each account costs a handful of management-plane READS per check (a token,
 * a machine list, the effective-permissions read, the optional cost and monitoring reads). Azure does not bill those,
 * and nothing is written to the customer's cloud. The pass is bounded (`MAX_PER_PASS`) and an account is re-checked
 * at most once per `EVERY_MS`, so a large tenant base spreads out rather than bursting.
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *  · watch SUSPENDED organizations — the platform does not operate their machines, same rule as the reconcile worker;
 *  · report the first reading of anything (see `foldAccess`), or a reading it could not take;
 *  · run in tests (`NODE_ENV=test`): a background loop against un-mocked seams flakes unrelated suites (§1.1). Tests
 *    call `runOnce` directly.
 */
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../../mongo/mongo.service';
import { OrgService, type OrgContext } from '../org.service';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MtAccountsService } from './mt-accounts.service';
import { envNumber } from '../../common/env-number';
import { InFlight } from '../../common/in-flight';

const INTERVAL_NAME = 'mt-accounts-access-watch';
/** How often one account is re-checked at most. */
export const ACCESS_WATCH_EVERY_MS = envNumber('MT_ACCESS_WATCH_EVERY_MS', 6 * 3600_000, { min: 60_000 });
/** Accounts per pass — bounds the live reads one pass can make. */
const MAX_PER_PASS = 25;
/** The actor the watch writes as. `system:` so the Activity log shows it as the platform, never as a person. */
export const ACCESS_WATCH_ACTOR = 'system:access-watch';

export interface AccessWatchResult {
  due: number;
  checked: number;
  changed: number;
  failed: number;
}

@Injectable()
export class AccountAccessWatchService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AccountAccessWatchService.name);
  private readonly intervalMs = envNumber('MT_ACCESS_WATCH_INTERVAL_MS', 15 * 60_000, { min: 1000 });
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)

  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    private readonly repo: MongoAccountsRepo,
    private readonly accounts: MtAccountsService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    if (!this.mongo.isConnected()) {
      this.logger.log('Mongo not connected — access watch idle');
      return;
    }
    const handle = setInterval(() => void this.runOnce(), this.intervalMs);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    this.logger.log(`Access watch started (a pass every ${this.intervalMs}ms, each account at most every ${ACCESS_WATCH_EVERY_MS}ms, ${MAX_PER_PASS} per pass)`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }

  /** One locally non-overlapping pass; watchAccess claims each due account across replicas. Returns what it did so a test asserts behaviour rather than log text. */
  async runOnce(nowMs = Date.now()): Promise<AccessWatchResult> {
    const out: AccessWatchResult = { due: 0, checked: 0, changed: 0, failed: 0 };
    if (this.running || !this.mongo.isConnected()) return out;
    const end = this.inFlight.begin();
    if (!end) return out; // shutting down: start no new pass
    this.running = true;
    try {
      const due: Array<{ orgId: string; id: string; at: number }> = [];
      for (const orgId of await this.orgs.listActiveOrgIds()) {
        try {
          for (const a of await this.repo.list(this.ctxFor(orgId))) {
            const at = a.accessWatch?.at instanceof Date ? a.accessWatch.at.getTime() : Number.NEGATIVE_INFINITY;
            if (nowMs - at >= ACCESS_WATCH_EVERY_MS) due.push({ orgId, id: a._id, at });
          }
        } catch (err) {
          this.logger.error(`access watch could not list accounts for org ${orgId}: ${(err as Error).message}`);
        }
      }
      out.due = due.length;
      // Longest-unchecked first, so a pass that cannot reach everyone still reaches the most overdue.
      due.sort((a, b) => a.at - b.at || a.orgId.localeCompare(b.orgId) || a.id.localeCompare(b.id));
      for (const d of due.slice(0, MAX_PER_PASS)) {
        try {
          const r = await this.accounts.watchAccess(this.ctxFor(d.orgId), d.id, new Date(nowMs), new Date(nowMs - ACCESS_WATCH_EVERY_MS));
          if (r.recorded) out.checked += 1;
          if (r.changes.length > 0) {
            out.changed += 1;
            this.logger.warn(`access changed org=${d.orgId} account=${d.id}: ${r.changes.map((c) => `${c.dimension} ${c.from}→${c.to}`).join(', ')}`);
          }
        } catch (err) {
          // One account's failure must never stop the pass, and it is logged rather than swallowed (§1.2/§3.7).
          out.failed += 1;
          this.logger.error(`access watch failed org=${d.orgId} account=${d.id}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
      end();
    }
    return out;
  }

  /** The watch acts as the platform inside ONE org — the same shape every per-org worker uses. */
  private ctxFor(orgId: string): OrgContext {
    return { userId: ACCESS_WATCH_ACTOR, orgId, role: 'org-admin', subtreeIds: [orgId] };
  }
}
