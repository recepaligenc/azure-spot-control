import { Injectable, Logger, type OnModuleInit, type OnModuleDestroy } from '@nestjs/common';
import { OrgService } from '../org.service';
import { OrgStore } from '../org-store';
import { InFlight } from '../../common/in-flight';
import type { ExpressAttemptDoc } from './express-attempt.repo';
import { EXPRESS_TERMINAL_STATES, GRANT_OPERATION_STATUS, transitionSources, transitionTarget } from './express-connect.machine';

// Every state this job writes is a declared transition target (W3); a target the table refuses fails the import.
const LEASE_LOST_FROM = transitionSources('lease-lost');
const LEASE_LOST = transitionTarget('lease-lost', 'recovery-required');
const WINDOW_CLOSED_WITH_PROGRESS = transitionTarget('window-closed', 'recovery-required');
const WINDOW_CLOSED_EMPTY = transitionTarget('window-closed', 'abandoned');
const TERMINAL = [...EXPRESS_TERMINAL_STATES];

/** Local housekeeping only. No automatic cloud mutation or deletion of shared Azure permissions. */
@Injectable()
export class ExpressRecoveryService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private afterId?: string;
  private running = false;
  private readonly inFlight = new InFlight(); // passes in flight, drained on shutdown (common/in-flight)
  private readonly log = new Logger(ExpressRecoveryService.name);
  constructor(private readonly orgs: OrgService, private readonly store: OrgStore) {}
  onModuleInit() { this.timer = setInterval(()=>void this.runOnce(),60_000);this.timer.unref(); }
  async onModuleDestroy(): Promise<void> {
    if(this.timer)clearInterval(this.timer);
    // Stop admitting passes, then wait for the one already running, so it never writes after MongoService closes the
    // client in onApplicationShutdown. Nest awaits this hook; main.ts's process-wide budget bounds the whole shutdown.
    await this.inFlight.stopAndDrain();
  }
  async runOnce(): Promise<void> {
    if(this.running)return;
    const end=this.inFlight.begin();
    if(!end)return; // shutting down: start no new pass
    this.running=true;
    try {
      const deadline=Date.now()+20_000;
      const orgIds=await this.orgs.listOrgIdsPage(this.afterId,100);
      for(const orgId of orgIds) {
        if(Date.now()>=deadline)return;
        const attempts=this.store.for(orgId).collection<ExpressAttemptDoc>('express_attempts');
        const now=new Date();
        await attempts.updateMany({'operation.status':GRANT_OPERATION_STATUS.running,'operation.leaseUntil':{$lte:now},state:{$in:LEASE_LOST_FROM}} as never,
          {$set:{state:LEASE_LOST,'operation.status':GRANT_OPERATION_STATUS.recoveryRequired,updatedAt:now}} as never,{maxTimeMS:5000});
        // A grant still writing under a live lease is left alone (review F3, 2026-10-04): closing it here would drop
        // its token mid-write and record "abandoned" for an outcome nobody knows. When the lease lapses, the
        // lease-lost rule above moves it to recovery-required instead.
        await attempts.updateMany({azureToken:{$ne:null},$or:[{schemaVersion:{$ne:2}},{expiresAt:{$lte:now}},{state:{$in:TERMINAL}}],
          $nor:[{'operation.status':GRANT_OPERATION_STATUS.running,'operation.leaseUntil':{$gt:now}}]} as never,
          [{$set:{azureToken:null,refreshLease:null,generation:{$add:[{$ifNull:['$generation',0]},1]},updatedAt:now,
            state:{$cond:[{$in:['$state',TERMINAL]},'$state',
              {$cond:[{$gt:[{$size:{$ifNull:['$operation.journal',[]]}},0]},WINDOW_CLOSED_WITH_PROGRESS,WINDOW_CLOSED_EMPTY]}]},
          }}] as never,{maxTimeMS:5000});
        this.afterId=orgId;
      }
      this.afterId=orgIds.length===100?orgIds[orgIds.length-1]:undefined;
    } catch {this.log.warn('Express custody cleanup did not complete; it will retry on the next pass');}
    finally{this.running=false;end();}
  }
}
