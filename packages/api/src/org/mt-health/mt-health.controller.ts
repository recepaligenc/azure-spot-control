import { Controller, Get, Inject, Optional } from '@nestjs/common';
import type { Health, SystemHealth } from '@idlezero/contracts';
import { MongoService } from '../../mongo/mongo.service';
import { Public } from '../../auth/public.decorator';
import { Roles } from '../../auth/roles.decorator';
import { MtSystemHealthService } from './mt-system-health.service';
import { MtReconcileService } from '../mt-reconcile/mt-reconcile.service';

/**
 * The surviving PLATFORM health surface after the Postgres→Mongo cut-over. Two routes:
 *
 * 1. `GET /health` — the PUBLIC liveness + DB-reachability probe (relocated here off the legacy Prisma-coupled
 *    controller, L4 BLOCKER-3). Its DB probe is now a MONGO liveness check (was a Postgres `$queryRaw SELECT 1`),
 *    so `/health` no longer needs Postgres. Response shape includes an OPTIONAL `worker` field for backward
 *    compatibility — absent when the reconcile worker has not started (test mode, Mongo disconnected, or before
 *    bootstrap). Public (no auth) so the proxy can probe it.
 *
 * 2. `GET /mt/health/system` — the MULTI-TENANT `SystemHealth` twin (L4 BLOCKER-3). PLATFORM-scoped (cross-org
 *    fleet snapshot + the mt reconcile worker heartbeat) — the faithful replacement for the legacy `/health/system`
 *    (whose producer was an unfiltered cross-fleet Prisma read). Gated to the platform oversight role (`admin`),
 *    because a cross-org fleet snapshot is oversight data (§5.2 — the role is re-checked server-side, never assumed
 *    from the UI). The legacy route had no explicit role (any authenticated user); this TIGHTENS it to admin.
 */
@Controller()
export class MtHealthController {
  constructor(
    private readonly mongo: MongoService,
    private readonly systemHealth: MtSystemHealthService,
    @Optional() @Inject(MtReconcileService) private readonly reconcile?: MtReconcileService,
  ) {}

  /**
   * Public liveness + Mongo reachability + optional worker liveness (the Postgres-free re-point).
   * Shape kept backward-compatible: `worker` field is optional, absent when the reconcile worker is unavailable.
   */
  @Public()
  @Get('health')
  check(): Health {
    const db: 'up' | 'down' = this.mongo.isConnected() ? 'up' : 'down';
    const base: Health = { status: db === 'up' ? 'ok' : 'degraded', db, time: new Date().toISOString() };

    // Add worker liveness when the reconcile service is available and has completed at least one pass.
    // Optional for backward compatibility — absent in test mode, when Mongo is disconnected, or before bootstrap.
    if (this.reconcile) {
      const status = this.reconcile.getStatus();
      if (status.lastRunAt != null) {
        base.worker = {
          status: status.stalled ? 'stalled' : 'running',
          lastRunAt: status.lastRunAt,
          lastSuccessAt: status.lastSuccessAt,
          orgs: status.orgs,
        };
      } else {
        // Worker exists but hasn't completed its first pass yet
        base.worker = {
          status: 'not-started',
          lastRunAt: null,
          lastSuccessAt: null,
          orgs: 0,
        };
      }
    }

    return base;
  }

  /** Platform cross-org fleet snapshot + worker heartbeat (the mt SystemHealth twin). Oversight-only (§5.2). */
  @Roles('admin')
  @Get('mt/health/system')
  system(): Promise<SystemHealth> {
    return this.systemHealth.get();
  }
}
